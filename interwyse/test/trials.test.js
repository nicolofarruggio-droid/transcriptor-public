// One free trial per device: a new account on a device that already had a
// trial starts by subscribing. Apple devices are also checked with DeviceCheck
// (a stand-in here), which remembers the device even after reinstalling.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { exportPKCS8, generateKeyPair, decodeJwt, decodeProtectedHeader } from 'jose';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { DeviceCheck } from '../src/trials.js';

let db;
let server;
let apple;
let base;
const sent = [];
const bits = new Map(); // device token -> bit0 (the DeviceCheck stand-in)
const appleCalls = [];

before(async () => {
  apple = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      appleCalls.push({ path: req.url, auth: req.headers.authorization, body });
      if (req.url === '/v1/query_two_bits') {
        res.writeHead(200);
        res.end(bits.has(body.device_token) ? JSON.stringify({ bit0: bits.get(body.device_token), bit1: false, last_update_time: '2026-11' }) : 'Failed to find bit state');
      } else {
        bits.set(body.device_token, body.bit0);
        res.writeHead(200);
        res.end();
      }
    });
  });
  await new Promise((r) => apple.listen(0, '127.0.0.1', r));
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  const deviceCheck = new DeviceCheck({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: await exportPKCS8(privateKey), baseUrl: `http://127.0.0.1:${apple.address().port}` });
  db = await openDatabase();
  const { app } = createApp({ db, mailer: { send: async (m) => sent.push(m) }, authSecret: 'test-secret-1234567890', deviceCheck });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  apple?.close();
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

async function signIn(email, device) {
  await call('POST', '/v1/auth/code', { email });
  const code = /\b(\d{6})\b/.exec(sent.findLast((m) => m.to === email).subject)[1];
  return (await call('POST', '/v1/auth/verify', { email, code, ...device })).data;
}
const me = async (token) => (await call('GET', '/v1/me', null, token)).data;

test('a second account on the same phone gets no free trial and is asked to subscribe', async () => {
  const phone = { device: 'Pixel', platform: 'android', deviceId: 'a1b2c3d4e5f60718' };
  const first = await signIn('primo@example.com', phone);
  assert.deepEqual(first.trial, { granted: true, reason: null });
  assert.equal((await me(first.token)).access.status, 'trial');

  const second = await signIn('second@example.com', phone);
  assert.equal(second.created, true);
  assert.deepEqual(second.trial, { granted: false, reason: 'device_used' });
  const access = (await me(second.token)).access;
  assert.deepEqual([access.status, access.paywall.reason, access.paywall.offer], ['payment_required', 'trial_device_used', 'subscription']);
  assert.match(access.paywall.message, /The free trial has already been used on this device\. Subscribe to continue/);

  // The first account still works on that phone, and on others; another phone gets its own trial.
  const again = await signIn('primo@example.com', phone);
  assert.equal(again.created, false);
  assert.equal((await me(again.token)).access.status, 'trial');
  const other = await signIn('third@example.com', { device: 'Galaxy', platform: 'android', deviceId: 'ffeeddccbbaa9988' });
  assert.equal(other.trial.granted, true);
  // The same identifier on another platform is another device.
  assert.equal((await signIn('quarto@example.com', { platform: 'windows', deviceId: 'a1b2c3d4e5f60718' })).trial.granted, true);
});

test('a Windows computer: one trial too, whatever email is used', async () => {
  const laptop = { platform: 'windows', deviceId: 'MACHINE-GUID-0001' };
  assert.equal((await signIn('code@example.com', laptop)).trial.granted, true);
  // A different email on the same laptop by code: no second trial.
  assert.equal((await signIn('other@example.com', laptop)).trial.granted, false);
});

test('without a device identifier no trial is given', async () => {
  const res = await signIn('anonymous@example.com', { device: 'Browser' });
  assert.deepEqual(res.trial, { granted: false, reason: 'device_unknown' });
  assert.equal((await me(res.token)).access.paywall.reason, 'trial_device_unknown');
  assert.equal((await signIn('short@example.com', { platform: 'web', deviceId: 'abc' })).trial.reason, 'device_unknown');
  assert.equal((await signIn('odd@example.com', { platform: 'playstation', deviceId: 'abcdefghijk' })).trial.reason, 'device_unknown');
});

test('iPhone: DeviceCheck remembers the trial at Apple, even after the app is reinstalled', async () => {
  const iphone = { device: 'iPhone', platform: 'ios', deviceId: 'keychain-uuid-1111', deviceCheckToken: 'dc-token-iphone-1' };
  const first = await signIn('ios1@example.com', iphone);
  assert.equal(first.trial.granted, true);
  assert.equal(bits.get('dc-token-iphone-1'), true, 'Apple now knows the trial was used on this iPhone');
  // The request to Apple is signed with the developer key (ES256, team as issuer).
  const auth = appleCalls.at(-1).auth.replace('Bearer ', '');
  assert.deepEqual([decodeProtectedHeader(auth).alg, decodeProtectedHeader(auth).kid, decodeJwt(auth).iss], ['ES256', 'KEY1234567', 'TEAM123456']);

  // Reinstalled and the Keychain identifier lost: Apple still says the trial was used.
  const reinstalled = await signIn('ios2@example.com', { ...iphone, deviceId: 'keychain-uuid-2222', deviceCheckToken: 'dc-token-iphone-1' });
  assert.deepEqual(reinstalled.trial, { granted: false, reason: 'device_used' });
});

test('the device identifiers are never stored, only a keyed hash', async () => {
  const rows = await db.query('SELECT device_hash, platform FROM trial_devices');
  assert.ok(rows.length >= 5);
  for (const row of rows) {
    assert.match(row.device_hash, /^[0-9a-f]{64}$/);
    assert.ok(!row.device_hash.includes('a1b2c3'));
  }
});
