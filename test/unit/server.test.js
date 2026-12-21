// Integration tests of the HTTP API and the real-time channel, with local
// stand-ins for Soniox and the Anthropic API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import WebSocket from 'ws';
import { RECAP_TEXT, startAnthropicMock, startSonioxMock } from '../helpers/mocks.js';

let soniox;
let anthropic;
let app;
let base;
let dataDir;
let config;

before(async () => {
  soniox = await startSonioxMock();
  anthropic = await startAnthropicMock();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-test-'));
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    STT_PROVIDER: 'soniox',
    SONIOX_API_KEY: 'test-soniox',
    SONIOX_WS_URL: soniox.url,
    ANTHROPIC_API_KEY: 'test-anthropic',
    ANTHROPIC_BASE_URL: anthropic.url,
    RECAP_DELAY_MS: '20',
    TRANSLATE_DELAY_MS: '20',
  });
  ({ config } = await import('../../server/config.js'));
  const { createServer } = await import('../../server/index.js');
  app = await createServer();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app?.close();
  await soniox?.close();
  await anthropic?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function call(method, url, body, headers = {}) {
  const res = await fetch(base + url, {
    method,
    headers: body !== undefined && !(body instanceof FormData) ? { 'content-type': 'application/json', ...headers } : headers,
    body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, data };
}

async function readSse(res) {
  const text = await res.text();
  return text
    .split('\n\n')
    .filter((chunk) => chunk.includes('data:'))
    .map((chunk) => ({
      event: chunk.match(/^event: (.*)$/m)?.[1],
      data: JSON.parse(chunk.match(/^data: (.*)$/m)[1]),
    }));
}

/** Opens the session channel and returns helpers to wait for messages. */
async function openChannel(sessionId) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/sessions/${sessionId}`);
  const messages = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.match(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const waitFor = (match, timeoutMs = 5000) => {
    const found = messages.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
      waiters.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  };
  return { ws, messages, waitFor };
}

const silence = (ms) => Buffer.alloc(Math.round(16 * ms) * 2);

test('session creation requires valid languages', async () => {
  assert.equal((await call('POST', '/api/sessions', {})).status, 400);
  assert.equal((await call('POST', '/api/sessions', { languages: ['it', 'xx'] })).status, 400);
  const ok = await call('POST', '/api/sessions', { title: 'Test', languages: ['fr', 'FR', 'de'] });
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.data.languages, ['fr', 'de']);
  assert.equal(ok.data.settings.webSearch, true);
});

/** Raw request, so Host and Origin can be set freely (fetch drops some headers). */
function rawRequest(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, { method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('requests from other websites are refused', async () => {
  const json = { 'content-type': 'application/json' };
  const body = JSON.stringify({ languages: ['en'] });
  assert.equal(await rawRequest('POST', '/api/sessions', { ...json, origin: 'http://evil.example' }, body), 403);
  assert.equal(await rawRequest('GET', '/api/sessions', { host: 'evil.example' }), 403);
  const port = new URL(base).port;
  assert.equal(await rawRequest('POST', '/api/sessions', { ...json, origin: base, host: `127.0.0.1:${port}` }, body), 201);
  assert.equal(await rawRequest('GET', '/api/sessions', { host: `localhost:${port}` }), 200);
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'] });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/sessions/${session.id}`, { origin: 'http://evil.example' });
  await assert.rejects(new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  }));
});

test('records a conversation over the real-time channel, with pause and stop', async () => {
  const { data: session } = await call('POST', '/api/sessions', { title: 'Live', languages: ['en', 'fr'], settings: { keyterms: 'Acme, Python' } });
  assert.deepEqual(session.settings.keyterms, ['Acme', 'Python']);
  const ch = await openChannel(session.id);
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');

  ch.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  for (let i = 0; i < 20; i += 1) ch.ws.send(silence(100));
  await ch.waitFor((m) => m.type === 'block' && /Python\?$/.test(m.block.text));

  const stt = soniox.sessions.at(-1);
  assert.deepEqual(stt.config.language_hints, ['en', 'fr']);
  assert.deepEqual(stt.config.context, { terms: ['Acme', 'Python'] });
  assert.ok(ch.messages.some((m) => m.type === 'interim' && m.segments.length));
  assert.ok(ch.messages.some((m) => m.type === 'speakers' && m.speakers.length === 2));

  ch.ws.send(JSON.stringify({ type: 'pause' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'paused');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(stt.controls.some((c) => c.type === 'finalize'), 'pause flushes pending words');
  ch.ws.send(JSON.stringify({ type: 'resume' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live' && ch.messages.indexOf(m) > ch.messages.findIndex((x) => x.state === 'paused'));

  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();

  const { data: saved } = await call('GET', `/api/sessions/${session.id}`);
  assert.deepEqual(saved.blocks.map((b) => b.text), [
    'Good morning, thank you for being here.',
    'Thank you for having us.',
    'Could you tell me about your experience with Python?',
  ]);
  assert.equal(saved.recordings.length, 1);
  assert.ok(saved.recordings[0].endedAt >= saved.recordings[0].startedAt);
  assert.equal(saved.recording, false);
});

test('falls back to language hints when strict restriction is not supported', async () => {
  const strictless = await startSonioxMock({ rejectStrict: true });
  const previous = config.sonioxUrl;
  config.sonioxUrl = strictless.url;
  try {
    const { data: session } = await call('POST', '/api/sessions', { languages: ['es'] });
    const ch = await openChannel(session.id);
    ch.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
    const warning = await ch.waitFor((m) => m.type === 'error');
    assert.equal(warning.fatal, false);
    // 'live' again after the warning: the stream was reopened without strict mode.
    await ch.waitFor((m) => m.type === 'status' && m.state === 'live' && ch.messages.indexOf(m) > ch.messages.indexOf(warning));
    assert.equal(strictless.sessions.length, 2);
    assert.equal(strictless.sessions[1].config.language_hints_strict, undefined);
    assert.deepEqual(strictless.sessions[1].config.language_hints, ['es']);
    ch.ws.send(JSON.stringify({ type: 'stop' }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
    ch.ws.close();
  } finally {
    config.sonioxUrl = previous;
    await strictless.close();
  }
});

/** Creates a session with a recorded dialogue and returns it. */
async function recordedSession(extra = {}) {
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'], ...extra });
  const ch = await openChannel(session.id);
  ch.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  for (let i = 0; i < 20; i += 1) ch.ws.send(silence(100));
  await ch.waitFor((m) => m.type === 'block' && /Python\?$/.test(m.block.text));
  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();
  return (await call('GET', `/api/sessions/${session.id}`)).data;
}

test('documents: upload files, paste notes, preview and delete', async () => {
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'] });
  const form = new FormData();
  form.append('files', new Blob(['Experience: 5 years with Python.']), 'Résumé notes.txt');
  form.append('files', new Blob([new Uint8Array([137, 80, 78, 71])]), 'photo.png');
  const upload = await call('POST', `/api/sessions/${session.id}/documents`, form);
  assert.equal(upload.status, 201);
  assert.equal(upload.data.added[0].name, 'Résumé notes.txt');
  assert.equal(upload.data.errors.length, 1);
  assert.match(upload.data.errors[0].error, /Unreadable image/);

  const note = await call('POST', `/api/sessions/${session.id}/documents`, { title: 'Company', text: 'Acme makes rockets.' });
  assert.equal(note.status, 201);
  assert.equal(note.data.documents.length, 2);

  const doc = upload.data.added[0];
  const preview = await call('GET', `/api/sessions/${session.id}/documents/${doc.id}`);
  assert.equal(preview.data.text, 'Experience: 5 years with Python.');
  const removed = await call('DELETE', `/api/sessions/${session.id}/documents/${doc.id}`);
  assert.deepEqual(removed.data.documents.map((d) => d.name), ['Company']);
});

test('find the answer streams text and sources, and saves the answer', async () => {
  const session = await recordedSession();
  await call('POST', `/api/sessions/${session.id}/documents`, { title: 'Proposal', text: 'Acme: 5 years of experience with Python.' });
  await call('PATCH', `/api/sessions/${session.id}`, { settings: { answerMode: 'deep', answerLanguage: 'en', instructions: 'I am presenting the project.' } });
  const question = session.blocks[2];
  anthropic.mock.scenario = 'normal';
  const before = anthropic.requests.length;

  const res = await fetch(`${base}/api/sessions/${session.id}/blocks/${question.id}/answer`, { method: 'POST' });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const events = await readSse(res);
  const text = events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
  assert.match(text, /five years/);
  assert.ok(events.some((e) => e.event === 'status' && e.data.query === 'python experience project'));
  const done = events.find((e) => e.event === 'done').data.answer;
  assert.equal(done.status, 'done');
  assert.equal(done.text, text);
  assert.deepEqual(done.queries, ['python experience project']);
  assert.deepEqual(done.sources.map((s) => s.type).sort(), ['doc', 'web']);

  const request = anthropic.requests.slice(before).find((r) => r.body.stream);
  assert.equal(request.body.output_config.effort, 'high');
  assert.equal(request.body.tools[0].max_uses, 8);
  assert.match(request.body.system[0].text, /a line containing only ===CONTEXT===/);
  assert.match(request.body.system[0].text, /Write part 1 in the language of the selected passage[^\n]* Write part 2 in English\./);
  assert.match(request.body.system[0].text, /Build specific queries from the documents and the conversation/);
  assert.match(request.body.system[0].text, /<user_notes>\nI am presenting the project\.\n<\/user_notes>/);
  const docBlock = request.body.messages[0].content[0];
  assert.equal(docBlock.type, 'document');
  assert.deepEqual(docBlock.cache_control, { type: 'ephemeral' });
  assert.equal(request.body.temperature, undefined);

  const { data: saved } = await call('GET', `/api/sessions/${session.id}`);
  assert.equal(saved.answers[question.id].text, text);

  // Turning web search off removes the tool.
  await call('PATCH', `/api/sessions/${session.id}`, { settings: { webSearch: false } });
  const again = await fetch(`${base}/api/sessions/${session.id}/blocks/${question.id}/answer`, { method: 'POST' });
  await readSse(again);
  assert.equal(anthropic.requests.at(-1).body.tools, undefined);
});

test('a new answer sees the answers suggested before it', async () => {
  const session = await recordedSession();
  anthropic.mock.scenario = 'normal';
  const [first, , question] = session.blocks;
  await readSse(await fetch(`${base}/api/sessions/${session.id}/blocks/${first.id}/answer`, { method: 'POST' }));
  await readSse(await fetch(`${base}/api/sessions/${session.id}/blocks/${question.id}/answer`, { method: 'POST' }));
  const prompt = anthropic.requests.at(-1).body.messages[0].content.at(-1).text;
  const earlier = prompt.slice(prompt.indexOf('<earlier_suggested_answers>'), prompt.indexOf('</earlier_suggested_answers>'));
  assert.match(earlier, /Question: Good morning, thank you for being here\.\nSuggested answer: I have \*\*five years\*\*/);
  assert.doesNotMatch(earlier, /Possible question|CONTEXT/, 'only the suggested reply is passed back');
  const exported = await (await fetch(`${base}/api/sessions/${session.id}/export.md`)).text();
  assert.match(exported, /> I have \*\*five years\*\*[^\n]*\n\n_More context_\n\n- Frameworks: FastAPI, Django/);
});

test('find the answer continues paused turns and handles refusals', async () => {
  const session = await recordedSession();
  const question = session.blocks[2];

  anthropic.mock.scenario = 'pause_turn';
  const before = anthropic.requests.length;
  const paused = await readSse(await fetch(`${base}/api/sessions/${session.id}/blocks/${question.id}/answer`, { method: 'POST' }));
  const answer = paused.find((e) => e.event === 'done').data.answer;
  assert.equal(answer.status, 'done');
  assert.match(answer.text, /five years/);
  const turns = anthropic.requests.slice(before).filter((r) => r.body.stream);
  assert.equal(turns.length, 2);
  const assistant = turns[1].body.messages.at(-1);
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content[0].type, 'server_tool_use');
  assert.deepEqual(answer.queries, ['first search', 'python experience project']);

  anthropic.mock.scenario = 'no_web_search';
  const noSearch = await readSse(await fetch(`${base}/api/sessions/${session.id}/blocks/${question.id}/answer`, { method: 'POST' }));
  assert.ok(noSearch.some((e) => e.event === 'notice' && /Web search is not available/.test(e.data.message)));
  const fallback = noSearch.find((e) => e.event === 'done').data.answer;
  assert.equal(fallback.status, 'done');
  assert.match(fallback.text, /five years/);
  assert.equal(anthropic.requests.at(-1).body.tools, undefined);

  anthropic.mock.scenario = 'refusal';
  const refused = await readSse(await fetch(`${base}/api/sessions/${session.id}/blocks/${question.id}/answer`, { method: 'POST' }));
  const error = refused.find((e) => e.event === 'error');
  assert.equal(error.data.discard, true);
  const final = refused.find((e) => e.event === 'done').data.answer;
  assert.equal(final.status, 'error');
  assert.equal(final.text, '');
  anthropic.mock.scenario = 'normal';

  const removed = await call('DELETE', `/api/sessions/${session.id}/blocks/${question.id}/answer`);
  assert.equal(removed.status, 200);
  assert.equal((await call('GET', `/api/sessions/${session.id}`)).data.answers[question.id], undefined);
});

test('context briefing, speakers, merge, reassignment and export', async () => {
  const session = await recordedSession({ title: 'Export me' });
  const [first, second] = session.speakers;

  const ctx = await call('POST', `/api/sessions/${session.id}/context/refresh`);
  assert.equal(ctx.data.context.topic, 'Experience with Python');
  assert.equal(ctx.data.context.cursor.blockId, session.blocks[2].id);
  const ctxRequest = anthropic.requests.filter((r) => r.body.output_config?.format?.type === 'json_schema').at(-1);
  assert.equal(ctxRequest.body.output_config.format.type, 'json_schema');
  assert.equal(ctxRequest.body.model, 'claude-haiku-5-5');
  assert.equal(ctxRequest.body.fallbacks, undefined, 'Haiku takes no fallbacks parameter');
  assert.match(ctxRequest.body.messages[0].content, /<new_transcript>\n\[.*\] Speaker 1: Good morning/);

  const renamed = await call('PATCH', `/api/sessions/${session.id}/speakers/${first.id}`, { name: 'Dana (Acme)', isMe: true });
  assert.equal(renamed.data.speakers[0].name, 'Dana (Acme)');
  assert.deepEqual(renamed.data.speakers.map((s) => s.isMe), [true, false]);
  const res = await call('PATCH', `/api/sessions/${session.id}/speakers/${second.id}`, { isMe: true });
  assert.deepEqual(res.data.speakers.map((s) => s.isMe), [false, true], 'only one speaker is "me"');

  const added = await call('POST', `/api/sessions/${session.id}/speakers`, { name: 'Sam' });
  const sam = added.data.speaker;
  const moved = await call('PATCH', `/api/sessions/${session.id}/blocks/${session.blocks[0].id}`, { speakerId: sam.id });
  assert.equal(moved.data.block.speakerId, sam.id);
  assert.equal((await call('PATCH', `/api/sessions/${session.id}/blocks/${session.blocks[0].id}`, { speakerId: 'spk_nope' })).status, 400);

  const merged = await call('POST', `/api/sessions/${session.id}/speakers/${sam.id}/merge`, { into: first.id });
  assert.equal(merged.data.speakers.length, 2);
  const { data: after } = await call('GET', `/api/sessions/${session.id}`);
  assert.equal(after.blocks[0].speakerId, first.id);

  const exported = await fetch(`${base}/api/sessions/${session.id}/export.md`);
  const md = await exported.text();
  assert.match(exported.headers.get('content-disposition'), /Export%20me\.md/);
  assert.match(md, /^# Export me/);
  assert.match(md, /\*\*Dana \(Acme\)\*\* _\(\d\d:\d\d:\d\d\)_: Good morning, thank you for being here\./);

  assert.equal((await call('DELETE', `/api/sessions/${session.id}`)).status, 200);
  assert.equal((await call('GET', `/api/sessions/${session.id}`)).status, 404);
  assert.ok(!fs.existsSync(path.join(dataDir, 'sessions', session.id)));
});

test('API keys can be saved from the UI and are never returned', async () => {
  const res = await call('PUT', '/api/settings', { deepgramApiKey: 'dg-secret', sttProvider: 'deepgram' });
  assert.equal(res.status, 200);
  assert.equal(res.data.stt.deepgram, true);
  assert.doesNotMatch(JSON.stringify(res.data), /dg-secret/);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(saved.deepgramApiKey, 'dg-secret');
  // STT_PROVIDER from the environment still wins.
  assert.equal(res.data.stt.provider, 'soniox');
  await call('PUT', '/api/settings', { deepgramApiKey: '', sttProvider: '' });
});

test('folders: create, rename, move sessions, search and delete', async () => {
  assert.equal((await call('POST', '/api/folders', { name: '   ' })).status, 400);
  const { status, data: folder } = await call('POST', '/api/folders', { name: '  Projects   2026 ' });
  assert.equal(status, 201);
  assert.equal(folder.name, 'Projects 2026');

  assert.equal((await call('POST', '/api/sessions', { languages: ['en'], folderId: 'f_missing' })).status, 400);
  const { data: inside } = await call('POST', '/api/sessions', { title: 'First call', languages: ['en'], folderId: folder.id });
  assert.equal(inside.folderId, folder.id);
  const { data: outside } = await call('POST', '/api/sessions', { title: 'Team meeting', languages: ['en'] });
  assert.equal(outside.folderId, null);

  // Moving a session does not change its last-modified time.
  await new Promise((r) => setTimeout(r, 5));
  const moved = await call('PATCH', `/api/sessions/${outside.id}`, { folderId: folder.id });
  assert.equal(moved.data.folderId, folder.id);
  assert.equal(moved.data.updatedAt, outside.updatedAt);
  const listed = (await call('GET', '/api/sessions')).data.find((s) => s.id === outside.id);
  assert.equal(listed.folderId, folder.id);
  assert.equal(listed.mode, 'full');
  assert.equal(listed.durationMs, 0);
  assert.equal(listed.blockCount, 0);

  const renamed = await call('PATCH', `/api/folders/${folder.id}`, { name: 'Acme projects' });
  assert.equal(renamed.data.name, 'Acme projects');
  assert.equal((await call('PATCH', '/api/folders/f_nope', { name: 'x' })).status, 404);
  assert.deepEqual((await call('GET', '/api/folders')).data.map((f) => f.name), ['Acme projects']);

  // Search ignores case and accents; a folder's name finds its sessions.
  const byTitle = await call('GET', `/api/sessions?q=${encodeURIComponent('MEETING')}`);
  assert.deepEqual(byTitle.data.map((s) => s.id), [outside.id]);
  assert.equal(byTitle.data[0].match.where, 'title');
  const byFolder = (await call('GET', `/api/sessions?q=${encodeURIComponent('acmé')}`)).data.filter((s) => [inside.id, outside.id].includes(s.id));
  assert.equal(byFolder.length, 2);
  assert.ok(byFolder.every((s) => s.match.where === 'folder' && s.match.text === 'Acme projects'));

  // Deleting a folder keeps its sessions, outside any folder.
  const removed = await call('DELETE', `/api/folders/${folder.id}`);
  assert.deepEqual(removed.data.moved.sort(), [inside.id, outside.id].sort());
  assert.equal((await call('GET', `/api/sessions/${inside.id}`)).data.folderId, null);
  assert.equal((await call('DELETE', `/api/folders/${folder.id}`)).status, 404);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'folders.json'), 'utf8')), []);
});

test('«Transcription only»: browser speech only, never a paid service', async () => {
  assert.equal((await call('POST', '/api/sessions', { languages: ['en'], mode: 'magic' })).status, 400);
  const { data: session } = await call('POST', '/api/sessions', { title: 'In person', languages: ['it', 'en'], mode: 'transcription' });
  assert.equal(session.mode, 'transcription');
  assert.deepEqual(session.speakers.map((s) => [s.name, s.isMe]), [['Speaker 1', false], ['Me', true]]);
  const [other, me] = session.speakers;
  assert.equal(session.currentSpeakerId, other.id);

  const sttBefore = soniox.sessions.length;
  const aiBefore = anthropic.requests.length;
  const ch = await openChannel(session.id);
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
  ch.ws.send(JSON.stringify({ type: 'start' }));
  const live = await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  assert.equal(live.provider, 'browser');

  const t0 = Date.now();
  ch.ws.send(JSON.stringify({ type: 'speech', final: false, text: 'hello every', speakerId: other.id, startedAt: t0 }));
  const interim = await ch.waitFor((m) => m.type === 'interim' && m.segments.length);
  assert.equal(interim.segments[0].text.trim(), 'hello every');
  assert.equal(interim.segments[0].speakerId, other.id);
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'hello everyone', speakerId: other.id, startedAt: t0 }));
  const first = await ch.waitFor((m) => m.type === 'block' && m.block.text === 'hello everyone');
  assert.equal(first.block.speakerId, other.id);
  assert.equal(first.block.t0, t0);
  // The same speaker continues the block; another speaker starts a new one.
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'let us begin', speakerId: other.id, startedAt: Date.now() }));
  await ch.waitFor((m) => m.type === 'block' && m.block.text === 'hello everyone let us begin');
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'thanks a lot', speakerId: me.id, startedAt: Date.now() }));
  const mine = await ch.waitFor((m) => m.type === 'block' && m.block.text === 'thanks a lot');
  assert.equal(mine.block.speakerId, me.id);
  assert.notEqual(mine.block.id, first.block.id);

  // Audio frames are ignored, and the mode cannot change while recording.
  ch.ws.send(silence(500));
  assert.equal((await call('PATCH', `/api/sessions/${session.id}`, { mode: 'full' })).status, 409);

  // Speech during a pause is dropped.
  ch.ws.send(JSON.stringify({ type: 'pause' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'paused');
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'said during the pause', speakerId: me.id, startedAt: Date.now() }));
  ch.ws.send(JSON.stringify({ type: 'resume' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live' && ch.messages.indexOf(m) > ch.messages.findIndex((x) => x.state === 'paused'));
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'after the pause', speakerId: 'spk_unknown', startedAt: Date.now() }));
  const after = await ch.waitFor((m) => m.type === 'block' && m.block.text === 'after the pause');
  assert.equal(after.block.speakerId, me.id, 'an unknown speaker falls back to the current one');
  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();

  const { data: saved } = await call('GET', `/api/sessions/${session.id}`);
  assert.deepEqual(saved.blocks.map((b) => b.text), ['hello everyone let us begin', 'thanks a lot', 'after the pause']);
  assert.equal(saved.recordings[0].provider, 'browser');
  assert.equal(soniox.sessions.length, sttBefore, 'no speech-to-text connection');

  // No AI: answers and context are refused and no briefing is scheduled.
  const answer = await fetch(`${base}/api/sessions/${session.id}/blocks/${saved.blocks[0].id}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(answer.status, 400);
  assert.match((await answer.json()).error, /transcription only/);
  assert.equal((await call('POST', `/api/sessions/${session.id}/context/refresh`)).status, 400);
  assert.equal(app.tracker.states.has(session.id), false);
  assert.equal(anthropic.requests.length, aiBefore, 'no Claude request');

  // Who is speaking is remembered, without counting as an edit.
  assert.equal((await call('PATCH', `/api/sessions/${session.id}`, { currentSpeakerId: 'spk_nope' })).status, 400);
  const chosen = await call('PATCH', `/api/sessions/${session.id}`, { currentSpeakerId: other.id });
  assert.equal(chosen.data.currentSpeakerId, other.id);
  assert.equal(chosen.data.updatedAt, saved.updatedAt);

  // The words are searchable.
  const hit = (await call('GET', '/api/sessions?q=BEGIN')).data.find((s) => s.id === session.id);
  assert.equal(hit.match.where, 'transcript');
  assert.match(hit.match.text, /let us begin/);
  assert.equal(hit.mode, 'transcription');
  assert.ok(hit.durationMs >= 0);
  assert.equal(hit.blockCount, 3);

  // Switching modes: back to complete, and a session without speakers gets someone to pick.
  assert.equal((await call('PATCH', `/api/sessions/${session.id}`, { mode: 'full' })).data.mode, 'full');
  const { data: plain } = await call('POST', '/api/sessions', { title: 'Empty', languages: ['de'] });
  assert.deepEqual(plain.speakers, []);
  const switched = await call('PATCH', `/api/sessions/${plain.id}`, { mode: 'transcription' });
  assert.deepEqual(switched.data.speakers.map((s) => s.name), ['Speaker 1', 'Me']);
  assert.equal(switched.data.currentSpeakerId, switched.data.speakers[0].id);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForRecap(id) {
  for (let i = 0; i < 100; i += 1) {
    const { data } = await call('GET', `/api/sessions/${id}`);
    if (data.recap && !data.recapWriting) return data;
    await sleep(30);
  }
  throw new Error('no summary');
}

test('summary: written by Claude Haiku 5.5 when a recording stops; the user’s summary and notes stay', async () => {
  const session = await recordedSession({ title: 'Automatic summary', settings: { instructions: 'I am presenting the project.' } });
  const withRecap = await waitForRecap(session.id);
  assert.equal(withRecap.recap.text, RECAP_TEXT);
  assert.equal(withRecap.recap.source, 'auto');
  const request = anthropic.requests.filter((r) => !r.body.stream && !r.body.output_config?.format).at(-1);
  assert.equal(request.body.model, 'claude-haiku-5-5');
  assert.equal(request.body.output_config.effort, 'medium');
  assert.equal(request.body.fallbacks, undefined, 'Haiku takes no fallbacks parameter');
  assert.match(request.body.system, /summary of a business meeting or call/);
  assert.match(request.body.system, /<user_notes>\nI am presenting the project\.\n<\/user_notes>/);
  assert.match(request.body.messages[0].content, /<transcript>\n\[\d\d:\d\d:\d\d\] Speaker 1: Good morning, thank you for being here\./);
  const live = await app.store.get(session.id);
  assert.equal(app.recapper.shouldAutoWrite(live), false, 'nothing new to summarize');

  // Personal notes are the user's and leave the summary alone.
  const noted = await call('PUT', `/api/sessions/${session.id}/recap`, { notes: 'Call back on Friday.\nAsk about the team.' });
  assert.equal(noted.data.notes.text, 'Call back on Friday.\nAsk about the team.');
  assert.equal(noted.data.recap.source, 'auto');
  assert.equal((await call('PUT', `/api/sessions/${session.id}/recap`, {})).status, 400);

  // A summary edited by the user is never replaced automatically...
  const edited = await call('PUT', `/api/sessions/${session.id}/recap`, { text: '  My own summary.  ' });
  assert.deepEqual([edited.data.recap.text, edited.data.recap.source], ['My own summary.', 'manual']);
  live.blocks.push({ id: 'b_extra', speakerId: live.speakers[0].id, text: 'Another question?', t0: Date.now(), t1: Date.now(), lang: null });
  assert.equal(app.recapper.shouldAutoWrite(live), false);
  live.blocks.pop();
  // ...but Claude can rewrite it on request; a failure keeps the previous one.
  const rewritten = await call('POST', `/api/sessions/${session.id}/recap/generate`);
  assert.equal(rewritten.status, 200);
  assert.equal(rewritten.data.recap.source, 'auto');
  anthropic.mock.scenario = 'recap_error';
  const failed = await call('POST', `/api/sessions/${session.id}/recap/generate`);
  anthropic.mock.scenario = 'normal';
  assert.equal(failed.status, 502);
  assert.match(failed.data.error, /empty/);
  const kept = (await call('GET', `/api/sessions/${session.id}`)).data;
  assert.equal(kept.recap.text, RECAP_TEXT);
  assert.match(kept.recapError.message, /empty/);

  // Search covers the summary and the notes.
  assert.equal((await call('GET', '/api/sessions?q=FRIDAY')).data.find((s) => s.id === session.id).match.where, 'notes');
  assert.equal((await call('GET', '/api/sessions?q=invitation')).data.find((s) => s.id === session.id).match.where, 'recap');

  // The .txt has only what was said; the .md has everything.
  const sse = await fetch(`${base}/api/sessions/${session.id}/blocks/${session.blocks[2].id}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  await sse.text();
  const txt = await fetch(`${base}/api/sessions/${session.id}/export.txt`);
  assert.equal(txt.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.match(txt.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''Automatic%20summary\.txt$/);
  const text = await txt.text();
  const lines = text.split('\n');
  assert.equal(lines[0], 'Automatic summary');
  assert.match(lines[1], /2026|20\d\d/);
  assert.equal(lines.slice(2).join('\n'), [
    '',
    'Speaker 1: Good morning, thank you for being here.',
    '',
    'Speaker 2: Thank you for having us.',
    '',
    'Speaker 1: Could you tell me about your experience with Python?',
    '',
  ].join('\n'));
  assert.doesNotMatch(text, /five years|Summary\n|Call back/);
  const md = await (await fetch(`${base}/api/sessions/${session.id}/export.md`)).text();
  assert.match(md, /## Summary\n\nCall with Acme about the Python project/);
  assert.match(md, /## Personal notes\n\nCall back on Friday\./);
  assert.match(md, /five years/);

  // Removing the summary keeps the notes.
  const removed = await call('PUT', `/api/sessions/${session.id}/recap`, { text: '' });
  assert.equal(removed.data.recap, null);
  assert.equal(removed.data.notes.text, 'Call back on Friday.\nAsk about the team.');
});

test('summary: off when disabled, and never automatic or AI-written in «Transcription only»', async () => {
  const before = anthropic.requests.filter((r) => !r.body.stream && !r.body.output_config?.format).length;
  const off = await recordedSession({ settings: { autoRecap: false } });
  assert.equal(off.settings.autoRecap, false);
  await sleep(200);
  assert.equal((await call('GET', `/api/sessions/${off.id}`)).data.recap, null);
  assert.equal(anthropic.requests.filter((r) => !r.body.stream && !r.body.output_config?.format).length, before);

  const { data: free } = await call('POST', '/api/sessions', { languages: ['en'], mode: 'transcription' });
  const refused = await call('POST', `/api/sessions/${free.id}/recap/generate`);
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /transcription only/);
  const pasted = await call('PUT', `/api/sessions/${free.id}/recap`, { text: 'Summary written elsewhere.', notes: 'A note.' });
  assert.equal(pasted.data.recap.source, 'manual');
  assert.equal(pasted.data.notes.text, 'A note.');
  assert.equal(app.recapper.shouldAutoWrite(await app.store.get(free.id)), false);
});

test('malformed real-time messages are ignored and do not stop the server', async () => {
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'], mode: 'transcription' });
  const ch = await openChannel(session.id);
  await ch.waitFor((m) => m.type === 'status');
  for (const frame of ['null', '42', '"start"', 'true', '[]', '{"type":null}']) ch.ws.send(frame);
  await sleep(50);
  assert.equal((await call('GET', `/api/sessions/${session.id}`)).status, 200, 'the server is still running');
  ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();
});

test('«Transcription only»: merging the person who is talking keeps their words, without inventing a speaker', async () => {
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'], mode: 'transcription' });
  const [other, me] = session.speakers;
  const ch = await openChannel(session.id);
  ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  const t0 = Date.now();
  ch.ws.send(JSON.stringify({ type: 'speech', final: false, text: 'right', speakerId: other.id, startedAt: t0 }));
  await ch.waitFor((m) => m.type === 'interim' && m.segments.length);
  assert.equal((await call('POST', `/api/sessions/${session.id}/speakers/${other.id}/merge`, { into: me.id })).status, 200);
  // The browser still sends the merged speaker for the phrase in progress.
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'right let us start', speakerId: other.id, startedAt: t0 }));
  const block = await ch.waitFor((m) => m.type === 'block' && m.block.text === 'right let us start');
  assert.equal(block.block.speakerId, me.id);
  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();
  const { data: saved } = await call('GET', `/api/sessions/${session.id}`);
  assert.deepEqual(saved.speakers.map((s) => s.name), ['Me']);
  assert.equal(saved.currentSpeakerId, me.id);
});

test('a recording prepared for another mode is refused', async () => {
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'] });
  const ch = await openChannel(session.id);
  await ch.waitFor((m) => m.type === 'status');
  ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription' }));
  const error = await ch.waitFor((m) => m.type === 'error');
  assert.equal(error.fatal, true);
  assert.match(error.message, /mode/);
  assert.equal(app.hub.isRecording(session.id), false);
  ch.ws.close();
});

test('a refused session update changes nothing', async () => {
  const { data: session } = await call('POST', '/api/sessions', { title: 'Before', languages: ['en'] });
  assert.equal((await call('PATCH', `/api/sessions/${session.id}`, { mode: 'transcription', currentSpeakerId: 'spk_nope' })).status, 400);
  assert.equal((await call('PATCH', `/api/sessions/${session.id}`, { title: 'After', folderId: 'f_missing' })).status, 400);
  const { data: after } = await call('GET', `/api/sessions/${session.id}`);
  assert.equal(after.mode, 'full');
  assert.deepEqual(after.speakers, []);
  assert.equal(after.title, 'Before');
});

test('folders created at the same moment are all saved', async () => {
  const names = ['A', 'B', 'C', 'D', 'E'].map((n) => `Parallel ${n}`);
  const results = await Promise.all(names.map((name) => call('POST', '/api/folders', { name })));
  assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201, 201]);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'folders.json'), 'utf8')).map((f) => f.name);
  for (const name of names) assert.ok(onDisk.includes(name), `${name} missing`);
  await Promise.all(results.map((r) => call('DELETE', `/api/folders/${r.data.id}`)));
});

test('a recording cut short by a stopped server ends with its last words', async () => {
  const { SessionStore } = await import('../../server/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-crash-'));
  try {
    const id = 's_crashed1';
    const startedAt = Date.now() - 3 * 24 * 3600 * 1000;
    fs.mkdirSync(path.join(dir, 'sessions', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions', id, 'session.json'), JSON.stringify({
      id, title: 'Stopped', createdAt: startedAt, updatedAt: startedAt, languages: ['en'],
      speakers: [{ id: 'spk_a', name: 'Speaker 1', color: '#2563eb', isMe: false }],
      blocks: [{ id: 'b_1', speakerId: 'spk_a', text: 'hello', t0: startedAt + 1000, t1: startedAt + 65_000 }],
      recordings: [{ startedAt, endedAt: null, provider: 'soniox', languages: ['en'] }],
    }));
    const store = new SessionStore(dir);
    await store.init();
    assert.equal(store.list()[0].durationMs, 65_000);
    const loaded = await store.get(id);
    assert.equal(loaded.recordings[0].endedAt, startedAt + 65_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('folders inside folders: create, move, never inside themselves; deleting moves the contents up', async () => {
  const top = (await call('POST', '/api/folders', { name: 'Clients' })).data;
  assert.equal(top.parentId, null);
  assert.equal((await call('POST', '/api/folders', { name: 'X', parentId: 'f_missing' })).status, 400);
  const sub = (await call('POST', '/api/folders', { name: 'Northwind', parentId: top.id })).data;
  assert.equal(sub.parentId, top.id);
  const deep = (await call('POST', '/api/folders', { name: 'Quotes', parentId: sub.id })).data;

  // Never inside itself or one of its subfolders.
  for (const parentId of [top.id, sub.id, deep.id]) {
    const res = await call('PATCH', `/api/folders/${top.id}`, { parentId });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /inside itself/);
  }
  assert.equal((await call('PATCH', `/api/folders/${top.id}`, {})).status, 400);
  assert.equal((await call('PATCH', `/api/folders/${top.id}`, { parentId: 'f_missing' })).status, 400);

  // A session deep inside is found by the name of any folder above it.
  const { data: inDeep } = await call('POST', '/api/sessions', { title: 'Quote call', languages: ['en'], folderId: deep.id });
  const hit = (await call('GET', '/api/sessions?q=CLIENTS')).data.find((s) => s.id === inDeep.id);
  assert.deepEqual(hit.match, { where: 'folder', text: 'Clients › Northwind › Quotes' });

  // Moving to the top level and back (with a new name in the same request).
  assert.equal((await call('PATCH', `/api/folders/${deep.id}`, { parentId: null })).data.parentId, null);
  const back = (await call('PATCH', `/api/folders/${deep.id}`, { parentId: sub.id, name: 'Offers' })).data;
  assert.deepEqual([back.parentId, back.name], [sub.id, 'Offers']);

  // Deleting the middle folder moves its sessions and subfolders into its parent.
  const { data: inSub } = await call('POST', '/api/sessions', { title: 'Northwind note', languages: ['en'], folderId: sub.id });
  const removed = (await call('DELETE', `/api/folders/${sub.id}`)).data;
  assert.deepEqual([removed.subfolders, removed.moved, removed.parentId], [[deep.id], [inSub.id], top.id]);
  const folders = (await call('GET', '/api/folders')).data;
  assert.equal(folders.find((f) => f.id === deep.id).parentId, top.id);
  assert.equal((await call('GET', `/api/sessions/${inSub.id}`)).data.folderId, top.id);
  assert.equal((await call('GET', `/api/sessions/${inDeep.id}`)).data.folderId, deep.id);

  // Deleting a top-level folder brings its contents to the top level.
  const removedTop = (await call('DELETE', `/api/folders/${top.id}`)).data;
  assert.equal(removedTop.parentId, null);
  assert.equal((await call('GET', '/api/folders')).data.find((f) => f.id === deep.id).parentId, null);
  await call('DELETE', `/api/folders/${deep.id}`);
});

test('a damaged folders file is repaired: missing parents and loops go to the top level', async () => {
  const { SessionStore } = await import('../../server/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-folders-'));
  try {
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'folders.json'), JSON.stringify([
      { id: 'f_a', name: 'A', parentId: 'f_b', createdAt: 1 },
      { id: 'f_b', name: 'B', parentId: 'f_a', createdAt: 2 },
      { id: 'f_c', name: 'C', parentId: 'f_gone', createdAt: 3 },
      { id: 'f_d', name: 'D', createdAt: 4 },
    ]));
    const store = new SessionStore(dir);
    await store.init();
    const parents = Object.fromEntries(store.listFolders().map((f) => [f.id, f.parentId]));
    assert.deepEqual(parents, { f_a: null, f_b: 'f_a', f_c: null, f_d: null });
    assert.deepEqual(store.folderPath('f_b'), ['A', 'B']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A PNG made of its signature and header chunk: enough to be recognized. */
function pngHeader(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(13);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), length, Buffer.from('IHDR'), ihdr, Buffer.alloc(4)]);
}

test('images: uploaded, shown, sent to Claude with the documents, and deleted with their file', async () => {
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'] });
  const png = pngHeader(1200, 800);
  const form = new FormData();
  form.append('files', new Blob([png], { type: 'image/png' }), 'whiteboard.png');
  form.append('files', new Blob(['Agenda: project review']), 'agenda.txt');
  const upload = await call('POST', `/api/sessions/${session.id}/documents`, form);
  assert.equal(upload.status, 201);
  const image = upload.data.added.find((d) => d.name === 'whiteboard.png');
  assert.deepEqual(
    [image.kind, image.mediaType, image.width, image.height, image.file],
    ['image', 'image/png', 1200, 800, `${image.id}.png`],
  );

  // The original is served for the preview, with its type.
  const file = await fetch(`${base}/api/sessions/${session.id}/documents/${image.id}/file`);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'image/png');
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  const textDoc = upload.data.added.find((d) => d.name === 'agenda.txt');
  assert.equal((await fetch(`${base}/api/sessions/${session.id}/documents/${textDoc.id}/file`)).status, 404);

  // Find the answer sends the image, named, before the documents (and inside the cached part).
  const recorded = await recordedSession({ title: 'With an image' });
  const formB = new FormData();
  formB.append('files', new Blob([png], { type: 'image/png' }), 'whiteboard.png');
  formB.append('files', new Blob(['Agenda: project review']), 'agenda.txt');
  await call('POST', `/api/sessions/${recorded.id}/documents`, formB);
  await (await fetch(`${base}/api/sessions/${recorded.id}/blocks/${recorded.blocks[2].id}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })).text();
  const request = anthropic.requests.filter((r) => r.body.stream).at(-1);
  const content = request.body.messages[0].content;
  assert.deepEqual(content.slice(0, 3).map((c) => c.type), ['text', 'image', 'document']);
  assert.equal(content[0].text, 'Image from the user\'s documents: "whiteboard.png"');
  assert.deepEqual(content[1].source, { type: 'base64', media_type: 'image/png', data: png.toString('base64') });
  assert.equal(content[2].title, 'agenda.txt');
  assert.deepEqual(content[2].cache_control, { type: 'ephemeral' });

  // Deleting the document deletes the kept file.
  const stored = path.join(dataDir, 'sessions', session.id, 'docs', image.file);
  assert.ok(fs.existsSync(stored));
  await call('DELETE', `/api/sessions/${session.id}/documents/${image.id}`);
  assert.ok(!fs.existsSync(stored));
  assert.equal((await fetch(`${base}/api/sessions/${session.id}/documents/${image.id}/file`)).status, 404);
});

test('simultaneous translation: every block translated as it grows, in both modes', async () => {
  assert.equal((await call('POST', '/api/sessions', { languages: ['en'], settings: { translateTo: 'xx' } })).status, 400);

  // «Transcription only» with translation turned on.
  const { data: free } = await call('POST', '/api/sessions', { title: 'Translated', languages: ['en'], mode: 'transcription', settings: { translateTo: 'fr' } });
  // A phrase that has just started (no block yet) is translated while it is spoken.
  const pre = await openChannel(free.id);
  pre.ws.send(JSON.stringify({ type: 'start', mode: 'transcription' }));
  await pre.waitFor((m) => m.type === 'status' && m.state === 'live');
  pre.ws.send(JSON.stringify({ type: 'speech', final: false, text: 'hi there', speakerId: free.speakers[0].id, startedAt: Date.now() }));
  // Shown while it is being written, then complete.
  const partial = await pre.waitFor((m) => m.type === 'translation-live' && m.translation.partial);
  assert.ok('FR: hi there'.startsWith(partial.translation.text) && partial.translation.text.length < 'FR: hi there'.length);
  const phrase = await pre.waitFor((m) => m.type === 'translation-live' && !m.translation.partial);
  assert.deepEqual(phrase.translation, { lang: 'fr', text: 'FR: hi there', source: 'hi there' });
  pre.ws.send(JSON.stringify({ type: 'speech', final: true, text: '', speakerId: free.speakers[0].id, startedAt: Date.now() }));
  pre.ws.send(JSON.stringify({ type: 'stop' }));
  await pre.waitFor((m) => m.type === 'status' && m.state === 'idle' && pre.messages.some((x) => x.state === 'stopping'));
  pre.ws.close();
  assert.equal(free.settings.translateTo, 'fr');
  const ch = await openChannel(free.id);
  ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  const speaker = free.speakers[0].id;
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'hello everyone', speakerId: speaker, startedAt: Date.now() }));
  const first = await ch.waitFor((m) => m.type === 'translation' && m.translation?.text === 'FR: hello everyone' && !m.translation.partial);
  assert.deepEqual(first.translation, { lang: 'fr', text: 'FR: hello everyone', source: 'hello everyone' });
  const request = anthropic.requests.filter((r) => String(r.body.system).includes('simultaneous interpreter')).at(-1);
  assert.equal(request.body.model, 'claude-haiku-5-5');
  assert.deepEqual(request.body.thinking, { type: 'disabled' });
  assert.equal(request.body.output_config.effort, 'low');
  assert.match(request.body.system, /into French/);
  // Words still being recognized are translated too, before the phrase is final.
  ch.ws.send(JSON.stringify({ type: 'speech', final: false, text: 'let us', speakerId: speaker, startedAt: Date.now() }));
  await ch.waitFor((m) => m.type === 'translation' && m.blockId === first.blockId && m.translation.text === 'FR: hello everyone let us');
  // The block grows: its translation follows.
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'let us begin', speakerId: speaker, startedAt: Date.now() }));
  const grown = await ch.waitFor((m) => m.type === 'translation' && m.blockId === first.blockId && m.translation.text === 'FR: hello everyone let us begin');
  assert.equal(grown.translation.source, 'hello everyone let us begin');
  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();
  const { data: saved } = await call('GET', `/api/sessions/${free.id}`);
  assert.equal(saved.blocks[0].translation.text, 'FR: hello everyone let us begin');
  const md = await (await fetch(`${base}/api/sessions/${free.id}/export.md`)).text();
  assert.match(md, /_Translation \(fr\):_ FR: hello everyone let us begin/);

  // Turned off: nothing more is translated.
  await call('PATCH', `/api/sessions/${free.id}`, { settings: { translateTo: null } });
  const live = await app.store.get(free.id);
  assert.equal(app.translator.enabledFor(live), false);

  // Complete mode: every block of the conversation is translated, with the lines before it as context.
  const full = await recordedSession({ settings: { translateTo: 'fr' } });
  let blocks = [];
  for (let i = 0; i < 100 && !(blocks.length === 3 && blocks.every((b) => b.translation?.source === b.text)); i += 1) {
    await sleep(30);
    blocks = (await call('GET', `/api/sessions/${full.id}`)).data.blocks;
  }
  assert.deepEqual(blocks.map((b) => b.translation.text), [
    'FR: Good morning, thank you for being here.',
    'FR: Thank you for having us.',
    'FR: Could you tell me about your experience with Python?',
  ]);
  // The request for the last block (others may be answered meanwhile, in any order).
  const last = anthropic.requests
    .filter((r) => String(r.body.system).includes('simultaneous interpreter') && /<passage>\nCould you tell/.test(r.body.messages[0].content))
    .at(-1);
  // Earlier lines are context only, without names, and the language is asked explicitly.
  const content = last.body.messages[0].content;
  assert.match(content, /^<earlier_lines>\nGood morning, thank you for being here\.\nThank you for having us\.\n<\/earlier_lines>\n\n<passage>\n/);
  assert.match(content, /Translate only the passage into French \(français\)\.$/);
  assert.match(last.body.system, /never translate them and never include them/);
  assert.equal(last.body.output_config.format.type, 'json_schema');
});

test('simultaneous translation: a passage sent back untranslated is asked again; labels are removed', async () => {
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'], mode: 'transcription', settings: { translateTo: 'fr' } });
  const ch = await openChannel(session.id);
  ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  const speaker = session.speakers[0].id;
  const before = anthropic.requests.length;

  anthropic.mock.scenario = 'translate_echo_once';
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'unfortunately there is little we can do', speakerId: speaker, startedAt: Date.now() }));
  const fixed = await ch.waitFor((m) => m.type === 'translation' && m.translation?.text && !m.translation.partial);
  assert.ok(!ch.messages.some((m) => m.translation?.partial && m.translation.text === 'unfortunately there is little we can do'), 'an untranslated echo is never shown');
  assert.equal(fixed.translation.text, 'FR: unfortunately there is little we can do');
  const asked = anthropic.requests.slice(before).filter((r) => String(r.body.system).includes('simultaneous interpreter'));
  assert.equal(asked.length, 2, 'asked once more');
  assert.match(asked[1].body.messages[0].content, /Your previous answer was not in French\. Translate only the passage into French \(français\)\.$/);
  assert.match(asked[0].body.system, /only into French/);

  anthropic.mock.scenario = 'translate_label';
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'the basis is missing', speakerId: speaker, startedAt: Date.now() + 5000 }));
  const unlabeled = await ch.waitFor((m) => m.type === 'translation' && /the basis is missing/.test(m.translation?.source || '') && !m.translation.partial);
  anthropic.mock.scenario = 'normal';
  assert.doesNotMatch(unlabeled.translation.text, /Interlocut/);
  assert.match(unlabeled.translation.text, /^FR: /);
  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();
});

test('«Transcription only»: different voices become different speakers', async () => {
  const { fakeVoiceEngine, tone } = await import('../helpers/voices.js');
  const realEngine = app.hub.voiceEngine;
  app.hub.voiceEngine = async ({ onDownload }) => {
    onDownload();
    return fakeVoiceEngine;
  };
  try {
    const { data: session } = await call('POST', '/api/sessions', { languages: ['en'], mode: 'transcription' });
    const [other, me] = session.speakers;
    const ch = await openChannel(session.id);
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
    ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription', sampleRate: 16000, voices: true }));
    await ch.waitFor((m) => m.type === 'voice' && m.state === 'downloading');
    await ch.waitFor((m) => m.type === 'voice' && m.state === 'ready');

    let n = 0;
    // The audio arrives as fast as it is spoken, as from the browser.
    const phrase = async (freq, text, speakerId, extra = {}) => {
      await sleep(400); // a pause between phrases
      const startedAt = Date.now();
      for (let i = 0; i < 6; i += 1) {
        await sleep(200);
        ch.ws.send(tone(freq, 0.2));
      }
      ch.ws.send(JSON.stringify({ type: 'speech', final: true, text, speakerId, startedAt, ...extra }));
      n += 1;
      return (await ch.waitFor((m) => m.type === 'block' && m.block.text.endsWith(text))).block;
    };
    const a = await phrase(200, 'first voice', me.id);
    assert.equal(a.speakerId, other.id, 'the first voice is the speaker with no voice yet, not «Me»');
    const b = await phrase(800, 'second voice', other.id);
    assert.notEqual(b.speakerId, other.id);
    assert.equal(b.speakerId, ch.messages.findLast((m) => m.type === 'speakers').speakers.at(-1).id, 'a new speaker');
    assert.ok(ch.messages.some((m) => m.type === 'voice' && m.speakerId === b.speakerId));
    assert.equal((await phrase(200, 'the first one again', b.speakerId)).speakerId, other.id);
    // Picked by hand: it wins, and teaches «Me» its voice.
    assert.equal((await phrase(1400, 'it is me', me.id, { chosenAt: Date.now() })).speakerId, me.id);
    assert.equal((await phrase(1400, 'me again', other.id)).speakerId, me.id);

    // A block moved by hand moves the voice too.
    const moved = await call('PATCH', `/api/sessions/${session.id}/blocks/${b.id}`, { speakerId: other.id });
    assert.equal(moved.status, 200);
    ch.ws.send(JSON.stringify({ type: 'stop' }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
    const saved = (await call('GET', `/api/sessions/${session.id}`)).data;
    assert.equal(saved.voiceprints, undefined, 'voiceprints stay on the server');
    const stored = await app.store.get(session.id);
    assert.deepEqual(Object.keys(stored.voiceprints).sort(), [other.id, me.id].sort());
    assert.equal(n, 5);
    ch.ws.close();

    // Turned off: no audio analysis, the chosen speaker is kept.
    await call('PATCH', `/api/sessions/${session.id}`, { settings: { voiceId: false } });
    const ch2 = await openChannel(session.id);
    await ch2.waitFor((m) => m.type === 'status' && m.state === 'idle');
    ch2.ws.send(JSON.stringify({ type: 'start', mode: 'transcription', voices: true }));
    await ch2.waitFor((m) => m.type === 'status' && m.state === 'live');
    ch2.ws.send(tone(800, 1.5));
    ch2.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'without voices', speakerId: me.id, startedAt: Date.now() - 1500 }));
    assert.equal((await ch2.waitFor((m) => m.type === 'block' && m.block.text.endsWith('without voices'))).block.speakerId, me.id);
    assert.ok(!ch2.messages.some((m) => m.type === 'voice'));
    ch2.ws.send(JSON.stringify({ type: 'stop' }));
    await ch2.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch2.messages.some((x) => x.state === 'stopping'));
    ch2.ws.close();
  } finally {
    app.hub.voiceEngine = realEngine;
  }
});

test('«Transcription only»: when voices cannot be recognized, transcription goes on', async () => {
  const realEngine = app.hub.voiceEngine;
  app.hub.voiceEngine = async () => {
    throw new Error('missing component');
  };
  try {
    const { data: session } = await call('POST', '/api/sessions', { languages: ['en'], mode: 'transcription' });
    const ch = await openChannel(session.id);
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
    ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription', voices: true }));
    const off = await ch.waitFor((m) => m.type === 'voice' && m.state === 'off');
    assert.equal(off.message, 'missing component');
    ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: 'we carry on', speakerId: session.speakers[0].id, startedAt: Date.now() }));
    await ch.waitFor((m) => m.type === 'block' && m.block.text === 'we carry on');
    ch.ws.send(JSON.stringify({ type: 'stop' }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
    ch.ws.close();
  } finally {
    app.hub.voiceEngine = realEngine;
  }
});

test('«Transcription only»: a long phrase without pauses grows in one block while it is spoken', async () => {
  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'], mode: 'transcription' });
  const speakerId = session.speakers[0].id;
  const ch = await openChannel(session.id);
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
  ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  const all = Array.from({ length: 80 }, (_, i) => `w${i + 1}`);
  const startedAt = Date.now();
  // The browser keeps the phrase "not final", growing, as people talk without pausing.
  for (let n = 4; n <= 80; n += 4) {
    ch.ws.send(JSON.stringify({ type: 'speech', final: false, text: all.slice(0, n).join(' '), speakerId, startedAt }));
    await sleep(5);
  }
  // Before the phrase ends, its first words are already written in the block.
  await ch.waitFor((m) => m.type === 'block' && / w60\b/.test(m.block.text));
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: all.join(' '), speakerId, startedAt }));
  await ch.waitFor((m) => m.type === 'block' && m.block.text.endsWith(' w80'));
  const { blocks } = (await call('GET', `/api/sessions/${session.id}`)).data;
  assert.deepEqual(blocks.map((b) => b.text), [all.join(' ')], 'one block, every word once, in order');
  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();
});

test('simultaneous translation: the same language with punctuation added is not a translation', async () => {
  const { looksUntranslated } = await import('../../server/ai/translate.js');
  // The same words tidied up are not a translation; another language is (French samples).
  assert.equal(looksUntranslated('Closer at hand, there is also Charles de Gaulle.', 'closer at hand there is also charles de gaulle'), true);
  assert.equal(looksUntranslated('Plus près, il y a Charles de Gaulle', 'closer at hand there is also charles de gaulle'), false);
  assert.equal(looksUntranslated('Bonjour à tous', 'hello everyone'), false);

  const { data: session } = await call('POST', '/api/sessions', { languages: ['en'], mode: 'transcription', settings: { translateTo: 'fr' } });
  await call('PATCH', `/api/sessions/${session.id}`, { settings: { translateTo: 'fr' } });
  const ch = await openChannel(session.id);
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
  ch.ws.send(JSON.stringify({ type: 'start', mode: 'transcription' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
  anthropic.mock.scenario = 'translate_repunctuated_once';
  const source = 'the taxi takes twenty minutes and then the metro so we get downtown quickly';
  ch.ws.send(JSON.stringify({ type: 'speech', final: true, text: source, speakerId: session.speakers[0].id, startedAt: Date.now() }));
  const done = await ch.waitFor((m) => m.type === 'translation' && m.translation?.text && !m.translation.partial);
  assert.equal(done.translation.text, `FR: ${source}`, 'asked again, firmly');
  assert.ok(!ch.messages.some((m) => m.translation?.text?.startsWith('The taxi takes')), 'the tidied-up original is never shown');
  ch.ws.send(JSON.stringify({ type: 'stop' }));
  await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
  ch.ws.close();
});

test('complete mode: a long turn of one speaker stays in one block', async () => {
  const { DIALOGUE } = await import('../helpers/mocks.js');
  soniox.mock.dialogue = [
    { afterMs: 200, speaker: '1', final: 'So, let us start with the first point.' },
    { afterMs: 400, speaker: '1', final: 'The second is about timing.' },
    { afterMs: 600, speaker: '1', interim: 'The third' },
    { afterMs: 800, speaker: '1', final: 'The third is the budget.' },
    { afterMs: 1000, speaker: '1', final: 'Then we talk about the team.' },
    { afterMs: 1200, speaker: '1', final: 'And finally the calendar.' },
  ];
  try {
    const { data: session } = await call('POST', '/api/sessions', { languages: ['en'] });
    const ch = await openChannel(session.id);
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
    ch.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
    for (let i = 0; i < 15; i += 1) ch.ws.send(silence(100));
    await ch.waitFor((m) => m.type === 'block' && /calendar\.$/.test(m.block.text));
    // The third sentence, while still being recognized, is already shown below.
    const third = ch.messages.find((m) => m.type === 'interim' && m.segments.some((seg) => /The third/.test(seg.text)));
    assert.ok(third.segments[0].attachTo, 'the words being said go in the same block');
    ch.ws.send(JSON.stringify({ type: 'stop' }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
    ch.ws.close();
    const { blocks } = (await call('GET', `/api/sessions/${session.id}`)).data;
    assert.deepEqual(blocks.map((b) => b.text), [
      'So, let us start with the first point. The second is about timing. The third is the budget. Then we talk about the team. And finally the calendar.',
    ]);
    assert.equal(new Set(blocks.map((b) => b.speakerId)).size, 1);
  } finally {
    soniox.mock.dialogue = DIALOGUE;
  }
});

test('Find the answer works with Claude Opus 5.5 (personal version) and Claude Haiku 5.5 (public app)', async () => {
  const { webSearchTool, fallbackParams } = await import('../../server/ai/client.js');
  // Opus: web search with dynamic filtering, and a fallback model when it declines.
  assert.equal(webSearchTool('claude-opus-5-5', 3).type, 'web_search_20260209');
  assert.equal(fallbackParams('claude-opus-5-5').fallbacks, 'default');
  // Haiku 5.5: the basic web search, and no server-side fallback (it has none).
  assert.deepEqual(webSearchTool('claude-haiku-5-5', 3), { type: 'web_search_20250305', name: 'web_search', max_uses: 3 });
  assert.deepEqual(fallbackParams('claude-haiku-5-5'), {});
});

test('public app with Claude Haiku 5.5: answers grounded in the session documents, request kept under 100K tokens', async () => {
  const model = config.answerModel;
  config.answerModel = 'claude-haiku-5-5';
  try {
    const { data: session } = await call('POST', '/api/sessions', { title: 'Call Haiku', languages: ['en'] });
    const ch = await openChannel(session.id);
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
    ch.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
    for (let i = 0; i < 20; i += 1) ch.ws.send(silence(100));
    const question = (await ch.waitFor((m) => m.type === 'block' && /Python\?$/.test(m.block.text))).block;
    ch.ws.send(JSON.stringify({ type: 'stop' }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
    ch.ws.close();

    // A proposal, and a huge company manual where only one page is about Python.
    await call('POST', `/api/sessions/${session.id}/documents`, { title: 'Proposal', text: 'Acme proposal. 5 years of Python at Acme: data pipelines for 2 million users.' });
    const filler = 'Internal safety and maintenance procedure for the production plants. '.repeat(3600); // ~250K characters
    await call('POST', `/api/sessions/${session.id}/documents`, {
      title: 'Company manual',
      text: `${filler}\n\nThe data team uses Python and Airflow for the pipelines.\n\n${filler}`,
    });

    const before = anthropic.requests.length;
    await readSse(await fetch(`${base}/api/sessions/${session.id}/blocks/${question.id}/answer`, { method: 'POST' }));
    // The Find the answer request (the context briefing also runs on Haiku, without streaming).
    const request = anthropic.requests.slice(before).find((r) => r.body.model === 'claude-haiku-5-5' && r.body.stream);
    assert.ok(request, 'answered by Claude Haiku 5.5');
    const docs = request.body.messages[0].content.filter((b) => b.type === 'document');
    const proposal = docs.find((d) => d.title === 'Proposal');
    assert.match(proposal.source.data, /5 years of Python/, 'the proposal goes in full');
    const manual = docs.find((d) => d.title === 'Company manual');
    assert.match(manual.source.data, /Python and Airflow/, 'the passage of the manual about the question is chosen');
    assert.match(manual.context, /Excerpts selected/);
    // Well under 100K tokens (about 4 characters per token in English).
    const chars = JSON.stringify(request.body.messages).length + JSON.stringify(request.body.system).length;
    assert.ok(chars < 330_000, `request of ${chars} characters`);
    // The model is told to build the answer on the documents' specific facts.
    assert.match(request.body.system[0].text, /find the parts of the documents that relate to what was asked/);
    assert.equal(request.body.fallbacks, undefined, 'no server-side fallback on Haiku 5.5');
  } finally {
    config.answerModel = model;
  }
});

test('assistant chat: Claude Opus 5.5 answers from the whole transcript, the documents and the notes; kept with the session', async () => {
  const model = config.answerModel;
  config.answerModel = 'claude-haiku-5-5'; // the chat does not follow «Find the answer»
  try {
    const { data: session } = await call('POST', '/api/sessions', { title: 'Chat', languages: ['en'] });
    const ch = await openChannel(session.id);
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
    ch.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
    for (let i = 0; i < 20; i += 1) ch.ws.send(silence(100));
    await ch.waitFor((m) => m.type === 'block' && /Python\?$/.test(m.block.text));
    ch.ws.send(JSON.stringify({ type: 'stop' }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
    await call('POST', `/api/sessions/${session.id}/documents`, { title: 'Proposal', text: 'Acme: 5 years of Python at Acme.' });
    await call('PATCH', `/api/sessions/${session.id}`, { settings: { instructions: 'I am presenting the project.' } });

    assert.equal((await call('POST', `/api/sessions/${session.id}/chat`, { question: '  ' })).status, 400);
    const before = anthropic.requests.length;
    const res = await fetch(`${base}/api/sessions/${session.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'What have we talked about so far?' }),
    });
    const events = await readSse(res);
    assert.ok(events.some((e) => e.event === 'delta'), 'streamed');
    const done = events.find((e) => e.event === 'done').data.message;
    assert.equal(done.status, 'done');
    assert.ok(done.text.length > 10);

    const sentToAi = anthropic.requests.slice(before).find((r) => r.body.stream).body;
    assert.equal(sentToAi.model, 'claude-opus-5-5');
    const content = sentToAi.messages[0].content;
    assert.equal(content.find((b) => b.type === 'document').title, 'Proposal');
    const text = content.at(-1).text;
    assert.match(text, /Good morning, thank you for being here\./, 'the whole transcript');
    assert.match(text, /Could you tell me about your experience with Python\?/);
    assert.match(text, /<question>\nWhat have we talked about so far\?\n<\/question>/);
    assert.match(sentToAi.system[0].text, /assistant inside the user's transcription app/);
    assert.match(sentToAi.system[0].text, /I am presenting the project\./);

    // The chat is kept with the session; the next question sees the earlier ones.
    const saved = (await call('GET', `/api/sessions/${session.id}`)).data;
    assert.deepEqual(saved.chat.map((m) => m.role), ['user', 'assistant']);
    assert.equal(saved.chat[0].text, 'What have we talked about so far?');
    const before2 = anthropic.requests.length;
    await readSse(await fetch(`${base}/api/sessions/${session.id}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'And who asked the question about Python?' }) }));
    const second = anthropic.requests.slice(before2).find((r) => r.body.stream).body.messages[0].content.at(-1).text;
    assert.match(second, /<earlier_chat>\nUser: What have we talked about so far\?\n\nAssistant: /);

    assert.equal((await call('DELETE', `/api/sessions/${session.id}/chat`)).status, 204);
    assert.deepEqual((await call('GET', `/api/sessions/${session.id}`)).data.chat, []);
    ch.ws.close();
  } finally {
    config.answerModel = model;
  }
});

test('Find the answer finds the last question in the clicked block, as it is when clicked', async () => {
  const { DIALOGUE } = await import('../helpers/mocks.js');
  soniox.mock.dialogue = [
    { afterMs: 200, speaker: '2', final: 'Good morning, everyone.' },
    { afterMs: 400, speaker: '1', final: 'Let us start with your background. What experience do you have with Python?' },
    { afterMs: 1400, speaker: '1', final: 'Good, and then I would like to know: when can we start?' },
  ];
  try {
    const { data: session } = await call('POST', '/api/sessions', { languages: ['en'] });
    const ch = await openChannel(session.id);
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
    ch.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
    for (let i = 0; i < 6; i += 1) ch.ws.send(silence(100));
    const first = await ch.waitFor((m) => m.type === 'block' && /Python\?$/.test(m.block.text));
    const ask = () => call('POST', `/api/sessions/${session.id}/blocks/${first.block.id}/question`);
    const before = anthropic.requests.length;
    assert.equal((await ask()).data.question, 'What experience do you have with Python? (question found)');
    const sent = anthropic.requests.slice(before).find((r) => /last question or request/i.test(String(r.body.system))).body;
    assert.match(sent.messages[0].content, /<earlier_conversation>\n.*Good morning, everyone\.\n<\/earlier_conversation>/);
    assert.match(sent.messages[0].content, /<selected_passage>\n.*What experience do you have with Python\?\n<\/selected_passage>/);

    // The same speaker goes on (same block): a later click finds the newer question.
    for (let i = 0; i < 12; i += 1) ch.ws.send(silence(100));
    await ch.waitFor((m) => m.type === 'block' && m.block.id === first.block.id && /start\?$/.test(m.block.text));
    assert.equal((await ask()).data.question, 'Good, and then I would like to know: when can we start? (question found)');
    ch.ws.send(JSON.stringify({ type: 'stop' }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
    ch.ws.close();
  } finally {
    soniox.mock.dialogue = DIALOGUE;
  }
});

test('«Continue»: after the other person replied, the next step uses what was said since the last answer', async () => {
  const { DIALOGUE } = await import('../helpers/mocks.js');
  soniox.mock.dialogue = [
    { afterMs: 200, speaker: '1', final: 'Tell us about a difficult project.' },
    { afterMs: 1400, speaker: '2', final: 'Do you mean a technical project or a management one?' },
    { afterMs: 1600, speaker: '1', final: 'Technical, with a large team.' },
  ];
  try {
    const { data: session } = await call('POST', '/api/sessions', { languages: ['en'] });
    const ch = await openChannel(session.id);
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle');
    ch.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'live');
    for (let i = 0; i < 4; i += 1) ch.ws.send(silence(100));
    const question = (await ch.waitFor((m) => m.type === 'block' && /project\.$/.test(m.block.text))).block;
    const answerUrl = `${base}/api/sessions/${session.id}/blocks/${question.id}/answer`;
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(readSse);

    // Step 1 (e.g. a clarifying question to ask), and a question to the assistant.
    await post(answerUrl, { question: 'Tell us about a difficult project.' });
    await post(`${base}/api/sessions/${session.id}/chat`, { question: 'What should I ask?' });

    // The conversation goes on: the user asks, the client replies.
    for (let i = 0; i < 14; i += 1) ch.ws.send(silence(100));
    await ch.waitFor((m) => m.type === 'block' && /large team\.$/.test(m.block.text));

    // Find the answer, next step.
    let before = anthropic.requests.length;
    const events = await post(answerUrl, { followUp: true, liveText: 'and how long it lasted' });
    const done = events.find((e) => e.event === 'done').data.answer;
    assert.equal(done.status, 'done');
    assert.equal(done.steps.length, 1, 'the previous step is kept');
    assert.equal(done.question, 'Tell us about a difficult project.');
    let text = anthropic.requests.slice(before).find((r) => r.body.stream).body.messages[0].content.at(-1).text;
    assert.match(text, /<your_previous_steps>\nStep 1:\nI have \*\*five years\*\*/);
    const since = /<said_since_your_last_step>\n([\s\S]*?)\n<\/said_since_your_last_step>/.exec(text)[1];
    assert.match(since, /Do you mean a technical project or a management one\?/);
    assert.match(since, /Technical, with a large team\./);
    assert.match(since, /\(being said right now\) and how long it lasted/);
    assert.doesNotMatch(since, /Tell us about a difficult project/, 'only what was said after the last step');
    assert.equal((await call('GET', `/api/sessions/${session.id}`)).data.answers[question.id].steps.length, 1);

    // The assistant, next step.
    before = anthropic.requests.length;
    await post(`${base}/api/sessions/${session.id}/chat`, { followUp: true });
    text = anthropic.requests.slice(before).find((r) => r.body.stream).body.messages[0].content.at(-1).text;
    assert.match(text, /<said_since_your_last_reply>\n[\s\S]*Technical, with a large team\.\n<\/said_since_your_last_reply>/);
    assert.match(text, /Continue with the next step/);
    const chat = (await call('GET', `/api/sessions/${session.id}`)).data.chat;
    assert.equal(chat.at(-2).text, 'Continue: the reply is in the transcript.');
    assert.equal(chat.at(-2).followUp, true);

    ch.ws.send(JSON.stringify({ type: 'stop' }));
    await ch.waitFor((m) => m.type === 'status' && m.state === 'idle' && ch.messages.some((x) => x.state === 'stopping'));
    ch.ws.close();
  } finally {
    soniox.mock.dialogue = DIALOGUE;
  }
});
