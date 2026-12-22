// Several devices per account, and linked accounts invited by email that share
// the owner's paid plan: one balance for everyone, private accounts for each.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { consume, getBalance, grantPack, upsertSubscription } from '../src/entitlements.js';
import { HOUR } from '../src/catalog.js';

let db;
let server;
let base;
const sent = [];
let now = new Date('2026-12-01T09:00:00Z');
const DAY = 86_400_000;

before(async () => {
  db = await openDatabase();
  const mailer = { send: async (msg) => sent.push(msg) };
  const { app } = createApp({ db, mailer, authSecret: 'test-secret-1234567890', appUrl: 'https://app.example.com', clock: () => now });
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

/** Signs in on a device and returns {token, user}. */
async function signIn(email, device) {
  await call('POST', '/v1/auth/code', { email });
  const code = /\b(\d{6})\b/.exec(sent.findLast((m) => m.to === email).subject)[1];
  return (await call('POST', '/v1/auth/verify', { email, code, device, platform: 'android', deviceId: `android-${email}-${device}` })).data;
}

async function subscribe(userId) {
  await upsertSubscription(db, { userId, provider: 'stripe', externalId: `sub_${userId}`, periodStart: now, periodEnd: new Date(now.getTime() + 30 * DAY) });
}

test('one account on several devices: one balance, each device listed and removable', async () => {
  const mac = await signIn('anna@example.com', 'Anna’s MacBook');
  const phone = await signIn('anna@example.com', 'Anna’s iPhone');
  assert.equal(mac.user.id, phone.user.id);

  // Recording on both devices comes off the same trial.
  await consume(db, mac.user.id, 'seconds', 1800, now);
  await consume(db, phone.user.id, 'seconds', 1800, now);
  const me = await call('GET', '/v1/me', null, phone.token);
  assert.equal(me.data.balance.left.seconds, 0, '1 hour of trial used, from two devices');

  const list = (await call('GET', '/v1/devices', null, mac.token)).data.devices;
  assert.deepEqual(list.map((d) => d.name).sort(), ['Anna’s MacBook', 'Anna’s iPhone']);
  assert.equal(list.find((d) => d.current).name, 'Anna’s MacBook');
  // Signing the phone out from the Mac.
  const phoneId = list.find((d) => d.name === 'Anna’s iPhone').id;
  assert.equal((await call('DELETE', `/v1/devices/${phoneId}`, null, mac.token)).status, 204);
  assert.equal((await call('GET', '/v1/me', null, phone.token)).status, 401);
  assert.equal((await call('GET', '/v1/me', null, mac.token)).status, 200);
  // Another account's device cannot be removed.
  const other = await signIn('bruno@example.com', 'Bruno’s PC');
  const brunoDevice = (await call('GET', '/v1/devices', null, other.token)).data.devices[0].id;
  assert.equal((await call('DELETE', `/v1/devices/${brunoDevice}`, null, mac.token)).status, 404);
});

test('linked accounts: invited by email, they use the owner plan together, each with a private account', async () => {
  const owner = await signIn('owner@example.com', 'Mac');
  // Without a paid plan there is nothing to share.
  const noPlan = await call('POST', '/v1/team/invites', { email: 'jordan@example.com' }, owner.token);
  assert.equal(noPlan.status, 402);

  await subscribe(owner.user.id);
  const invite = await call('POST', '/v1/team/invites', { email: 'Jordan@Example.com' }, owner.token);
  assert.equal(invite.status, 201);
  const mail = sent.at(-1);
  assert.equal(mail.to, 'jordan@example.com');
  assert.match(mail.subject, /owner@example.com invites you/);
  assert.match(mail.text, /private sessions/);
  const code = /code=(inv_[\w-]+)/.exec(mail.text)[1];

  // Only the invited email can accept.
  const intruder = await signIn('intruder@example.com', 'PC');
  const refused = await call('POST', '/v1/team/join', { code }, intruder.token);
  assert.equal(refused.status, 403);
  assert.match(refused.data.error, /jordan@example.com/);

  const jordan = await signIn('jordan@example.com', 'Jordan’s iPhone');
  const joined = await call('POST', '/v1/team/join', { code }, jordan.token);
  assert.equal(joined.status, 200);
  assert.equal(joined.data.owner.email, 'owner@example.com');
  assert.equal((await call('POST', '/v1/team/join', { code }, jordan.token)).status, 400, 'an invite works once');

  // One plan for both: usage adds up.
  await consume(db, owner.user.id, 'seconds', 2 * HOUR, now);
  await consume(db, jordan.user.id, 'seconds', 0.5 * HOUR, now);
  await consume(db, jordan.user.id, 'answers', 30, now);
  const shared = (await call('GET', '/v1/me', null, jordan.token)).data;
  assert.equal(shared.user.role, 'member');
  assert.deepEqual(shared.balance.left, { seconds: 0.5 * HOUR, answers: 30 });
  assert.deepEqual((await call('GET', '/v1/me', null, owner.token)).data.balance.left, { seconds: 0.5 * HOUR, answers: 30 });

  // The translation option is the plan's: chosen by the owner, shared with linked accounts.
  assert.equal((await call('PUT', '/v1/options', { translation: true }, jordan.token)).status, 403);
  assert.deepEqual((await call('PUT', '/v1/options', { translation: true }, owner.token)).data, { translation: true });
  assert.deepEqual((await call('GET', '/v1/me', null, jordan.token)).data.options, { translation: true });
  assert.equal((await call('PUT', '/v1/options', { translation: 'yes' }, owner.token)).status, 400);

  // The owner sees how much each one used (not their sessions); the linked account sees only the owner.
  const team = (await call('GET', '/v1/team', null, owner.token)).data;
  assert.deepEqual(team.people.map((p) => [p.email, p.owner, p.used.seconds, p.used.answers]), [
    ['owner@example.com', true, 2 * HOUR, 0],
    ['jordan@example.com', false, 0.5 * HOUR, 30],
  ]);
  assert.deepEqual((await call('GET', '/v1/team', null, jordan.token)).data, { role: 'member', owner: { email: 'owner@example.com' } });
  // A linked account cannot invite or remove others.
  assert.equal((await call('POST', '/v1/team/invites', { email: 'x@example.com' }, jordan.token)).status, 403);
  assert.equal((await call('DELETE', `/v1/team/members/${owner.user.id}`, null, jordan.token)).status, 404);

  // Removed: Jordan keeps their account, but no longer uses the plan.
  assert.equal((await call('DELETE', `/v1/team/members/${jordan.user.id}`, null, owner.token)).status, 204);
  const alone = (await call('GET', '/v1/me', null, jordan.token)).data;
  assert.equal(alone.user.role, 'owner');
  assert.equal(alone.balance.plan, null);
  assert.equal((await call('GET', '/v1/team', null, owner.token)).data.people.length, 1);
});

test('everyone on the plan at the same moment cannot spend the balance twice', async () => {
  const owner = await signIn('studio@example.com', 'Mac');
  await subscribe(owner.user.id);
  const people = [owner];
  for (const name of ['a', 'b', 'c']) {
    const email = `${name}@studio.example.com`;
    await call('POST', '/v1/team/invites', { email }, owner.token);
    const code = /code=(inv_[\w-]+)/.exec(sent.at(-1).text)[1];
    const member = await signIn(email, 'PC');
    await call('POST', '/v1/team/join', { code }, member.token);
    people.push(member);
  }
  const results = await Promise.all(Array.from({ length: 160 }, (_, i) => consume(db, people[i % 4].user.id, 'answers', 1, now)));
  assert.equal(results.reduce((s, r) => s + r.granted, 0), 60, 'exactly the 60 answers of the plan');
  assert.equal((await getBalance(db, people[2].user.id, now)).left.answers, 0);
});

test('invites expire, can be revoked, and a plan is shared with at most 10 accounts', async () => {
  const owner = await signIn('large@example.com', 'Mac');
  await subscribe(owner.user.id);
  await call('POST', '/v1/team/invites', { email: 'late@example.com' }, owner.token);
  const late = /code=(inv_[\w-]+)/.exec(sent.at(-1).text)[1];
  const revoked = await call('POST', '/v1/team/invites', { email: 'revoked@example.com' }, owner.token);
  const revokedCode = /code=(inv_[\w-]+)/.exec(sent.at(-1).text)[1];
  assert.equal((await call('DELETE', `/v1/team/invites/${revoked.data.id}`, null, owner.token)).status, 204);
  const r = await signIn('revoked@example.com', 'PC');
  assert.equal((await call('POST', '/v1/team/join', { code: revokedCode }, r.token)).status, 400);

  for (let i = 0; i < 9; i += 1) assert.equal((await call('POST', '/v1/team/invites', { email: `p${i}@example.com` }, owner.token)).status, 201);
  const full = await call('POST', '/v1/team/invites', { email: 'undicesimo@example.com' }, owner.token);
  assert.equal(full.status, 409);
  assert.match(full.data.error, /at most 10/);
  assert.equal((await call('GET', '/v1/team', null, owner.token)).data.maxLinked, 10);

  now = new Date(now.getTime() + 8 * DAY);
  const t = await signIn('late@example.com', 'PC');
  assert.match((await call('POST', '/v1/team/join', { code: late }, t.token)).data.error, /expired/);
});

test('someone with their own subscription, or with people linked to them, cannot join another plan', async () => {
  const a = await signIn('alpha@example.com', 'Mac');
  const b = await signIn('beta@example.com', 'Mac');
  await subscribe(a.user.id);
  await subscribe(b.user.id);
  await call('POST', '/v1/team/invites', { email: 'beta@example.com' }, a.token);
  const code = /code=(inv_[\w-]+)/.exec(sent.at(-1).text)[1];
  const res = await call('POST', '/v1/team/join', { code }, b.token);
  assert.equal(res.status, 409);
  assert.match(res.data.error, /your own subscription/);
});

test('more linked accounts with larger packs: 50 from XL, 100 with Max and Ultra, while the pack is valid', async () => {
  const owner = await signIn('company@example.com', 'Mac');
  await subscribe(owner.user.id);
  const limit = async () => (await call('GET', '/v1/team', null, owner.token)).data.maxLinked;
  assert.equal(await limit(), 10);
  await grantPack(db, { userId: owner.user.id, product: 'pack_10h', provider: 'stripe', externalId: 'az-L', now });
  assert.equal(await limit(), 10, 'L keeps 10');
  await grantPack(db, { userId: owner.user.id, product: 'pack_20h', provider: 'stripe', externalId: 'az-XL', now });
  assert.equal(await limit(), 50);
  for (let i = 0; i < 50; i += 1) assert.equal((await call('POST', '/v1/team/invites', { email: `dip${i}@company.example.com` }, owner.token)).status, 201);
  const full = await call('POST', '/v1/team/invites', { email: 'dip50@company.example.com' }, owner.token);
  assert.equal(full.status, 409);
  assert.match(full.data.error, /at most 50.*Max or Ultra 100/);
  await grantPack(db, { userId: owner.user.id, product: 'pack_100h', provider: 'stripe', externalId: 'az-Max', now });
  assert.equal(await limit(), 100);
  assert.equal((await call('POST', '/v1/team/invites', { email: 'dip50@company.example.com' }, owner.token)).status, 201);
});
