// Live transcription through the server: the audio sent on to the transcription
// service (a Soniox stand-in), the transcript built and sent to the app (which
// keeps it on the device), and the recorded time taken from the balance. The
// server keeps nothing of the conversation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { openDatabase } from '../src/db.js';
import { createServer } from '../src/app.js';
import { SonioxClient } from '../src/stt/soniox.js';
import { consume, getBalance, setOptions } from '../src/entitlements.js';
import { startSonioxMock } from '../../test/helpers/mocks.js';

let db;
let soniox;
let srv;
let base;
const sent = [];

before(async () => {
  soniox = await startSonioxMock();
  db = await openDatabase();
  const stt = {
    create: ({ languages, sampleRate }) => new SonioxClient({ apiKey: 'test', url: soniox.url, model: 'stt-rt-v6', languages, sampleRate }),
  };
  srv = createServer({ db, mailer: { send: async (m) => sent.push(m) }, authSecret: 'test-secret-1234567890', stt });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
});
after(async () => {
  srv?.live.close();
  srv?.server.close();
  await soniox?.close();
  await db?.close();
});

async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function signIn(email) {
  await call('POST', '/v1/auth/code', { email });
  const code = /\b(\d{6})\b/.exec(sent.findLast((m) => m.to === email).subject)[1];
  return (await call('POST', '/v1/auth/verify', { email, code, device: 'Test', platform: 'web', deviceId: `browser-${email}` })).data;
}

/** A live connection with the messages received and a way to wait for one. */
function live() {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/live`);
  const messages = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    messages.push(msg);
    for (const w of [...waiters]) if (w.match(msg)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(msg);
    }
  });
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  const opened = new Promise((r) => ws.on('open', r));
  return {
    ws,
    messages,
    closed,
    opened,
    send: (msg) => ws.send(JSON.stringify(msg)),
    blocks() {
      // As the app keeps them: the latest version of each block, in order.
      const byId = new Map();
      for (const m of messages) if (m.type === 'block') byId.set(m.block.id, m.block);
      return [...byId.values()];
    },
    waitFor(match, ms = 8000) {
      const found = messages.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        waiters.push({ match, resolve });
        setTimeout(() => reject(new Error(`timeout; got ${JSON.stringify(messages.map((m) => m.type))}`)), ms);
      });
    },
  };
}

async function connect(token) {
  const ch = live();
  await ch.opened;
  ch.send({ type: 'auth', token });
  await ch.waitFor((m) => m.type === 'ready');
  return ch;
}

/** Sends `seconds` of (silent) audio on a stream, in 100 ms frames. */
async function audio(ch, seconds, stream = 0) {
  for (let i = 0; i < seconds * 10; i += 1) {
    ch.ws.send(Buffer.concat([Buffer.from([stream]), Buffer.alloc(3200)]));
    if (i % 20 === 0) await new Promise((r) => setImmediate(r));
  }
}

test('in person: the transcript is sent to the app, and the recorded time comes off the balance', async () => {
  const user = await signIn('carla@example.com');
  const ch = await connect(user.token);
  ch.send({ type: 'start', sessionId: 'local-1', languages: ['en', 'fr'], mode: 'room' });
  const started = await ch.waitFor((m) => m.type === 'started');
  assert.deepEqual(started.streams, ['room']);
  assert.equal(started.left.seconds, 3600);
  assert.deepEqual(soniox.sessions.at(-1).config.language_hints, ['en', 'fr']);

  await audio(ch, 25);
  await ch.waitFor((m) => m.type === 'block' && /Python\?$/.test(m.block.text));
  await ch.waitFor((m) => m.type === 'balance' && m.left.seconds === 3580);
  ch.send({ type: 'stop' });
  const stopped = await ch.waitFor((m) => m.type === 'stopped');
  assert.equal(stopped.recordedSeconds, 25);
  assert.equal(stopped.left.seconds, 3575, '25 seconds taken: 10 + 10 + the last 5');

  const blocks = ch.blocks();
  assert.deepEqual(blocks.map((b) => b.text), [
    'Good morning, thank you for being here.',
    'Thank you for having us.',
    'Could you tell me about your experience with Python?',
  ]);
  const speakers = ch.messages.findLast((m) => m.type === 'speakers');
  assert.deepEqual(speakers.speakers.map((s) => s.name), ['Speaker 1', 'Speaker 2']);
  assert.equal(blocks[0].speakerId, blocks[2].speakerId);
  assert.deepEqual(Object.keys(speakers.speakerMap).sort(), ['1', '2'], 'the labels, kept by the app for the next recording');
  ch.ws.close();
});

test('a new recording in the same session keeps its speakers and names', async () => {
  const user = await signIn('ugo@example.com');
  const speakers = [{ id: 'spk_a', name: 'Recruiter Acme', color: '#2563eb', isMe: false }, { id: 'spk_me', name: 'Me', color: '#db2777', isMe: true }];
  const ch = await connect(user.token);
  ch.send({ type: 'start', sessionId: 'local-2', languages: ['en'], mode: 'room', speakers, speakerMap: { 1: 'spk_a' } });
  await ch.waitFor((m) => m.type === 'started');
  await audio(ch, 20);
  await ch.waitFor((m) => m.type === 'block' && /Python\?$/.test(m.block.text));
  ch.send({ type: 'stop' });
  await ch.waitFor((m) => m.type === 'stopped');
  const blocks = ch.blocks();
  assert.equal(blocks[0].speakerId, 'spk_a', 'speaker 1 is still «Recruiter Acme»');
  assert.equal(ch.messages.findLast((m) => m.type === 'speakers').speakers.find((s) => s.id === 'spk_a').name, 'Recruiter Acme');
  ch.ws.close();
});

test('call in headphones: two streams, the microphone is always “Me”, and the time is counted once', async () => {
  const user = await signIn('dario@example.com');
  const before = soniox.sessions.length;
  const ch = await connect(user.token);
  ch.send({ type: 'start', sessionId: 'local-3', languages: ['en'], mode: 'headphones' });
  const started = await ch.waitFor((m) => m.type === 'started');
  assert.deepEqual(started.streams, ['me', 'call']);
  assert.equal(soniox.sessions.length - before, 2, 'one transcription stream each');
  const me = started.speakers.find((s) => s.isMe);
  assert.equal(me.name, 'Me');

  await audio(ch, 12, 0); // microphone
  await audio(ch, 12, 1); // call
  await ch.waitFor(() => ch.blocks().filter((b) => b.text.endsWith('Python?')).length >= 2);
  ch.send({ type: 'stop' });
  const stopped = await ch.waitFor((m) => m.type === 'stopped');
  assert.equal(stopped.left.seconds, 3600 - 12, 'the recording time, not the two streams');

  const blocks = ch.blocks();
  assert.ok(blocks.filter((b) => b.speakerId === me.id).length >= 1);
  assert.ok(blocks.filter((b) => b.speakerId !== me.id).length >= 2);
  const others = ch.messages.findLast((m) => m.type === 'speakers').speakers.filter((s) => !s.isMe);
  assert.deepEqual(others.map((s) => s.name), ['Speaker 1', 'Speaker 2'], 'the voices of the call told apart');
  ch.ws.close();
});

test('simultaneous translation: only with the plan option, and the time counts double', async () => {
  const user = await signIn('elena@example.com');
  const ch = await connect(user.token);
  ch.send({ type: 'start', sessionId: 'local-4', languages: ['en'], mode: 'room', translating: true });
  assert.equal((await ch.waitFor((m) => m.type === 'error')).code, 'translation');

  await setOptions(db, user.user.id, { translation: true });
  ch.send({ type: 'start', sessionId: 'local-4', languages: ['en'], mode: 'room', translating: true });
  await ch.waitFor((m) => m.type === 'started');
  await audio(ch, 10);
  ch.send({ type: 'stop' });
  assert.equal((await ch.waitFor((m) => m.type === 'stopped')).left.seconds, 3600 - 20, '10 seconds translated count 20');
  ch.ws.close();
});

test('when the trial hour runs out the recording stops and the app is told to offer the subscription', async () => {
  const user = await signIn('franco@example.com');
  await consume(db, user.user.id, 'seconds', 3600 - 15); // 15 seconds left
  const ch = await connect(user.token);
  ch.send({ type: 'start', sessionId: 'local-5', languages: ['en'], mode: 'room' });
  await ch.waitFor((m) => m.type === 'started');
  await audio(ch, 30);
  const limit = await ch.waitFor((m) => m.type === 'limit');
  assert.match(limit.message, /has stopped\. You have used the free trial’s hour of recording\. Subscribe to continue: €9\.99 per month, 3 hours and 60 Find the answer\./);
  assert.deepEqual([limit.paywall.reason, limit.paywall.offer], ['trial_hours_used', 'subscription']);
  await ch.waitFor((m) => m.type === 'stopped');
  assert.equal((await getBalance(db, user.user.id)).left.seconds, 0);

  ch.send({ type: 'start', sessionId: 'local-5', languages: ['en'], mode: 'room' });
  const refused = await ch.waitFor((m) => m.type === 'error' && m.code === 'no_balance');
  assert.equal(refused.paywall.reason, 'trial_hours_used');
  ch.ws.close();
});

test('the server keeps nothing of the conversations, and a session records on one device at a time', async () => {
  const tables = (await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")).map((r) => r.table_name);
  assert.ok(!tables.includes('sessions') && !tables.includes('blocks'), `no sessions or transcripts: ${tables}`);

  const user = await signIn('gina@example.com');
  const a = await connect(user.token);
  const b = await connect(user.token);
  a.send({ type: 'start', sessionId: 'local-6', languages: ['en'], mode: 'room' });
  await a.waitFor((m) => m.type === 'started');
  b.send({ type: 'start', sessionId: 'local-6', languages: ['en'], mode: 'room' });
  assert.equal((await b.waitFor((m) => m.type === 'error')).code, 'busy');
  b.send({ type: 'start', sessionId: 'local-7', languages: ['xx'], mode: 'room' });
  assert.equal((await b.waitFor((m) => m.type === 'error' && m.code === 'session')).message, 'Choose at least one language.');
  a.send({ type: 'stop' });
  await a.waitFor((m) => m.type === 'stopped');
  a.ws.close();
  b.ws.close();
});

test('without signing in nothing happens, and a wrong token closes the connection', async () => {
  const ch = live();
  await ch.opened;
  ch.send({ type: 'start', sessionId: 'x', languages: ['en'], mode: 'room' });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(ch.messages, []);
  ch.send({ type: 'auth', token: 'iw_fake' });
  assert.equal(await ch.closed, 4001);
});
