// The HTTP API of Interwyse (version 1), used by the Mac, Windows, web, iPhone
// and Android apps. Everything is JSON; the apps sign in with a code sent by
// email and then send `Authorization: Bearer <token>`.
import http from 'node:http';
import express from 'express';
import { Auth, AuthError } from './auth.js';
import { TrialGuard } from './trials.js';
import { publicCatalog } from './catalog.js';
import multer from 'multer';
import { consume, getBalance, getOptions, setOptions } from './entitlements.js';
import { AnswerError, describeError, readRequest } from './ai/answer.js';
import { UnsupportedDocumentError, extractDocument } from './docs/extract.js';
import { SocialSignIn } from './social.js';
import { Team } from './team.js';
import { attachLive } from './live.js';
import { BillingError } from './billing/stripe.js';

/**
 * @param {object} deps
 * @param {object} deps.db
 * @param {object} deps.mailer
 * @param {string} deps.authSecret
 * @param {()=>Date} [deps.clock]
 */
/**
 * @param {object} deps (also) answerer: «Find the answer» (null when not configured);
 *   devShowCodes: local testing only, the sign-in code is also returned to the app;
 *   webDir: folder of the web app, served at /
 */
export function createApp({ db, mailer, authSecret, appUrl, social: socialOptions = {}, deviceCheck = null, answerer = null, billing = null, devShowCodes = false, webDir = null, clock = () => new Date() }) {
  const trials = new TrialGuard({ secret: authSecret, deviceCheck });
  const auth = new Auth({ db, mailer, secret: authSecret, trials, clock });
  const social = new SocialSignIn({ ...socialOptions, clock });
  const team = new Team({ db, mailer, appUrl, clock });
  const app = express();
  app.disable('x-powered-by');
  // «Find the answer» carries the session's documents; everything else is small.
  const smallJson = express.json({ limit: '100kb' });
  const largeJson = express.json({ limit: '25mb' });
  // Stripe's webhook is checked against the exact bytes it sent.
  const rawBody = express.raw({ type: '*/*', limit: '1mb' });
  app.use((req, res, next) => (req.path === '/v1/stripe/webhook' ? rawBody : req.path === '/v1/answer' ? largeJson : smallJson)(req, res, next));
  if (webDir) app.use(express.static(webDir, { extensions: ['html'] }));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });

  // The device a sign-in comes from: its name and what identifies it for the one-trial-per-device rule.
  const device = (body = {}) => ({ name: body.device, deviceId: body.deviceId, platform: body.platform, deviceCheckToken: body.deviceCheckToken });
  const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1] || null;
  const signedIn = async (req, res, next) => {
    try {
      req.user = await auth.userFor(bearer(req));
      if (!req.user) {
        res.status(401).json({ error: 'Please sign in again.' });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };

  app.get('/v1/health', (_req, res) => res.json({ ok: true }));
  app.get('/v1/catalog', (_req, res) => res.json(publicCatalog()));

  app.post('/v1/auth/code', async (req, res) => {
    const code = await auth.start(req.body?.email);
    res.status(202).json({ sent: true, ...(devShowCodes ? { devCode: code } : {}) });
  });

  app.post('/v1/auth/verify', async (req, res) => {
    const result = await auth.verify(req.body?.email, req.body?.code, device(req.body));
    res.status(result.created ? 201 : 200).json(result);
  });

  // Sign in with Google / Apple: {idToken, nonce?, device}.
  for (const provider of ['google', 'apple']) {
    app.post(`/v1/auth/${provider}`, async (req, res) => {
      const identity = await social.verify(provider, req.body?.idToken, req.body?.nonce);
      const result = await auth.signInWithIdentity(provider, identity, device(req.body));
      res.status(result.created ? 201 : 200).json(result);
    });
  }

  app.post('/v1/auth/sign-out', async (req, res) => {
    await auth.signOut(bearer(req));
    res.status(204).end();
  });

  /** The signed-in user and what they can still use (the shared balance, for a linked account). */
  app.get('/v1/me', signedIn, async (req, res) => {
    const balance = await getBalance(db, req.user.id, clock());
    res.json({
      user: { id: req.user.id, email: req.user.email, createdAt: req.user.created_at, role: req.user.owner_id ? 'member' : 'owner' },
      balance,
      access: balance.access, // what the app can do, and when to show the payment screen
      options: await getOptions(db, req.user.id),
      // Card payments (web and computer apps); in the phone apps the store is used.
      payments: { card: Boolean(billing), canBuy: true },
    });
  });

  // Payments with Stripe: the app opens the returned page.
  const needBilling = (_req, res, next) => (billing ? next() : res.status(503).json({ error: 'Payments are not enabled yet.' }));
  app.post('/v1/billing/checkout', signedIn, needBilling, async (req, res) => {
    res.json(await billing.checkout(req.user, String(req.body?.product || '')));
  });
  app.post('/v1/billing/portal', signedIn, needBilling, async (req, res) => {
    res.json(await billing.portal(req.user));
  });
  app.post('/v1/stripe/webhook', needBilling, async (req, res) => {
    res.json(await billing.handleWebhook(req.body, req.get('stripe-signature')));
  });

  /** The plan options (asked when choosing the plan): {translation: true|false}. */
  app.put('/v1/options', signedIn, async (req, res) => {
    const translation = req.body?.translation;
    if (translation !== undefined && typeof translation !== 'boolean') {
      res.status(400).json({ error: 'Invalid value for translation.' });
      return;
    }
    const result = await setOptions(db, req.user.id, { translation });
    if (result.error) {
      res.status(403).json({ error: result.error });
      return;
    }
    res.json(result.options);
  });

  // Devices signed in to this account.
  app.get('/v1/devices', signedIn, async (req, res) => {
    res.json({ devices: await auth.devices(req.user.id, bearer(req)) });
  });
  app.delete('/v1/devices/:id', signedIn, async (req, res) => {
    await auth.removeDevice(req.user.id, req.params.id);
    res.status(204).end();
  });

  // Linked accounts sharing the plan.
  app.get('/v1/team', signedIn, async (req, res) => {
    res.json(await team.overview(req.user.id));
  });
  app.post('/v1/team/invites', signedIn, async (req, res) => {
    res.status(201).json(await team.invite(req.user.id, req.body?.email));
  });
  app.delete('/v1/team/invites/:id', signedIn, async (req, res) => {
    await team.revokeInvite(req.user.id, req.params.id);
    res.status(204).end();
  });
  app.post('/v1/team/join', signedIn, async (req, res) => {
    res.json(await team.accept(req.user.id, req.body?.code));
  });
  app.delete('/v1/team/members/:id', signedIn, async (req, res) => {
    await team.remove(req.user.id, req.params.id);
    res.status(204).end();
  });
  app.post('/v1/team/leave', signedIn, async (req, res) => {
    await team.leave(req.user.id);
    res.status(204).end();
  });

  /**
   * The text of a document, read and given back: the app keeps it on the
   * device with the session (the server keeps nothing). Images and scanned
   * PDFs have no text: the app keeps the file and sends it with the questions.
   */
  app.post('/v1/documents/extract', signedIn, upload.single('file'), async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'No file received.' });
      return;
    }
    const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    try {
      const doc = await extractDocument(req.file.buffer, name, req.file.mimetype);
      res.json({ name, ...doc, ...(doc.kind === 'pdf-scan' ? { mediaType: 'application/pdf' } : {}) });
    } catch (err) {
      if (err instanceof UnsupportedDocumentError) res.status(415).json({ error: err.message });
      else throw err;
    }
  });

  /** «Find the answer»: streamed as server-sent events (status, text, done | error). */
  app.post('/v1/answer', signedIn, async (req, res) => {
    const request = readRequest(req.body, answerer?.limits);
    const balance = await getBalance(db, req.user.id, clock());
    if (!balance.access.canAnswer) {
      res.status(402).json({ error: balance.access.answersPaywall?.message || 'You have no answers left.', paywall: balance.access.answersPaywall });
      return;
    }
    if (!answerer) {
      res.status(503).json({ error: 'Find the answer is not available right now.' });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const answer = await answerer.answer(request, emit, abort.signal);
      // Counted once it is written (a failed answer costs nothing).
      const { left } = await consume(db, req.user.id, 'answers', 1, clock());
      emit('done', { ...answer, left: { answers: left } });
    } catch (err) {
      if (!abort.signal.aborted) {
        if (!(err instanceof AnswerError)) console.error('[answer]', err.message);
        emit('error', { message: describeError(err) });
      }
    }
    res.end();
  });

  // Express recognises an error handler by its four parameters.
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof AnswerError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err instanceof BillingError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err instanceof AuthError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid request.' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Server error: try again.' });
  });

  return { app, auth };
}

/**
 * The HTTP server with the live transcription channel (/v1/live).
 * @param {object} deps as createApp, plus `stt` (factory of transcription clients, or null)
 */
export function createServer(deps) {
  const { app, auth } = createApp(deps);
  const server = http.createServer(app);
  const live = attachLive(server, { db: deps.db, auth, stt: deps.stt || null, clock: deps.clock });
  return { app, server, auth, live };
}
