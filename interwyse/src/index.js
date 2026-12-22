// Starts the Interwyse server.
//   DATABASE_URL  PostgreSQL in production (otherwise an embedded database in DATA_DIR)
//   AUTH_SECRET   long random secret for the sign-in codes (required)
//   PORT          default 8080
//   GOOGLE_CLIENT_IDS, APPLE_CLIENT_IDS  enable Sign in with Google / Apple
//   SONIOX_API_KEY (SONIOX_WS_URL, SONIOX_MODEL)  live transcription
//   ANTHROPIC_API_KEY (ANSWER_MODEL)  «Find the answer»
//   HOST          default 0.0.0.0 (127.0.0.1 to keep it on this computer)
//   DEV_SHOW_CODES=1  local testing: the sign-in code is shown in the app
//   APPLE_TEAM_ID, APPLE_DEVICECHECK_KEY_ID, APPLE_DEVICECHECK_KEY  one trial per Apple device (DeviceCheck)
//   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET  card payments (APP_URL: the site, e.g. https://app.example.com;
//                 STRIPE_AUTOMATIC_TAX=1 to let Stripe Tax compute the VAT of each country)
// Email sending is not configured yet: sign-in codes are printed in the log.
import { createServer } from './app.js';
import { SonioxClient } from './stt/soniox.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.js';
import { Answerer } from './ai/answer.js';
import { DeviceCheck } from './trials.js';
import { StripeBilling } from './billing/stripe.js';

const db = await openDatabase({ url: process.env.DATABASE_URL, dir: process.env.DATA_DIR || './data/db' });
const mailer = {
  async send({ to, subject }) {
    console.log(`[email to ${to}] ${subject}`);
  },
};
const list = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
// Live transcription with Soniox (the key stays on the server).
const stt = process.env.SONIOX_API_KEY
  ? {
      create: ({ languages, sampleRate }) =>
        new SonioxClient({
          apiKey: process.env.SONIOX_API_KEY,
          url: process.env.SONIOX_WS_URL || 'wss://stt-rt.soniox.com/transcribe-websocket',
          model: process.env.SONIOX_MODEL || 'stt-rt-v6',
          languages,
          sampleRate,
        }),
    }
  : null;
// Apple DeviceCheck (one free trial per iPhone/iPad/Mac, even after reinstalling).
const deviceCheck =
  process.env.APPLE_TEAM_ID && process.env.APPLE_DEVICECHECK_KEY_ID && process.env.APPLE_DEVICECHECK_KEY
    ? new DeviceCheck({
        teamId: process.env.APPLE_TEAM_ID,
        keyId: process.env.APPLE_DEVICECHECK_KEY_ID,
        privateKey: process.env.APPLE_DEVICECHECK_KEY.replace(/\\n/g, '\n'),
        production: process.env.APPLE_DEVICECHECK_ENV !== 'development',
      })
    : null;
// «Find the answer» with Claude Haiku 5.5 (ANSWER_MODEL to change it).
const answerer = process.env.ANTHROPIC_API_KEY ? new Answerer({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.ANSWER_MODEL || 'claude-haiku-5-5' }) : null;
const appUrl = process.env.APP_URL || `http://localhost:${Number(process.env.PORT) || 8080}`;
// Card payments with Stripe (web and computer apps).
const billing = process.env.STRIPE_SECRET_KEY
  ? new StripeBilling({
      secretKey: process.env.STRIPE_SECRET_KEY,
      webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
      appUrl,
      db,
      automaticTax: process.env.STRIPE_AUTOMATIC_TAX === '1',
    })
  : null;
const { server } = createServer({
  stt,
  answerer,
  billing,
  appUrl,
  // The app (web version), served by the same server.
  webDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web'),
  // Local testing only: the sign-in code is shown in the app (no email service yet).
  devShowCodes: process.env.DEV_SHOW_CODES === '1',
  deviceCheck,
  db,
  mailer,
  authSecret: process.env.AUTH_SECRET,
  social: {
    // Google OAuth client IDs (web, iOS, Android) and Apple IDs (bundle ID, Services ID), comma-separated.
    audiences: { google: list(process.env.GOOGLE_CLIENT_IDS), apple: list(process.env.APPLE_CLIENT_IDS) },
  },
});
const port = Number(process.env.PORT) || 8080;
const host = process.env.HOST || '0.0.0.0';
server.listen(port, host, () => {
  console.log(`Interwyse listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  console.log(`  Transcription: ${stt ? 'Soniox' : 'no SONIOX_API_KEY'} · Find the answer: ${answerer ? answerer.model : 'no ANTHROPIC_API_KEY'} · Payments: ${billing ? 'Stripe' : 'no STRIPE_SECRET_KEY'}`);
});
