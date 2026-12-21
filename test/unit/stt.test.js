import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { SonioxClient } from '../../server/stt/soniox.js';
import { DeepgramClient } from '../../server/stt/deepgram.js';
import { SttError } from '../../server/stt/base.js';
import { startDeepgramMock, startSonioxMock } from '../helpers/mocks.js';

const closers = [];
after(async () => {
  for (const close of closers) await close();
});

const silence = (ms, rate = 16000) => Buffer.alloc(Math.round((rate * ms) / 1000) * 2);

function collect(client) {
  const out = { finals: [], interim: [] };
  client.on('final', (tokens) => out.finals.push(...tokens));
  client.on('interim', (tokens) => out.interim.push(tokens));
  return out;
}

test('Soniox: sends the selected languages (strict), diarization and key terms', async () => {
  const mock = await startSonioxMock();
  closers.push(mock.close);
  const client = new SonioxClient({
    apiKey: 'k', url: mock.url, model: 'stt-rt-v6', languages: ['it', 'en'], keyterms: ['Kubernetes', ' '], sampleRate: 16000,
  });
  const out = collect(client);
  await client.connect();
  client.sendAudio(silence(2000));
  await new Promise((r) => setTimeout(r, 200));
  await client.finish();

  const { config, headers } = mock.sessions[0];
  assert.equal(headers.authorization, 'Bearer k');
  assert.equal(config.api_key, undefined, 'key must not be sent in the start request');
  assert.deepEqual(config.language_hints, ['it', 'en']);
  assert.equal(config.language_hints_strict, true);
  assert.equal(config.enable_speaker_diarization, true);
  assert.equal(config.audio_format, 's16le');
  assert.equal(config.sample_rate, 16000);
  assert.deepEqual(config.context, { terms: ['Kubernetes'] });

  const text = out.finals.map((t) => t.text).join('');
  assert.match(text, /^Good morning, thank you for being here\.Thank you for having us/);
  assert.equal(out.finals[0].speaker, '1');
  assert.equal(out.finals[0].lang, 'en');
  assert.ok(out.interim.some((tokens) => tokens.length > 0));
});

test('Soniox: strict mode can be turned off', async () => {
  const mock = await startSonioxMock();
  closers.push(mock.close);
  const client = new SonioxClient({ apiKey: 'k', url: mock.url, model: 'm', languages: ['de'], sampleRate: 16000, strict: false });
  await client.connect();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mock.sessions[0].config.language_hints_strict, undefined);
  client.abort();
});

test('Soniox: API errors become SttError; strict rejection is recognizable', async () => {
  const mock = await startSonioxMock({ rejectStrict: true });
  closers.push(mock.close);
  const client = new SonioxClient({ apiKey: 'k', url: mock.url, model: 'm', languages: ['it'], sampleRate: 16000 });
  const error = new Promise((resolve) => client.on('error', resolve));
  await client.connect();
  const err = await error;
  assert.ok(err instanceof SttError);
  assert.equal(err.code, 'strict_unsupported');
});

test('Deepgram: one language is strict, several use multi + hints', () => {
  const base = { apiKey: 'k', url: 'wss://dg/v1/listen', model: 'nova-3', sampleRate: 16000 };
  const one = new URL(new DeepgramClient({ ...base, languages: ['it'], keyterms: ['Acme'] }).buildUrl());
  assert.equal(one.searchParams.get('language'), 'it');
  assert.deepEqual(one.searchParams.getAll('language_hint'), []);
  assert.equal(one.searchParams.get('diarize'), 'true');
  assert.deepEqual(one.searchParams.getAll('keyterm'), ['Acme']);

  const multi = new URL(new DeepgramClient({ ...base, languages: ['it', 'en', 'fr'] }).buildUrl());
  assert.equal(multi.searchParams.get('language'), 'multi');
  assert.deepEqual(multi.searchParams.getAll('language_hint'), ['it', 'en', 'fr']);
  assert.equal(multi.searchParams.get('endpointing'), '100');

  const nova2 = new URL(new DeepgramClient({ ...base, model: 'nova-2', languages: ['it'], keyterms: ['Acme'] }).buildUrl());
  assert.deepEqual(nova2.searchParams.getAll('keyterm'), []);
});

test('Deepgram: results are normalized (spaced words, 1-based speakers)', async () => {
  const mock = await startDeepgramMock();
  closers.push(mock.close);
  const client = new DeepgramClient({ apiKey: 'dg', url: mock.url, model: 'nova-3', languages: ['it'], sampleRate: 16000 });
  const out = collect(client);
  await client.connect();
  client.sendAudio(silence(2000));
  await new Promise((r) => setTimeout(r, 200));
  client.finalize();
  await client.finish();
  assert.equal(mock.sessions[0].headers.authorization, 'Token dg');
  assert.ok(mock.sessions[0].controls.some((c) => c.type === 'Finalize'));
  assert.ok(mock.sessions[0].controls.some((c) => c.type === 'CloseStream'));
  assert.equal(out.finals[0].text, ' Good');
  assert.equal(out.finals[0].speaker, '1');
  assert.ok(out.finals.some((t) => t.speaker === '2'));
  assert.ok(out.interim.some((tokens) => tokens.length === 0), 'interim cleared after finals');
});

test('Deepgram: a rejected upgrade is a fatal SttError', async () => {
  const server = http.createServer();
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 25\r\n\r\n{"err_msg":"Invalid key"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => server.close(r)));
  const client = new DeepgramClient({
    apiKey: 'bad', url: `ws://127.0.0.1:${server.address().port}/v1/listen`, model: 'nova-3', languages: ['en'], sampleRate: 16000,
  });
  await assert.rejects(client.connect(), (err) => err instanceof SttError && err.fatal && err.status === 401);
});
