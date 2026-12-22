// Payments on the web and on the computer apps, with Stripe.
//
//   checkout(user, product)  a Stripe Checkout page for the plan (monthly
//                            subscription) or for a pack (one payment)
//   portal(user)             the Stripe page where the customer cancels,
//                            changes card and downloads receipts
//   handleWebhook(raw, sig)  Stripe tells the server what was paid: the plan
//                            and its renewals, packs. Signed; idempotent.
//
// Prices come from catalog.js (VAT included). The app never handles card data.
// In the iPhone and Android apps purchases go through the App Store and
// Google Play instead (billing/stores.js).
import Stripe from 'stripe';
import { PACKS, PLANS } from '../catalog.js';
import { getBalance, grantPack, upsertSubscription } from '../entitlements.js';

export class BillingError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const PLAN_ID = 'base';

/** What Stripe calls a subscription's state, as the balance understands it. */
function subscriptionStatus(sub) {
  if (sub.status === 'active' || sub.status === 'trialing') return sub.cancel_at_period_end || sub.cancel_at ? 'canceled' : 'active';
  if (sub.status === 'past_due') return 'past_due';
  return 'expired'; // canceled, unpaid, incomplete_expired, paused
}

export class StripeBilling {
  /**
   * @param {object} opts
   * @param {string} opts.secretKey      sk_live_… / sk_test_…
   * @param {string} opts.webhookSecret  whsec_… of the webhook endpoint
   * @param {string} opts.appUrl         where Stripe sends the customer back (e.g. https://app.example.com)
   * @param {object} opts.db
   * @param {boolean} [opts.automaticTax]  Stripe Tax computes the VAT of each country (prices stay VAT included)
   * @param {object} [opts.stripeOptions]  (tests) host, port, protocol
   */
  constructor({ secretKey, webhookSecret, appUrl, db, automaticTax = false, stripeOptions = {}, clock = () => new Date() }) {
    this.stripe = new Stripe(secretKey, { maxNetworkRetries: 2, ...stripeOptions });
    this.webhookSecret = webhookSecret;
    this.appUrl = String(appUrl || '').replace(/\/$/, '');
    this.db = db;
    this.automaticTax = automaticTax;
    this.clock = clock;
  }

  // Anyone can buy, linked accounts too: what they buy goes to the balance
  // they share (entitlements.js credits the paying account). Each buyer is
  // their own Stripe customer, with their own receipts.
  async #payer(user) {
    const [row] = await this.db.query('SELECT stripe_customer_id FROM users WHERE id = $1', [user.id]);
    if (row?.stripe_customer_id) return row.stripe_customer_id;
    const customer = await this.stripe.customers.create({ email: user.email, metadata: { user_id: user.id } });
    await this.db.query('UPDATE users SET stripe_customer_id = $1 WHERE id = $2', [customer.id, user.id]);
    return customer.id;
  }

  /** A Checkout page for the plan or a pack: {url}. */
  async checkout(user, product) {
    const plan = product === PLAN_ID ? PLANS.base : null;
    const pack = PACKS[product];
    if (!plan && !pack) throw new BillingError(400, 'Unknown product.');
    const balance = await getBalance(this.db, user.id, this.clock());
    if (plan && balance.plan && balance.plan.status === 'active') {
      throw new BillingError(409, balance.plan.provider === 'stripe'
        ? 'The plan is already active for this account. It is managed from “Manage subscription” by whoever bought it.'
        : 'Your subscription is managed by your phone’s app store: manage it there.');
    }
    if (pack && !balance.plan) throw new BillingError(409, 'Packs are added to a subscription: subscribe first.');

    const customer = await this.#payer(user);
    const item = plan || pack;
    const name = plan
      ? `Interwyse · ${item.seconds / 3600} hours and ${item.answers} Find the answer per month`
      : `Interwyse · ${item.name} pack: ${item.seconds / 3600} hours and ${item.answers} Find the answer (12 months)`;
    const priceData = {
      currency: 'eur',
      unit_amount: item.priceCents,
      product_data: { name, metadata: { product } },
      tax_behavior: 'inclusive',
      ...(plan ? { recurring: { interval: plan.interval } } : {}),
    };
    const metadata = { user_id: user.id, product };
    const session = await this.stripe.checkout.sessions.create({
      mode: plan ? 'subscription' : 'payment',
      customer,
      client_reference_id: user.id,
      line_items: [{ price_data: priceData, quantity: 1 }],
      metadata,
      ...(plan ? { subscription_data: { metadata } } : { payment_intent_data: { metadata } }),
      ...(this.automaticTax ? { automatic_tax: { enabled: true }, customer_update: { address: 'auto' } } : {}),
      allow_promotion_codes: true,
      locale: 'auto',
      success_url: `${this.appUrl}/?payment=ok`,
      cancel_url: `${this.appUrl}/?payment=cancelled`,
    });
    return { url: session.url };
  }

  /** The customer's Stripe page (cancel, card, receipts): {url}. */
  async portal(user) {
    const [row] = await this.db.query('SELECT stripe_customer_id FROM users WHERE id = $1', [user.id]);
    if (!row?.stripe_customer_id) throw new BillingError(404, 'You have no card purchases.');
    const session = await this.stripe.billingPortal.sessions.create({ customer: row.stripe_customer_id, return_url: `${this.appUrl}/` });
    return { url: session.url };
  }

  /** Ends the subscription at once (the account is being deleted). */
  async cancelAll(userId) {
    const subs = await this.db.query("SELECT external_id FROM subscriptions WHERE user_id = $1 AND provider = 'stripe' AND status IN ('active', 'canceled', 'past_due')", [userId]);
    for (const { external_id: id } of subs) {
      try {
        await this.stripe.subscriptions.cancel(id);
      } catch (err) {
        if (err?.code !== 'resource_missing') throw err;
      }
    }
  }

  /** Verifies and applies one webhook event. Throws BillingError(400) when the signature is wrong. */
  async handleWebhook(rawBody, signature) {
    let event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch {
      throw new BillingError(400, 'Invalid webhook signature.');
    }
    const object = event.data.object;
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        if (object.mode === 'payment' && object.payment_status === 'paid') await this.#creditPack(object);
        else if (object.mode === 'subscription' && object.subscription) await this.#syncSubscription(object.subscription);
        break;
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await this.#applySubscription(object);
        break;
      case 'invoice.paid': {
        // A renewal: the new period starts.
        const id = object.parent?.subscription_details?.subscription || object.subscription;
        if (id) await this.#syncSubscription(typeof id === 'string' ? id : id.id);
        break;
      }
      default:
        break;
    }
    return { type: event.type };
  }

  async #creditPack(session) {
    const { user_id: userId, product } = session.metadata || {};
    if (!userId || !PACKS[product]) return;
    if (!(await this.#userExists(userId))) return;
    await grantPack(this.db, { userId, product, provider: 'stripe', externalId: session.id, now: this.clock() });
  }

  async #syncSubscription(id) {
    await this.#applySubscription(await this.stripe.subscriptions.retrieve(typeof id === 'string' ? id : id.id));
  }

  async #applySubscription(sub) {
    const userId = sub.metadata?.user_id;
    if (!userId || sub.status === 'incomplete' || !(await this.#userExists(userId))) return;
    const item = sub.items?.data?.[0];
    const start = item?.current_period_start ?? sub.current_period_start;
    const end = item?.current_period_end ?? sub.current_period_end;
    if (!start || !end) return;
    await upsertSubscription(this.db, {
      userId,
      plan: PLAN_ID,
      provider: 'stripe',
      externalId: sub.id,
      status: subscriptionStatus(sub),
      periodStart: new Date(start * 1000),
      periodEnd: new Date((sub.status === 'canceled' && sub.ended_at ? Math.min(sub.ended_at, end) : end) * 1000),
      now: this.clock(),
    });
  }

  async #userExists(userId) {
    return (await this.db.query('SELECT 1 FROM users WHERE id = $1', [userId])).length > 0;
  }
}
