// «Find the answer» with Claude Haiku 5.5 (an Anthropic stand-in), and the
// reading of documents: what the app sends is used and not kept, and one
// answer is counted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { Answerer } from '../src/ai/answer.js';
import { consume } from '../src/entitlements.js';
import { startAnthropicMock } from '../../test/helpers/mocks.js';

let db;
let anthropic;
let server;
let base;
const sent = [];

before(async () => {
  anthropic = await startAnthropicMock();
  db = await openDatabase();
  const answerer = new Answerer({ apiKey: 'test', baseURL: anthropic.url });
  const { app } = createApp({ db, mailer: { send: async (m) => sent.push(m) }, authSecret: 'test-secret-1234567890', answerer, devShowCodes: true });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  await anthropic?.close();
  await db?.close();
});

async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
}

/** Local testing: the code comes back in the response too. */
async function signIn(email) {
  const { data } = await call('POST', '/v1/auth/code', { email });
  assert.match(data.devCode, /^\d{6}$/);
  return (await call('POST', '/v1/auth/verify', { email, code: data.devCode, platform: 'web', deviceId: `browser-${email}` })).data;
}

function events(sse) {
  return sse.split('\n\n').filter(Boolean).map((chunk) => {
    const [, event] = /^event: (.+)$/m.exec(chunk);
    const [, data] = /^data: (.+)$/m.exec(chunk);
    return { event, data: JSON.parse(data) };
  });
}

const request = {
  question: 'Could you tell me about your experience with Python?',
  speaker: 'Recruiter',
  transcript: [
    { speaker: 'Recruiter', text: 'Good morning, thank you for being here.' },
    { speaker: 'Me', text: 'Thank you for having us.', isMe: true },
    { speaker: 'Recruiter', text: 'Could you tell me about your experience with Python?' },
  ],
  documents: [{ name: 'CV.pdf', text: 'Alex Martin. 5 years of Python at Acme.' }],
  instructions: 'I am the candidate.',
};

test('the answer is written by Claude Haiku 5.5 from the transcript and the documents, and one answer is counted', async () => {
  const user = await signIn('anna@example.com');
  const before = anthropic.requests.length;
  const res = await call('POST', '/v1/answer', request, user.token);
  assert.equal(res.status, 200);
  const evs = events(res.data);
  assert.ok(evs.some((e) => e.event === 'text'), 'streamed while written');
  const done = evs.find((e) => e.event === 'done').data;
  assert.ok(done.text.length > 20);
  assert.equal(done.left.answers, 19);

  const sentToAi = anthropic.requests.slice(before).find((r) => r.body.stream).body;
  assert.equal(sentToAi.model, 'claude-haiku-5-5');
  const content = sentToAi.messages[0].content;
  assert.equal(content.find((b) => b.type === 'document').title, 'CV.pdf');
  const text = content.at(-1).text;
  assert.match(text, /<participants>\n- Recruiter\n- Me \(the user\)/);
  assert.match(text, /Recruiter: Could you tell me about your experience with Python\?/);
  assert.match(text, /<selected_passage speaker="Recruiter">/);
  assert.match(sentToAi.system[0].text, /I am the candidate\./);
  assert.equal(sentToAi.tools[0].type, 'web_search_20250305', 'the basic web search on Haiku');
  assert.equal(sentToAi.output_config.effort, 'low');
  // Nothing of it is kept on the server.
  const tables = (await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")).map((r) => r.table_name);
  assert.ok(!tables.some((t) => /session|block|answer|document/.test(t)), tables.join(', '));
});

test('with no answers left the app is told to offer the subscription; a failed answer costs nothing', async () => {
  const user = await signIn('bruno@example.com');
  anthropic.mock.scenario = 'refusal';
  const refused = events((await call('POST', '/v1/answer', request, user.token)).data);
  anthropic.mock.scenario = 'normal';
  assert.equal(refused.at(-1).event, 'error');
  assert.equal((await call('GET', '/v1/me', null, user.token)).data.balance.left.answers, 20, 'not counted');

  await consume(db, user.user.id, 'answers', 20);
  const res = await call('POST', '/v1/answer', request, user.token);
  assert.equal(res.status, 402);
  assert.equal(res.data.paywall.reason, 'trial_answers_used');
  assert.match(res.data.error, /Subscribe to continue/);
  assert.equal((await call('POST', '/v1/answer', { ...request, question: '' }, user.token)).status, 400);
});

test('documents: the text is read and given back to the app, which keeps it', async () => {
  const user = await signIn('carlo@example.com');
  const form = new FormData();
  form.append('file', new Blob(['Experience: 5 years with Python.\nFrench B2.']), 'CV é.txt');
  const res = await fetch(`${base}/v1/documents/extract`, { method: 'POST', headers: { authorization: `Bearer ${user.token}` }, body: form });
  const doc = await res.json();
  assert.equal(res.status, 200);
  assert.equal(doc.name, 'CV é.txt');
  assert.equal(doc.kind, 'text');
  assert.match(doc.text, /5 years with Python/);

  const old = new FormData();
  old.append('file', new Blob(['x']), 'old.doc');
  const refused = await fetch(`${base}/v1/documents/extract`, { method: 'POST', headers: { authorization: `Bearer ${user.token}` }, body: old });
  assert.equal(refused.status, 415);
  assert.match((await refused.json()).error, /save it as \.docx/);
});

test('self-hosted with ANSWER_MODEL set to Claude Opus 5.5: the whole session, documents in full, filtered web search', async () => {
  const opus = createApp({ db, mailer: { send: async () => {} }, authSecret: 'test-secret-1234567890', devShowCodes: true, answerer: new Answerer({ apiKey: 'test', baseURL: anthropic.url, model: 'claude-opus-5-5' }) }).app;
  const srv = opus.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const post = async (path, body, token) => {
    const res = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return res.headers.get('content-type')?.includes('json') ? res.json() : res.text();
  };
  const { devCode } = await post('/v1/auth/code', { email: 'owner@example.com' });
  const { token } = await post('/v1/auth/verify', { email: 'owner@example.com', code: devCode, platform: 'macos', deviceId: 'mac-of-the-owner' });

  // A long interview: the first thing said is far beyond Haiku's limit.
  const transcript = [{ speaker: 'Recruiter', text: 'FIRST SENTENCE: let us talk about the Product Manager role at Acme.' }];
  for (let i = 0; i < 400; i += 1) transcript.push({ speaker: i % 2 ? 'Me' : 'Recruiter', text: `Turn ${i}: ${'details of the conversation '.repeat(12)}`, isMe: i % 2 === 1 });
  transcript.push({ speaker: 'Recruiter', text: 'So, why this role in particular?' });
  const manual = 'Acme manual. '.repeat(15_000); // ~210K characters: in full for Opus
  const before = anthropic.requests.length;
  const sse = await post('/v1/answer', { ...request, transcript, question: 'So, why this role in particular?', documents: [{ name: 'Manual.txt', text: manual }] }, token);
  assert.match(sse, /event: done/);
  const body = anthropic.requests.slice(before).find((r) => r.body.stream).body;
  assert.equal(body.model, 'claude-opus-5-5');
  const text = body.messages[0].content.at(-1).text;
  assert.match(text, /FIRST SENTENCE: let us talk about the Product Manager role/, 'the whole session, from the start');
  assert.doesNotMatch(text, /turns are omitted/);
  const doc = body.messages[0].content.find((b) => b.type === 'document');
  assert.equal(doc.source.data.length, manual.length, 'the document in full');
  assert.equal(body.tools[0].type, 'web_search_20260209');
  assert.equal(body.fallbacks, 'default');
  srv.close();
});

test('the public app (Haiku 5.5) keeps the most recent part of a very long session', async () => {
  const user = await signIn('long@example.com');
  const transcript = [{ speaker: 'Recruiter', text: 'FIRST SENTENCE far away.' }];
  for (let i = 0; i < 400; i += 1) transcript.push({ speaker: 'Recruiter', text: `Turn ${i}: ${'details of the conversation '.repeat(12)}` });
  const before = anthropic.requests.length;
  await call('POST', '/v1/answer', { ...request, transcript }, user.token);
  const text = anthropic.requests.slice(before).find((r) => r.body.stream).body.messages[0].content.at(-1).text;
  assert.match(text, /turns are omitted/);
  assert.doesNotMatch(text, /PRIMA FRASE/);
  assert.match(text, /Turn 399/);
});
