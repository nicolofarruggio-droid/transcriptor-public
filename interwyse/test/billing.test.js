// Card payments with Stripe (a local stand-in for its API): the Checkout page
// for the plan and the packs, the customer's page, and the signed webhooks
// that credit the plan, its renewals and the packs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Stripe from 'stripe';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { StripeBilling } from '../src/billing/stripe.js';

const WEBHOOK_SECRET = 'whsec_test_interwyse';
let db;
let server;
let base;
let stripeMock;
let now = new Date('2026-12-01T10:00:00Z');
const stripe = new Stripe('sk_test_x');
const calls = [];
const subscriptions = new Map();
const mails = [];

/** Stripe's API, as much of it as Interwyse uses. Bodies are form-encoded. */
function startStripeMock() {
  let n = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(body));
      calls.push({ method: req.method, path: req.url, form });
      const send = (obj) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
      n += 1;
      if (req.url === '/v1/customers') return send({ id: `cus_${n}`, object: 'customer', email: form.email });
      if (req.url === '/v1/checkout/sessions') return send({ id: `cs_${n}`, object: 'checkout.session', url: `https://checkout.stripe.test/cs_${n}` });
      if (req.url === '/v1/billing_portal/sessions') return send({ id: `bps_${n}`, url: 'https://billing.stripe.test/p/1' });
      const sub = /^\/v1\/subscriptions\/([\w]+)/.exec(req.url);
      if (sub && req.method === 'GET') return send(subscriptions.get(sub[1]));
      if (sub && req.method === 'DELETE') return send({ ...subscriptions.get(sub[1]), status: 'canceled' });
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'not found', type: 'invalid_request_error' } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

before(async () => {
  stripeMock = await startStripeMock();
  db = await openDatabase();
  const billing = new StripeBilling({
    secretKey: 'sk_test_x',
    webhookSecret: WEBHOOK_SECRET,
    appUrl: 'https://app.example.com',
    db,
    clock: () => now,
    stripeOptions: { host: '127.0.0.1', port: stripeMock.address().port, protocol: 'http', maxNetworkRetries: 0 },
  });
  const { app } = createApp({ db, mailer: { send: async (m) => mails.push(m) }, authSecret: 'test-secret-1234567890', billing, devShowCodes: true, clock: () => now });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  stripeMock?.close();
  await db?.close();
});

async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function signIn(email) {
  const { data } = await call('POST', '/v1/auth/code', { email });
  return (await call('POST', '/v1/auth/verify', { email, code: data.devCode, platform: 'web', deviceId: `browser-${email}` })).data;
}

/** Sends an event to the webhook as Stripe would, signed (or not). */
async function webhook(type, object, { secret = WEBHOOK_SECRET } = {}) {
  const payload = JSON.stringify({ id: `evt_${Math.random()}`, object: 'event', type, data: { object } });
  const res = await fetch(`${base}/v1/stripe/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret }) },
    body: payload,
  });
  return res.status;
}

const unix = (d) => Math.floor(new Date(d).getTime() / 1000);
function subscription(id, userId, { status = 'active', start, end, cancelAtPeriodEnd = false } = {}) {
  const sub = {
    id, object: 'subscription', status, cancel_at_period_end: cancelAtPeriodEnd, metadata: { user_id: userId, product: 'base' },
    items: { object: 'list', data: [{ id: `si_${id}`, current_period_start: unix(start), current_period_end: unix(end) }] },
  };
  subscriptions.set(id, sub);
  return sub;
}

test('the plan: Checkout at €9.99 a month, then the webhook activates it; renewals give a new month', async () => {
  const user = await signIn('anna@example.com');
  const me = (await call('GET', '/v1/me', null, user.token)).data;
  assert.deepEqual(me.payments, { card: true, canBuy: true });
  assert.equal(me.access.status, 'trial');

  const { status, data } = await call('POST', '/v1/billing/checkout', { product: 'base' }, user.token);
  assert.equal(status, 200);
  assert.match(data.url, /^https:\/\/checkout\.stripe\.test\//);
  const customer = calls.find((c) => c.path === '/v1/customers');
  assert.equal(customer.form.email, 'anna@example.com');
  const session = calls.findLast((c) => c.path === '/v1/checkout/sessions').form;
  assert.equal(session.mode, 'subscription');
  assert.equal(session['line_items[0][price_data][unit_amount]'], '999');
  assert.equal(session['line_items[0][price_data][currency]'], 'eur');
  assert.equal(session['line_items[0][price_data][recurring][interval]'], 'month');
  assert.equal(session['line_items[0][price_data][tax_behavior]'], 'inclusive');
  assert.equal(session['subscription_data[metadata][user_id]'], user.user.id);
  assert.equal(session.success_url, 'https://app.example.com/?payment=ok');

  // Paid: Stripe calls the webhook.
  subscription('sub_1', user.user.id, { start: '2026-12-01T10:00:00Z', end: '2027-01-01T10:00:00Z' });
  assert.equal(await webhook('checkout.session.completed', { id: 'cs_x', object: 'checkout.session', mode: 'subscription', subscription: 'sub_1', metadata: { user_id: user.user.id, product: 'base' } }), 200);
  let balance = (await call('GET', '/v1/me', null, user.token)).data.balance;
  assert.equal(balance.plan.id, 'base');
  assert.equal(balance.plan.provider, 'stripe');
  assert.equal(balance.plan.seconds.left, 3 * 3600);
  assert.equal(balance.plan.answers.left, 60);
  assert.equal(balance.access.status, 'subscribed');
  // A second subscription is refused.
  assert.equal((await call('POST', '/v1/billing/checkout', { product: 'base' }, user.token)).status, 409);

  // One month later: the renewal is paid, the allowance starts again.
  now = new Date('2027-01-01T10:05:00Z');
  subscription('sub_1', user.user.id, { start: '2027-01-01T10:00:00Z', end: '2027-02-01T10:00:00Z' });
  assert.equal(await webhook('invoice.paid', { id: 'in_2', object: 'invoice', parent: { subscription_details: { subscription: 'sub_1' } } }), 200);
  balance = (await call('GET', '/v1/me', null, user.token)).data.balance;
  assert.equal(new Date(balance.plan.periodEnd).toISOString(), '2027-02-01T10:00:00.000Z');

  // Cancelled from the customer's page: usable until the end of the month, then over.
  const portal = await call('POST', '/v1/billing/portal', {}, user.token);
  assert.equal(portal.data.url, 'https://billing.stripe.test/p/1');
  assert.equal(await webhook('customer.subscription.updated', subscription('sub_1', user.user.id, { start: '2027-01-01T10:00:00Z', end: '2027-02-01T10:00:00Z', cancelAtPeriodEnd: true })), 200);
  balance = (await call('GET', '/v1/me', null, user.token)).data.balance;
  assert.equal(balance.plan.status, 'canceled');
  assert.equal(balance.access.status, 'subscribed');
  now = new Date('2027-02-01T11:00:00Z');
  assert.equal(await webhook('customer.subscription.deleted', subscription('sub_1', user.user.id, { status: 'canceled', start: '2027-01-01T10:00:00Z', end: '2027-02-01T10:00:00Z' })), 200);
  const after = (await call('GET', '/v1/me', null, user.token)).data;
  assert.equal(after.access.status, 'payment_required');
  assert.equal(after.access.paywall.reason, 'subscription_ended');
  now = new Date('2026-12-01T10:00:00Z');
});

test('packs: only with a plan; paid once, credited once (Stripe may repeat the webhook)', async () => {
  const user = await signIn('bruno@example.com');
  const refused = await call('POST', '/v1/billing/checkout', { product: 'pack_20h' }, user.token);
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /subscribe first/);

  subscription('sub_b', user.user.id, { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z' });
  await webhook('customer.subscription.created', subscriptions.get('sub_b'));
  const { status } = await call('POST', '/v1/billing/checkout', { product: 'pack_20h' }, user.token);
  assert.equal(status, 200);
  const session = calls.findLast((c) => c.path === '/v1/checkout/sessions').form;
  assert.equal(session.mode, 'payment');
  assert.equal(session['line_items[0][price_data][unit_amount]'], '5799');
  assert.equal(session['payment_intent_data[metadata][product]'], 'pack_20h');
  assert.equal(calls.filter((c) => c.path === '/v1/customers' && c.form.email === 'bruno@example.com').length, 1, 'one Stripe customer per account');

  const paid = { id: 'cs_pack', object: 'checkout.session', mode: 'payment', payment_status: 'paid', metadata: { user_id: user.user.id, product: 'pack_20h' } };
  assert.equal(await webhook('checkout.session.completed', paid), 200);
  assert.equal(await webhook('checkout.session.completed', paid), 200);
  const { balance } = (await call('GET', '/v1/me', null, user.token)).data;
  assert.equal(balance.packs.filter((p) => p.kind === 'seconds').length, 1);
  assert.equal(balance.left.seconds, 3 * 3600 + 20 * 3600);
  assert.equal(balance.left.answers, 60 + 400);
  // A payment still pending (bank transfer) credits nothing yet.
  await webhook('checkout.session.completed', { ...paid, id: 'cs_wait', payment_status: 'unpaid' });
  assert.equal((await call('GET', '/v1/me', null, user.token)).data.balance.packs.length, 2);
});

test('a webhook not signed by Stripe is refused; unknown products are refused', async () => {
  const user = await signIn('carla@example.com');
  assert.equal(await webhook('checkout.session.completed', { id: 'cs_fake', mode: 'payment', payment_status: 'paid', metadata: { user_id: user.user.id, product: 'pack_200h' } }, { secret: 'whsec_wrong' }), 400);
  assert.equal((await call('GET', '/v1/me', null, user.token)).data.balance.packs.length, 0);
  assert.equal((await call('POST', '/v1/billing/checkout', { product: 'gratis' }, user.token)).status, 400);
  assert.equal((await call('POST', '/v1/billing/portal', {}, user.token)).status, 404, 'nothing bought yet');
  assert.equal((await call('POST', '/v1/billing/checkout', { product: 'base' })).status, 401);
});

test('a linked account can buy too: a pack goes to the balance shared with the paying account', async () => {
  const owner = await signIn('owner@example.com');
  subscription('sub_t', owner.user.id, { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z' });
  await webhook('customer.subscription.created', subscriptions.get('sub_t'));
  const invite = await call('POST', '/v1/team/invites', { email: 'colleague@example.com' }, owner.token);
  assert.equal(invite.status, 201);
  const code = /code=(inv_[\w-]+)/.exec(mails.findLast((m) => m.to === 'colleague@example.com').text)[1];
  const member = await signIn('colleague@example.com');
  assert.equal((await call('POST', '/v1/team/join', { code }, member.token)).status, 200);
  assert.equal((await call('GET', '/v1/me', null, member.token)).data.payments.canBuy, true);
  // The shared plan is already active: no second subscription.
  assert.equal((await call('POST', '/v1/billing/checkout', { product: 'base' }, member.token)).status, 409);

  assert.equal((await call('POST', '/v1/billing/checkout', { product: 'pack_5h' }, member.token)).status, 200);
  assert.ok(calls.some((c) => c.path === '/v1/customers' && c.form.email === 'colleague@example.com'), 'the member pays with their own card');
  await webhook('checkout.session.completed', { id: 'cs_member', object: 'checkout.session', mode: 'payment', payment_status: 'paid', metadata: { user_id: member.user.id, product: 'pack_5h' } });
  const ownerBalance = (await call('GET', '/v1/me', null, owner.token)).data.balance;
  assert.equal(ownerBalance.left.seconds, 3 * 3600 + 5 * 3600, 'shared by everyone on the plan');
  assert.equal((await call('GET', '/v1/me', null, member.token)).data.balance.left.answers, 60 + 100);
  // Their own receipts on their own Stripe page.
  assert.equal((await call('POST', '/v1/billing/portal', {}, member.token)).status, 200);
});
