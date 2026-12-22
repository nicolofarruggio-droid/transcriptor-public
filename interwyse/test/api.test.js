// The HTTP API: catalog, sign-in by email code, account and balance.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

let db;
let server;
let base;
const sent = [];
let now = new Date('2026-12-01T09:00:00Z');

before(async () => {
  db = await openDatabase();
  const mailer = { send: async (msg) => sent.push(msg) };
  const { app } = createApp({ db, mailer, authSecret: 'test-secret-1234567890', clock: () => now });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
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

const codeIn = (msg) => /\b(\d{6})\b/.exec(msg.subject)[1];

test('the catalog has the plan, the trial and the packs with their prices', async () => {
  const { data } = await call('GET', '/v1/catalog');
  assert.equal(data.currency, 'EUR');
  assert.deepEqual(data.plans.map((p) => [p.id, p.priceCents, p.seconds / 3600, p.answers]), [['base', 999, 3, 60]]);
  assert.deepEqual(data.trial, { days: 14, seconds: 3600, answers: 20 });
  assert.deepEqual(data.packs.map((p) => [p.name, p.seconds / 3600, p.answers, p.priceCents]), [
    ['S', 3, 60, 999], ['M', 5, 100, 1599], ['L', 10, 200, 2999], ['XL', 20, 400, 5799],
    ['XXL', 30, 600, 8599], ['Pro', 50, 1000, 13999], ['Max', 100, 2000, 27999], ['Ultra', 200, 4000, 49999],
  ]);
  assert.equal(data.options.translation.multiplier, 2);
});

test('sign in with a code sent by email; the account and the trial start the first time', async () => {
  assert.equal((await call('POST', '/v1/auth/code', { email: 'not-valid' })).status, 400);
  assert.equal((await call('POST', '/v1/auth/code', { email: ' Alex.Martin@Example.com ' })).status, 202);
  const msg = sent.at(-1);
  assert.equal(msg.to, 'alex.martin@example.com');
  assert.match(msg.text, /valid for 10 minutes/);

  const wrong = await call('POST', '/v1/auth/verify', { email: 'alex.martin@example.com', code: '000000' === codeIn(msg) ? '111111' : '000000' });
  assert.equal(wrong.status, 400);
  assert.match(wrong.data.error, /Wrong code/);

  const ok = await call('POST', '/v1/auth/verify', { email: 'ALEX.MARTIN@example.com', code: codeIn(msg), device: 'Alex’s iPhone', platform: 'ios', deviceId: 'device-alex-0001' });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.created, true);
  assert.match(ok.data.token, /^iw_/);
  // A code works once.
  assert.equal((await call('POST', '/v1/auth/verify', { email: 'alex.martin@example.com', code: codeIn(msg) })).status, 400);

  const me = await call('GET', '/v1/me', null, ok.data.token);
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, 'alex.martin@example.com');
  assert.deepEqual(me.data.balance.left, { seconds: 3600, answers: 20 });
  assert.equal(new Date(me.data.balance.trial.endsAt).toISOString(), '2026-12-15T09:00:00.000Z');

  // Signing in again: same account, a new token.
  await call('POST', '/v1/auth/code', { email: 'alex.martin@example.com' });
  const again = await call('POST', '/v1/auth/verify', { email: 'alex.martin@example.com', code: codeIn(sent.at(-1)) });
  assert.equal(again.status, 200);
  assert.equal(again.data.created, false);
  assert.equal(again.data.user.id, ok.data.user.id);

  // Signing out: the token stops working.
  assert.equal((await call('POST', '/v1/auth/sign-out', null, ok.data.token)).status, 204);
  assert.equal((await call('GET', '/v1/me', null, ok.data.token)).status, 401);
  assert.equal((await call('GET', '/v1/me', null, again.data.token)).status, 200);
});

test('codes expire, and guessing or asking too often is blocked', async () => {
  const email = 'sam@example.com';
  await call('POST', '/v1/auth/code', { email });
  const code = codeIn(sent.at(-1));
  for (let i = 0; i < 5; i += 1) await call('POST', '/v1/auth/verify', { email, code: code === '123456' ? '654321' : '123456' });
  const locked = await call('POST', '/v1/auth/verify', { email, code });
  assert.equal(locked.status, 400, 'after 5 wrong tries even the right code is refused');
  assert.match(locked.data.error, /expired/);

  await call('POST', '/v1/auth/code', { email });
  const fresh = codeIn(sent.at(-1));
  now = new Date(now.getTime() + 11 * 60_000);
  assert.match((await call('POST', '/v1/auth/verify', { email, code: fresh })).data.error, /expired/);

  for (let i = 0; i < 3; i += 1) assert.equal((await call('POST', '/v1/auth/code', { email })).status, 202);
  const tooMany = await call('POST', '/v1/auth/code', { email });
  assert.equal(tooMany.status, 429, 'at most 5 codes an hour');
});

test('without a valid token the account is not reachable', async () => {
  assert.equal((await call('GET', '/v1/me')).status, 401);
  assert.equal((await call('GET', '/v1/me', null, 'iw_made_up')).status, 401);
  const bad = await fetch(`${base}/v1/auth/code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
  assert.equal(bad.status, 400);
});
