# Interwyse: the server of the public app (prototype)

**Interwyse** is the product version of Transcriptor: the same live transcription and *Find the answer*, packaged as an app for Mac, Windows, the web, iPhone and Android, with accounts, a free trial, subscriptions and extra packs. This folder holds its server and a web client; it is separate from Transcriptor in the root folder, which does not depend on it.

It is a working prototype: the server, the accounting of hours and answers, the payments and the web app are tested end to end, but email sending is not wired yet (sign-in codes are printed in the log) and the mobile apps are not built. A clickable phone prototype that runs inside claude.ai is in [`../claude-ai/interwyse.html`](../claude-ai/interwyse.html).

## Try it

```bash
cd interwyse
npm ci
AUTH_SECRET=a-long-random-local-secret DEV_SHOW_CODES=1 HOST=127.0.0.1 npm start
# open http://localhost:8080
```

`DEV_SHOW_CODES=1` shows the sign-in code directly in the app, so no email service is needed. Without `SONIOX_API_KEY` and `ANTHROPIC_API_KEY` you can sign in, create sessions and see the trial and the paywall, but recording and *Find the answer* report that they are not available. On a Mac, `Start Interwyse.command` in the root folder does all of this with a double click and reuses the keys saved in Transcriptor.

The tests need no keys and no database server:

```bash
npm test   # 46 tests: API, accounts, trial, plans and packs, Stripe, team, live channel, web app in Chromium
```

## What it does

- **Sign-in without passwords**: the user types their email, receives a 6-digit code (valid 10 minutes) and types it in the app. The app receives a token to send with every request (`Authorization: Bearer …`). Codes and tokens are stored only as hashes. Limits: 5 codes per hour per email, 5 attempts per code.
- **Sign in with Google and with Apple** (`src/social.js`): the app gets a signed "ID token" from the system and sends it to the server, which checks its signature against the provider's public keys, the audience (the Interwyse client IDs), the issuer, the expiry and, when the app sends one, the *nonce* of the attempt. The same Google or Apple account always opens the same Interwyse account; the first time, if its (verified) email is already registered, it signs in to that account, so email code, Google and Apple all lead to the same place. With Apple's "Hide my email" the account uses Apple's private relay address. Without a verified email no account is created. They are enabled with `GOOGLE_CLIENT_IDS` and `APPLE_CLIENT_IDS`; until then the app is told "not available yet".
- **Catalogue** (`src/catalog.js`, prices VAT included):
  - free trial: 14 days, 1 hour of recording, 20 *Find the answer*;
  - subscription: €9.99 per month, 3 hours and 60 *Find the answer* per period (they do not carry over);
  - extra packs with hours and answers together (20 answers per hour), valid 12 months from purchase:

    | Pack | Hours | Answers | Price | Linked accounts |
    |---|---|---|---|---|
    | S | 3 | 60 | €9.99 | 10 |
    | M | 5 | 100 | €15.99 | 10 |
    | L | 10 | 200 | €29.99 | 10 |
    | XL | 20 | 400 | €57.99 | 50 |
    | XXL | 30 | 600 | €85.99 | 50 |
    | Pro | 50 | 1,000 | €139.99 | 50 |
    | Max | 100 | 2,000 | €279.99 | 100 |
    | Ultra | 200 | 4,000 | €499.99 | 100 |

  - **simultaneous translation** option, chosen with the plan: time recorded with translation on counts double. The owner chooses it and it applies to all linked accounts.
  - Minimum gross margin in the worst case (everything used, two audio streams, every answer with a web search, sold through an app store): at least 70% for the plan and the packs; the Ultra pack, by choice, 66.7% (69.9% sold on the site). A test recomputes it whenever prices change.
- **Free app, trial without a card, then payment**: the app is free to download. The trial starts when the user creates the account, without asking for a card, and is managed by the server (it is not the stores' "free trial"). The app asks for a subscription when the trial's hour of recording is used up or when the 14 days are over, whichever comes first. If the 20 *Find the answer* run out first, the user can keep recording and the subscription is asked only for answers. When a subscriber runs out of hours or answers for the month, the app offers the packs.
- **When to ask for payment**: `GET /v1/me` returns `access` with `status` (`trial`, `subscribed`, `payment_required`), `canRecord`, `canAnswer` and, when needed, `paywall` (for recording) and `answersPaywall` (for *Find the answer*). Each has a reason (`trial_expired`, `trial_hours_used`, `trial_answers_used`, `plan_hours_used`, `plan_answers_used`, `subscription_ended`), a ready-made message and what to offer (`subscription` or `packs`). The same `paywall` arrives on the real-time channel when the recording stops or cannot start.
- **One trial per device** (`src/trials.js`): a new account gets the trial only if the device it is created on never had one; otherwise it starts with the subscription request ("The free trial has already been used on this device"). Signing in to an existing account from any device works normally. At sign-in the app sends `platform` (`ios`, `macos`, `android`, `windows`, `web`) and `deviceId`: on iPhone, iPad and Mac an identifier kept in the Keychain (it survives deleting the app) plus an **Apple DeviceCheck** token (`deviceCheckToken`), with which Apple remembers "trial used" for that device even after a reinstall; on Android `ANDROID_ID` (it changes only with a factory reset); on Windows the machine identifier; on the web an identifier in the browser (the weak spot: clearing the browser data loses it). The server keeps only a keyed hash (HMAC) of the identifier, never the identifier. Without an identifier there is no trial.
- **Packs only with a subscription**: packs can be used only with an active subscription. If the subscription ends, they stay valid for their 12 months and become usable again on resubscribing.
- **Accounting** (`src/entitlements.js`): every second recorded and every answer comes off in the order trial → this month's subscription → packs (the one expiring first first). It is counted on the server inside a transaction: two simultaneous requests cannot spend the same balance twice. Purchases notified twice (Stripe, App Store, Google Play) are not credited twice.
- **Several devices**: the same account can be signed in on several devices (Mac, iPhone, web…), each with its own sign-in and name. Usage is shared by the account. A device can be signed out from the device list.
- **Linked accounts** (`src/team.js`): the owner of an active subscription invites people by email: up to 10 with the base plan, 50 with a valid XL, XXL or Pro pack, 100 with Max or Ultra (a pack counts while it is valid, i.e. for 12 months from purchase, even if used up; when it expires and more people are linked than the limit, nobody is unlinked, but no new invitations can be sent). An invitation is valid for 7 days and only for the invited email. Each linked account has its own home and its own private sessions, which the others on the plan cannot see. Everyone's usage (on all their devices) comes off the owner's plan and packs. The owner sees how much each person used this month, never the content of their sessions, and can revoke invitations and remove accounts, which stay active but without a plan. A linked person can leave. Someone who has their own subscription or people linked to them cannot join. Purchases made by a linked account go into the shared balance.
- **Private sessions**: one per interview or call, with title, languages, speakers, transcript, documents and answers, kept on the device (IndexedDB in the web app, `web/store.js`) and separated per account: several people signing in on the same browser see only their own. The server keeps none of their content.
- **Live transcription** (`src/live.js`): the app opens a WebSocket on `/v1/live`, signs in, starts recording on one of its sessions and sends the audio. The server forwards it to Soniox with its own key (the app never sees one), builds the turns and sends them back to the app.
  - `room` mode (in person) and `speakers` mode (call on speakers): one audio stream.
  - `headphones` mode (call in headphones): two streams, the microphone (always "Me") and the call's audio (the other voices, told apart).
  - Every 10 seconds of recording the time comes off the balance (once, even with two streams; double with translation, which needs the plan option). When the balance runs out the recording stops with a notice and does not restart until a pack is added.
  - Pause and resume; a session records on one device at a time.
- ***Find the answer*** (`src/ai/answer.js`): the app sends the selected passage, the transcript so far, the session's documents and notes; Claude Haiku 5.5 writes what to say, streamed back as server-sent events. The server keeps none of it and counts one answer. A self-hosted copy can set `ANSWER_MODEL=claude-opus-5-5` for larger limits (the whole session, documents in full) and filtered web search.
- **Card payments with Stripe** (`src/billing/stripe.js`): Checkout for the subscription and the packs, the customer portal, and webhooks that are verified, idempotent and applied in a transaction. In the phone apps purchases go through the App Store and Google Play (server notifications, not wired yet).

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/health` | the server is up |
| GET | `/v1/catalog` | trial, subscription and packs with their prices |
| POST | `/v1/auth/code` | `{email}`: sends the sign-in code |
| POST | `/v1/auth/verify` | `{email, code, device, platform, deviceId, deviceCheckToken?}`: returns `{token, user, created}` (creates the account the first time) |
| POST | `/v1/auth/google` | `{idToken, nonce?, device, platform, deviceId}`: sign in with Google, same response as `verify` |
| POST | `/v1/auth/apple` | `{idToken, nonce?, device, platform, deviceId, deviceCheckToken?}`: sign in with Apple, same response as `verify` |
| POST | `/v1/auth/sign-out` | invalidates the token |
| GET | `/v1/me` | the user and the balance: `balance.left` = seconds and answers still available, then the detail for trial, subscription and packs |
| PUT | `/v1/options` | `{translation: true\|false}`: the plan's translation option (owner only); `GET /v1/me` returns it in `options` |
| POST | `/v1/documents/extract` | a document of a session (multipart): its text is returned to the app, which keeps it |
| POST | `/v1/answer` | *Find the answer*, streamed as server-sent events |
| POST | `/v1/billing/checkout` | a Stripe Checkout page for the subscription or a pack |
| POST | `/v1/billing/portal` | the Stripe customer portal |
| POST | `/v1/stripe/webhook` | Stripe events (signature checked) |
| GET | `/v1/devices` | the devices signed in to the account (`current`: the one asking) |
| DELETE | `/v1/devices/:id` | signs a device out |
| GET | `/v1/team` | owner: the people on the plan with this month's usage and pending invitations; linked account: the owner |
| POST | `/v1/team/invites` | `{email}`: invites a person (needs an active subscription) |
| DELETE | `/v1/team/invites/:id` | revokes an invitation |
| POST | `/v1/team/join` | `{code}`: accepts the invitation (with the invited email) |
| DELETE | `/v1/team/members/:id` | the owner removes a linked account |
| POST | `/v1/team/leave` | a linked account leaves the shared plan |

### Real-time channel (`/v1/live`, WebSocket)

From the app: `{type:'auth', token}` as the first message; `{type:'start', sessionId, languages, mode:'room'|'speakers'|'headphones', translating?, sampleRate?, speakers?, speakerMap?}`; binary frames with 1 stream byte (0 = microphone/room, 1 = call audio) followed by PCM s16le mono (16 kHz unless stated); `{type:'pause'}`, `{type:'resume'}`, `{type:'stop'}`.

From the server: `ready`, `started` (streams and balance), `block` (a new or grown turn), `interim` (provisional words), `speakers`, `balance` (updated balance), `paused`, `resumed`, `limit` (balance used up: the recording stops), `stopped` (seconds recorded and balance), `error` with `code` (`auth`, `session`, `busy`, `mode`, `translation`, `no_balance`, `stt`).

## Configuration

| Variable | Purpose |
|---|---|
| `AUTH_SECRET` | long random secret (at least 16 characters) for the sign-in codes and tokens. **Required.** |
| `DATABASE_URL` | PostgreSQL in production. Without it, an embedded PostgreSQL (PGlite) runs in-process in `DATA_DIR` (default `./data/db`). |
| `PORT`, `HOST` | default `8080` and `0.0.0.0` (`127.0.0.1` keeps it on this computer). |
| `DEV_SHOW_CODES=1` | local testing only: the sign-in code is shown in the app. |
| `SONIOX_API_KEY` | live transcription (optional `SONIOX_WS_URL`, `SONIOX_MODEL`, default `stt-rt-v6`). |
| `ANTHROPIC_API_KEY`, `ANSWER_MODEL` | *Find the answer* (default model `claude-haiku-5-5`). |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `APP_URL`, `STRIPE_AUTOMATIC_TAX=1` | card payments; `APP_URL` is where Stripe sends the customer back. |
| `GOOGLE_CLIENT_IDS`, `APPLE_CLIENT_IDS` | the OAuth client IDs of Google and the bundle ID / Services ID of Apple, comma-separated. |
| `APPLE_TEAM_ID`, `APPLE_DEVICECHECK_KEY_ID`, `APPLE_DEVICECHECK_KEY` | Apple DeviceCheck for one trial per iPhone, iPad and Mac (`APPLE_DEVICECHECK_ENV=development` for testing). |

## Tests

`npm test` runs 46 tests against a real in-memory PostgreSQL (PGlite) and local stand-ins for Soniox, Anthropic, Stripe, Google, Apple and DeviceCheck: nothing to install and no keys. `test/web.test.js` drives the web app in Chromium with a fake microphone (it needs the root `npm ci` for Playwright and the shared stand-ins in `../test/helpers/`). CI runs the suite in its own job.

## Next steps

1. Documents kept with the sessions on the server for the phone apps; editable speaker names ("This is me", merge).
2. Payments in the phone apps: App Store and Google Play server notifications.
3. Email sending (sign-in codes, invitations, receipts); account deletion (required by Apple).
4. The apps: web and desktop (Mac, Windows), then iPhone and Android.
