// Sign in with Google and Apple, against stand-ins that publish their keys and
// sign ID tokens like the real providers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

let db;
let server;
let keysServer;
let base;
const sent = [];
const now = new Date('2026-12-01T09:00:00Z');
const providers = {};

before(async () => {
  // A key pair per provider; the public keys are served like the providers' JWKS.
  for (const id of ['google', 'apple', 'impostor']) {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    providers[id] = { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: `${id}-key`, alg: 'RS256', use: 'sig' } };
  }
  keysServer = http.createServer((req, res) => {
    const id = req.url.slice(1);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: providers[id] ? [providers[id].jwk] : [] }));
  });
  await new Promise((r) => keysServer.listen(0, '127.0.0.1', r));
  const keysBase = `http://127.0.0.1:${keysServer.address().port}`;

  db = await openDatabase();
  const { app } = createApp({
    db,
    mailer: { send: async (m) => sent.push(m) },
    authSecret: 'test-secret-1234567890',
    clock: () => now,
    social: {
      audiences: { google: ['web-client.apps.googleusercontent.com', 'ios-client.apps.googleusercontent.com'], apple: ['com.interwyse.app'] },
      jwksUrls: { google: `${keysBase}/google`, apple: `${keysBase}/apple` },
    },
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  keysServer?.close();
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

/** An ID token as Google or Apple would sign it. */
function idToken(provider, claims, { signer = provider, issuer, audience, expires = now.getTime() / 1000 + 600 } = {}) {
  const iss = issuer || (provider === 'google' ? 'https://accounts.google.com' : 'https://appleid.apple.com');
  const aud = audience || (provider === 'google' ? 'ios-client.apps.googleusercontent.com' : 'com.interwyse.app');
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: providers[signer].jwk.kid })
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt(Math.floor(now.getTime() / 1000) - 10)
    .setExpirationTime(Math.floor(expires))
    .sign(providers[signer].privateKey);
}

test('Google: a new account with the free trial; the same Google account always opens it', async () => {
  const token = await idToken('google', { sub: 'g-111', email: 'Dana.Reyes@example.com', email_verified: true, nonce: 'n-1' });
  const first = await call('POST', '/v1/auth/google', { idToken: token, nonce: 'n-1', device: 'Dana’s Pixel', platform: 'android', deviceId: 'android-dana-pixel' });
  assert.equal(first.status, 201);
  assert.equal(first.data.created, true);
  assert.equal(first.data.user.email, 'dana.reyes@example.com');
  const me = await call('GET', '/v1/me', null, first.data.token);
  assert.deepEqual(me.data.balance.left, { seconds: 3600, answers: 20 });
  assert.equal((await call('GET', '/v1/devices', null, first.data.token)).data.devices[0].name, 'Dana’s Pixel');

  const again = await call('POST', '/v1/auth/google', { idToken: await idToken('google', { sub: 'g-111', email: 'dana.reyes@example.com', email_verified: true }) });
  assert.equal(again.status, 200);
  assert.equal(again.data.user.id, first.data.user.id);
});

test('the same email by code, Google or Apple leads to the same account', async () => {
  await call('POST', '/v1/auth/code', { email: 'marco@example.com' });
  const code = /\b(\d{6})\b/.exec(sent.at(-1).subject)[1];
  const byCode = (await call('POST', '/v1/auth/verify', { email: 'marco@example.com', code })).data;

  const google = await call('POST', '/v1/auth/google', { idToken: await idToken('google', { sub: 'g-222', email: 'marco@example.com', email_verified: true }) });
  assert.equal(google.status, 200);
  assert.equal(google.data.created, false);
  assert.equal(google.data.user.id, byCode.user.id);

  // Apple: email_verified is a string there, and the nonce is stored hashed.
  const rawNonce = 'apple-nonce-42';
  const apple = await call('POST', '/v1/auth/apple', {
    idToken: await idToken('apple', { sub: '001234.abcd', email: 'marco@example.com', email_verified: 'true', nonce: createHash('sha256').update(rawNonce).digest('hex') }),
    nonce: rawNonce,
    device: 'Sam’s iPhone',
  });
  assert.equal(apple.status, 200);
  assert.equal(apple.data.user.id, byCode.user.id);
  // Later Apple sign-ins may carry no email at all: the Apple account is already linked.
  const later = await call('POST', '/v1/auth/apple', { idToken: await idToken('apple', { sub: '001234.abcd' }) });
  assert.equal(later.data.user.id, byCode.user.id);
});

test('Apple with «Hide my email»: an account with the private relay address', async () => {
  const res = await call('POST', '/v1/auth/apple', {
    idToken: await idToken('apple', { sub: '009999.zzzz', email: 'x7k2p9@privaterelay.appleid.com', email_verified: 'true', is_private_email: 'true' }),
  });
  assert.equal(res.status, 201);
  assert.equal(res.data.user.email, 'x7k2p9@privaterelay.appleid.com');
});

test('tokens that are forged, for another app, expired, replayed or without a verified email are refused', async () => {
  const claims = { sub: 'g-333', email: 'eve@example.com', email_verified: true };
  const cases = [
    ['signed by someone else', await idToken('google', claims, { signer: 'impostor' }), 401],
    ['for another app', await idToken('google', claims, { audience: 'other-app.apps.googleusercontent.com' }), 401],
    ['wrong issuer', await idToken('google', claims, { issuer: 'https://evil.example.com' }), 401],
    ['expired', await idToken('google', claims, { expires: now.getTime() / 1000 - 3600 }), 401],
    ['not a token', 'abc', 400],
  ];
  for (const [what, token, status] of cases) {
    const res = await call('POST', '/v1/auth/google', { idToken: token });
    assert.equal(res.status, status, what);
    assert.match(res.data.error, /Google/, what);
  }
  // A token issued for another sign-in attempt (different nonce).
  const replay = await call('POST', '/v1/auth/google', { idToken: await idToken('google', { ...claims, nonce: 'old' }), nonce: 'new' });
  assert.equal(replay.status, 401);
  // An Apple token sent as Google, and vice versa.
  assert.equal((await call('POST', '/v1/auth/google', { idToken: await idToken('apple', claims) })).status, 401);
  // No verified email: no account is created.
  const unverified = await call('POST', '/v1/auth/google', { idToken: await idToken('google', { sub: 'g-444', email: 'x@example.com', email_verified: false }) });
  assert.equal(unverified.status, 400);
  assert.match(unverified.data.error, /verified email/);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM users WHERE email IN ('eve@example.com', 'x@example.com')"))[0].n, 0);
});

test('without the client IDs configured, the sign-in method is reported as not available yet', async () => {
  const other = createApp({ db, mailer: { send: async () => {} }, authSecret: 'test-secret-1234567890' }).app;
  const srv = other.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const res = await fetch(`http://127.0.0.1:${srv.address().port}/v1/auth/apple`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken: 'a.b.c' }),
  });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /is not available yet/);
  srv.close();
});
