// Trial, monthly plan and packs: what each user can still use, and in which order it is spent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { billedSeconds, consume, createUser, getBalance, getOptions, grantPack, setOptions, upsertSubscription } from '../src/entitlements.js';
import { HOUR, PACKS, PLANS } from '../src/catalog.js';

let db;
before(async () => {
  db = await openDatabase();
});
after(async () => {
  await db?.close();
});

const DAY = 86_400_000;
const t0 = new Date('2026-12-01T09:00:00Z');
const at = (days) => new Date(t0.getTime() + days * DAY);
let n = 0;
const newUser = () => createUser(db, `user${(n += 1)}@example.com`, t0);

test('free trial: 14 days, 1 hour and 20 answers, whichever ends first', async () => {
  const user = await newUser();
  let b = await getBalance(db, user.id, at(0));
  assert.deepEqual(b.left, { seconds: HOUR, answers: 20 });
  assert.equal(b.plan, null);

  assert.deepEqual(await consume(db, user.id, 'seconds', 45 * 60, at(1)), { granted: 2700, left: 900 });
  // More than what is left: only the rest is granted.
  assert.deepEqual(await consume(db, user.id, 'seconds', 3600, at(2)), { granted: 900, left: 0 });
  assert.deepEqual(await consume(db, user.id, 'seconds', 10, at(2)), { granted: 0, left: 0 });

  for (let i = 0; i < 19; i += 1) await consume(db, user.id, 'answers', 1, at(3));
  b = await getBalance(db, user.id, at(3));
  assert.equal(b.left.answers, 1);
  // After 14 days nothing is left, even if unused.
  b = await getBalance(db, user.id, at(14.01));
  assert.equal(b.trial, null);
  assert.deepEqual(b.left, { seconds: 0, answers: 0 });
});

test('monthly plan: 3 hours and 60 answers per period, renewed each month, not carried over', async () => {
  const user = await newUser();
  await consume(db, user.id, 'answers', 5, at(1)); // during the trial
  const period = { userId: user.id, provider: 'stripe', externalId: `sub_${user.id}`, periodStart: at(2), periodEnd: at(32) };
  await upsertSubscription(db, period);
  let b = await getBalance(db, user.id, at(3));
  assert.equal(b.trial, null, 'the trial ends when a plan starts');
  assert.deepEqual(b.left, { seconds: 3 * HOUR, answers: 60 });

  await consume(db, user.id, 'seconds', 2 * HOUR, at(10));
  await consume(db, user.id, 'answers', 60, at(10));
  b = await getBalance(db, user.id, at(11));
  assert.deepEqual(b.left, { seconds: HOUR, answers: 0 });

  // Renewal: a new period, a full allowance again (what was left is not added).
  await upsertSubscription(db, { ...period, periodStart: at(32), periodEnd: at(62) });
  b = await getBalance(db, user.id, at(33));
  assert.deepEqual(b.left, { seconds: 3 * HOUR, answers: 60 });

  // Canceled: still usable until the end of the paid period, then nothing.
  await upsertSubscription(db, { ...period, status: 'canceled', periodStart: at(32), periodEnd: at(62) });
  assert.equal((await getBalance(db, user.id, at(40))).left.answers, 60);
  assert.deepEqual((await getBalance(db, user.id, at(63))).left, { seconds: 0, answers: 0 });
});

test('packs: hours and answers together, used after the plan, the one expiring first first, valid 12 months, never granted twice', async () => {
  const user = await newUser();
  await upsertSubscription(db, { userId: user.id, provider: 'apple', externalId: `t_${user.id}`, periodStart: at(0), periodEnd: at(30) });
  const first = await grantPack(db, { userId: user.id, product: 'pack_3h', provider: 'apple', externalId: `p1_${user.id}`, now: at(1) });
  assert.deepEqual([first.seconds.remaining, first.answers.remaining], [3 * HOUR, 60]);
  // The same purchase notified twice adds nothing.
  assert.equal(await grantPack(db, { userId: user.id, product: 'pack_3h', provider: 'apple', externalId: `p1_${user.id}`, now: at(1) }), null);
  await grantPack(db, { userId: user.id, product: 'pack_10h', provider: 'stripe', externalId: `p2_${user.id}`, now: at(5) });

  let b = await getBalance(db, user.id, at(6));
  assert.deepEqual(b.left, { seconds: (3 + 3 + 10) * HOUR, answers: 60 + 60 + 200 });

  // 100 answers: 60 from the plan, then 40 from the pack expiring first.
  assert.deepEqual(await consume(db, user.id, 'answers', 100, at(7)), { granted: 100, left: 220 });
  b = await getBalance(db, user.id, at(7));
  assert.deepEqual(b.packs.filter((p) => p.kind === 'answers').map((p) => [p.product, p.remaining]), [['pack_3h', 20], ['pack_10h', 200]]);

  // Packs last 12 months from purchase.
  b = await getBalance(db, user.id, new Date('2027-12-02T10:00:00Z'));
  assert.deepEqual([...new Set(b.packs.map((p) => p.product))], ['pack_10h']);
  b = await getBalance(db, user.id, new Date('2027-12-06T10:00:00Z'));
  assert.deepEqual(b.packs, []);
});

test('two uses at the same moment cannot spend the same balance twice', async () => {
  const user = await newUser();
  const results = await Promise.all(Array.from({ length: 30 }, () => consume(db, user.id, 'answers', 1, at(1))));
  assert.equal(results.reduce((s, r) => s + r.granted, 0), 20);
  assert.equal((await getBalance(db, user.id, at(1))).left.answers, 0);
});

test('unknown products and kinds are refused', async () => {
  const user = await newUser();
  await assert.rejects(grantPack(db, { userId: user.id, product: 'pack_1000h', provider: 'stripe', externalId: 'x' }), /unknown/);
  await assert.rejects(consume(db, user.id, 'minutes', 1), /unknown/);
  await assert.rejects(upsertSubscription(db, { userId: user.id, plan: 'gold', provider: 'stripe', externalId: 'y', periodStart: at(0), periodEnd: at(30) }), /unknown/);
});

test('simultaneous translation: an option of the plan, and translated time counts double', async () => {
  const owner = await newUser();
  assert.deepEqual(await getOptions(db, owner.id), { translation: false });
  assert.deepEqual((await setOptions(db, owner.id, { translation: true })).options, { translation: true });
  assert.equal(billedSeconds(600), 600);
  assert.equal(billedSeconds(600, { translating: true }), 1200);
  // 30 minutes translated take 1 hour of the trial.
  await consume(db, owner.id, 'seconds', billedSeconds(30 * 60, { translating: true }), at(1));
  assert.equal((await getBalance(db, owner.id, at(1))).left.seconds, 0);
});

test('worst-case margin of every product: at least 70% (the 200 h pack 66.7% in stores, 69.9% on the site)', () => {
  // Worst case: everything used, two audio streams with context (0.44 EUR/h),
  // every answer with a web search (0.007 EUR), 0.30 EUR/month of server for the plan.
  const net = (cents, fee) => (cents / 100 / 1.22) * (1 - fee);
  const cost = (p, server = 0) => (p.seconds / HOUR) * 0.44 + p.answers * 0.007 + server;
  const margin = (p, fee, server) => 1 - cost(p, server) / net(p.priceCents, fee);
  assert.ok(margin(PLANS.base, 0.15, 0.3) >= 0.70, `plan ${margin(PLANS.base, 0.15, 0.3)}`);
  for (const pack of Object.values(PACKS)) {
    const m = margin(pack, 0.15, 0);
    if (pack.id === 'pack_200h') {
      assert.equal(m.toFixed(3), '0.667');
      assert.equal(margin(pack, 0.06, 0).toFixed(3), '0.699');
    } else assert.ok(m >= 0.70, `${pack.id} ${m}`);
  }
});

test('when the app asks for payment: trial over (14 days or its hour used), then the plan and packs', async () => {
  const user = await newUser();
  // A new account: the free trial, nothing to pay.
  let b = await getBalance(db, user.id, at(0));
  assert.equal(b.access.status, 'trial');
  assert.equal(b.access.paywall, null);

  // Trial answers used: recording goes on, «Find the answer» asks to subscribe.
  await consume(db, user.id, 'answers', 20, at(1));
  b = await getBalance(db, user.id, at(1));
  assert.equal(b.access.canRecord, true);
  assert.deepEqual([b.access.answersPaywall.reason, b.access.answersPaywall.offer], ['trial_answers_used', 'subscription']);
  assert.match(b.access.answersPaywall.message, /Subscribe to continue: €9\.99 per month, 3 hours and 60 Find the answer/);

  // Trial hour used: the app asks to subscribe before recording.
  await consume(db, user.id, 'seconds', 3600, at(2));
  b = await getBalance(db, user.id, at(2));
  assert.equal(b.access.canRecord, false);
  assert.equal(b.access.paywall.reason, 'trial_hours_used');

  // Or the 14 days are over, even with time left.
  const other = await newUser();
  b = await getBalance(db, other.id, at(14.5));
  assert.deepEqual([b.access.status, b.access.paywall.reason], ['payment_required', 'trial_expired']);
  assert.match(b.access.paywall.message, /The 14-day free trial is over/);

  // Subscribed: the plan's hours used up -> a pack is offered, not the subscription.
  await upsertSubscription(db, { userId: user.id, provider: 'apple', externalId: `pw_${user.id}`, periodStart: at(3), periodEnd: at(33) });
  await consume(db, user.id, 'seconds', 3 * HOUR, at(4));
  b = await getBalance(db, user.id, at(4));
  assert.deepEqual([b.access.status, b.access.paywall.reason, b.access.paywall.offer], ['subscribed', 'plan_hours_used', 'packs']);
  assert.match(b.access.paywall.message, /wait for the renewal on/);
  await grantPack(db, { userId: user.id, product: 'pack_3h', provider: 'apple', externalId: `pwp_${user.id}`, now: at(5) });
  b = await getBalance(db, user.id, at(5));
  assert.equal(b.access.paywall, null);
  assert.equal(b.left.seconds, 3 * HOUR);

  // Subscription over: the pack waits (still valid) and the app asks to subscribe again.
  b = await getBalance(db, user.id, at(40));
  assert.deepEqual([b.access.status, b.access.paywall.reason], ['payment_required', 'subscription_ended']);
  assert.equal(b.left.seconds, 0);
  assert.deepEqual(b.packs.filter((p) => p.kind === 'seconds').map((p) => [p.remaining, p.usable]), [[3 * HOUR, false]]);
  assert.deepEqual(await consume(db, user.id, 'seconds', 60, at(40)), { granted: 0, left: 0 });
  // Subscribed again: the pack is usable again.
  await upsertSubscription(db, { userId: user.id, provider: 'apple', externalId: `pw_${user.id}`, periodStart: at(41), periodEnd: at(71) });
  assert.equal((await getBalance(db, user.id, at(42))).left.seconds, 6 * HOUR);
});
