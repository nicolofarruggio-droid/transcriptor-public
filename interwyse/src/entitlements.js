// What each user may still use: recording time (seconds) and «Find the answer»
// requests (answers). Three sources, used in this order:
//   1. the free trial, while it lasts and the user has no plan;
//   2. the monthly plan's allowance for the current billing period;
//   3. extra packs, the one expiring first first.
// The app is free to download. The trial starts when the account is created
// (no card); when it is over (14 days, or its hour used up) the app asks to
// subscribe. Packs add to a plan: they are used only while a subscription is
// active (they stay valid for their 12 months meanwhile).
//
// Every use is written to the usage ledger with the source it was taken from,
// so the balance is always the allowance minus the recorded usage.
//
// The balance belongs to the paying account. Accounts linked to it (invited by
// email) and every device of every account use that same balance: usage rows
// carry the paying account (user_id) and who used it (used_by).
import { randomUUID } from 'node:crypto';
import { PACKS, PACK_MONTHS, PLANS, TRANSLATION, TRIAL } from './catalog.js';

const KINDS = ['seconds', 'answers'];

function addMonths(date, months) {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/** The paying account whose balance a user spends: their own, or the one they are linked to. */
export async function billingAccount(q, userId) {
  const [user] = await q.query('SELECT id, owner_id FROM users WHERE id = $1', [userId]);
  if (!user) throw new Error('unknown user');
  return user.owner_id || user.id;
}

async function usedFrom(q, userId, source, ref) {
  const rows = await q.query(
    'SELECT kind, COALESCE(SUM(amount), 0)::int AS used FROM usage WHERE user_id = $1 AND source = $2 AND ref = $3 GROUP BY kind',
    [userId, source, ref],
  );
  const used = { seconds: 0, answers: 0 };
  for (const row of rows) used[row.kind] = row.used;
  return used;
}

/** The plan active at `now`, if any. */
async function activeSubscription(q, userId, now) {
  const rows = await q.query(
    `SELECT * FROM subscriptions
      WHERE user_id = $1 AND status IN ('active', 'canceled') AND period_start <= $2 AND period_end > $2
      ORDER BY period_end DESC LIMIT 1`,
    [userId, now],
  );
  return rows[0] || null;
}

/**
 * Everything the user can still use, by source.
 * @returns {Promise<{trial:object|null, plan:object|null, packs:object[], left:{seconds:number, answers:number}}>}
 */
export async function getBalance(q, userId, now = new Date()) {
  const accountId = await billingAccount(q, userId);
  return balanceOf(q, accountId, now);
}

async function balanceOf(q, userId, now) {
  const [user] = await q.query('SELECT * FROM users WHERE id = $1', [userId]);
  if (!user) throw new Error('unknown user');
  const sub = await activeSubscription(q, userId, now);

  let trial = null;
  if (!sub && user.trial_ends_at > now) {
    const used = await usedFrom(q, userId, 'trial', 'trial');
    trial = {
      endsAt: user.trial_ends_at,
      seconds: { total: TRIAL.seconds, left: Math.max(0, TRIAL.seconds - used.seconds) },
      answers: { total: TRIAL.answers, left: Math.max(0, TRIAL.answers - used.answers) },
    };
  }

  let plan = null;
  if (sub) {
    const def = PLANS[sub.plan];
    const ref = `${sub.id}:${sub.period_start.toISOString()}`;
    const used = await usedFrom(q, userId, 'plan', ref);
    plan = {
      id: sub.plan,
      status: sub.status, // 'canceled': still usable until the end of the paid period
      provider: sub.provider,
      periodStart: sub.period_start,
      periodEnd: sub.period_end,
      ref,
      seconds: { total: def.seconds, left: Math.max(0, def.seconds - used.seconds) },
      answers: { total: def.answers, left: Math.max(0, def.answers - used.answers) },
    };
  }

  const packs = await q.query(
    'SELECT id, product, kind, amount, remaining, expires_at FROM packs WHERE user_id = $1 AND remaining > 0 AND expires_at > $2 ORDER BY expires_at, purchased_at',
    [userId, now],
  );
  // Packs add to a plan: without an active subscription they wait.
  const packsUsable = Boolean(plan);

  const left = { seconds: 0, answers: 0 };
  for (const kind of KINDS) {
    const fromPacks = packsUsable ? packs.filter((p) => p.kind === kind).reduce((n, p) => n + p.remaining, 0) : 0;
    left[kind] = (trial?.[kind].left || 0) + (plan?.[kind].left || 0) + fromPacks;
  }
  const [{ subscribed }] = await q.query('SELECT COUNT(*)::int AS subscribed FROM subscriptions WHERE user_id = $1', [userId]);
  return {
    trial,
    plan,
    packs: packs.map((p) => ({ id: p.id, product: p.product, kind: p.kind, amount: p.amount, remaining: p.remaining, expiresAt: p.expires_at, usable: packsUsable })),
    left,
    access: accessState({ trial, plan, left, hadSubscription: subscribed > 0, trialDenied: user.trial_denied }),
  };
}

const euro = (cents) => `€${(cents / 100).toFixed(2)}`;
const PLAN_OFFER = `${euro(PLANS.base.priceCents)} per month, ${PLANS.base.seconds / 3600} hours and ${PLANS.base.answers} Find the answer`;

/**
 * What the app may do, and when it must ask for payment (and why):
 *   status: 'trial' | 'subscribed' | 'payment_required'
 *   paywall: shown instead of recording (null when recording is possible)
 *   answersPaywall: shown instead of «Find the answer» (null when possible)
 * Each paywall has a reason, a message and what to offer ('subscription' or 'packs').
 */
function accessState({ trial, plan, left, hadSubscription, trialDenied }) {
  const subscribe = (reason, message) => ({ reason, offer: 'subscription', message: `${message} Subscribe to continue: ${PLAN_OFFER}.` });
  const renews = plan ? new Date(plan.periodEnd).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) : '';
  if (plan) {
    return {
      status: 'subscribed',
      canRecord: left.seconds > 0,
      canAnswer: left.answers > 0,
      paywall: left.seconds > 0 ? null : { reason: 'plan_hours_used', offer: 'packs', message: `You have used this month’s recording hours. Add a pack to continue, or wait for the renewal on ${renews}.` },
      answersPaywall: left.answers > 0 ? null : { reason: 'plan_answers_used', offer: 'packs', message: `You have used this month’s Find the answer. Add a pack to continue, or wait for the renewal on ${renews}.` },
    };
  }
  if (trial) {
    return {
      status: 'trial',
      canRecord: left.seconds > 0,
      canAnswer: left.answers > 0,
      paywall: left.seconds > 0 ? null : subscribe('trial_hours_used', 'You have used the free trial’s hour of recording.'),
      answersPaywall: left.answers > 0 ? null : subscribe('trial_answers_used', 'You have used the free trial’s Find the answer.'),
    };
  }
  let ended;
  if (hadSubscription) ended = subscribe('subscription_ended', 'Your subscription has ended.');
  else if (trialDenied) ended = subscribe(`trial_${trialDenied}`, TRIAL_DENIED[trialDenied] || TRIAL_DENIED.device_used);
  else ended = subscribe('trial_expired', 'The 14-day free trial is over.');
  return { status: 'payment_required', canRecord: false, canAnswer: false, paywall: ended, answersPaywall: ended };
}

const TRIAL_DENIED = {
  device_used: 'The free trial has already been used on this device.',
  device_unknown: 'The free trial could not be started on this device.',
};

/**
 * Uses `amount` of a kind ('seconds' or 'answers'), from the sources in order.
 * All or part: returns how much was granted (less than asked when the balance
 * runs out; the caller then stops recording, or refuses the answer).
 * @returns {Promise<{granted:number, left:number}>}
 */
export async function consume(db, userId, kind, amount, now = new Date()) {
  if (!KINDS.includes(kind)) throw new Error(`unknown kind: ${kind}`);
  if (!(amount > 0)) return { granted: 0, left: (await getBalance(db, userId, now)).left[kind] };
  return db.transaction(async (q) => {
    const accountId = await billingAccount(q, userId);
    // One use at a time per paying account (all its devices and linked accounts):
    // the balance cannot be spent twice.
    await q.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [accountId]);
    const balance = await balanceOf(q, accountId, now);
    let need = Math.round(amount);
    let granted = 0;
    const take = async (n, source, ref) => {
      if (n <= 0) return;
      await q.query('INSERT INTO usage (user_id, used_by, kind, amount, source, ref, at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [accountId, userId, kind, n, source, ref, now]);
      need -= n;
      granted += n;
    };
    if (balance.trial) await take(Math.min(need, balance.trial[kind].left), 'trial', 'trial');
    if (balance.plan) await take(Math.min(need, balance.plan[kind].left), 'plan', balance.plan.ref);
    for (const pack of balance.plan ? balance.packs : []) {
      if (need <= 0) break;
      if (pack.kind !== kind) continue;
      const n = Math.min(need, pack.remaining);
      await q.query('UPDATE packs SET remaining = remaining - $1 WHERE id = $2', [n, pack.id]);
      await take(n, 'pack', pack.id);
    }
    return { granted, left: balance.left[kind] - granted };
  });
}

/** A new account: the free trial starts now. */
export async function createUser(q, email, now = new Date()) {
  const id = `usr_${randomUUID()}`;
  const trialEnds = new Date(now.getTime() + TRIAL.days * 86_400_000);
  await q.query('INSERT INTO users (id, email, created_at, trial_ends_at) VALUES ($1, $2, $3, $4)', [id, email, now, trialEnds]);
  return { id, email, created_at: now, trial_ends_at: trialEnds };
}

/** The account gets no free trial (its device already had one): it starts by subscribing. */
export async function denyTrial(q, userId, reason, now = new Date()) {
  await q.query('UPDATE users SET trial_ends_at = $1, trial_denied = $2 WHERE id = $3', [now, reason, userId]);
}

/**
 * A plan bought or renewed (from Stripe, the App Store or Google Play).
 * Idempotent per (provider, externalId): a renewal moves the period forward.
 */
export async function upsertSubscription(db, { userId: buyer, plan = 'base', provider, externalId, status = 'active', periodStart, periodEnd, now = new Date() }) {
  if (!PLANS[plan]) throw new Error(`unknown plan: ${plan}`);
  const userId = await billingAccount(db, buyer);
  if (!['active', 'canceled', 'expired', 'past_due'].includes(status)) throw new Error(`unknown status: ${status}`);
  const rows = await db.query(
    `INSERT INTO subscriptions (id, user_id, plan, provider, external_id, status, period_start, period_end, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (provider, external_id) DO UPDATE
       SET status = EXCLUDED.status, period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end,
           plan = EXCLUDED.plan, updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [`sub_${randomUUID()}`, userId, plan, provider, externalId, status, periodStart, periodEnd, now],
  );
  return rows[0];
}

/**
 * An extra pack bought: its hours and its answers are credited together.
 * Idempotent per (provider, externalId): a repeated notification adds nothing.
 * @returns {Promise<{seconds:object, answers:object}|null>} null if already credited
 */
export async function grantPack(db, { userId: buyer, product, provider, externalId, now = new Date() }) {
  const def = PACKS[product];
  if (!def) throw new Error(`unknown pack: ${product}`);
  if (!provider || !externalId) throw new Error('purchase without a reference');
  // Packs go to the shared balance of the paying account.
  const userId = await billingAccount(db, buyer);
  const expires = addMonths(now, PACK_MONTHS);
  return db.transaction(async (q) => {
    const out = {};
    for (const kind of KINDS) {
      const rows = await q.query(
        `INSERT INTO packs (id, user_id, product, kind, amount, remaining, purchased_at, expires_at, provider, external_id)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9)
         ON CONFLICT (provider, external_id, kind) DO NOTHING
         RETURNING *`,
        [`pck_${randomUUID()}`, userId, product, kind, def[kind], now, expires, provider, externalId],
      );
      if (!rows.length) return null;
      out[kind] = rows[0];
    }
    return out;
  });
}

/** The account options (chosen with the plan). A linked account has the paying account's. */
export async function getOptions(q, userId) {
  const accountId = await billingAccount(q, userId);
  const [row] = await q.query('SELECT translation FROM users WHERE id = $1', [accountId]);
  return { translation: row.translation };
}

/** Only the paying account changes the options of the plan. */
export async function setOptions(q, userId, { translation }) {
  const [user] = await q.query('SELECT owner_id FROM users WHERE id = $1', [userId]);
  if (!user) throw new Error('unknown user');
  if (user.owner_id) return { error: 'Only the plan owner can change the plan options.' };
  if (typeof translation === 'boolean') await q.query('UPDATE users SET translation = $1 WHERE id = $2', [translation, userId]);
  return { options: await getOptions(q, userId) };
}

/**
 * The seconds to take from the balance for `seconds` of recording: double
 * with simultaneous translation running (and only if the plan has the option).
 */
export function billedSeconds(seconds, { translating = false } = {}) {
  return Math.round(seconds * (translating ? TRANSLATION.multiplier : 1));
}
