// Sign-in without passwords: the user types their email, receives a 6-digit
// code and types it in the app, which then gets a token to send with every
// request (Authorization: Bearer ...). Codes and tokens are stored only as
// hashes. Sign in with Apple and Google come later and end in the same token.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createUser, denyTrial } from './entitlements.js';
import { TrialGuard } from './trials.js';

const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5; // wrong codes before a new one is needed
const MAX_CODES_PER_HOUR = 5;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function normalizeEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  if (value.length > 254 || !EMAIL.test(value)) throw new AuthError(400, 'Invalid email address.');
  return value;
}

const hashToken = (token) => createHash('sha256').update(token).digest('hex');
/** The device a sign-in comes from: {name, deviceId, platform, deviceCheckToken} (a plain string is its name). */
const deviceInfo = (device) => (device && typeof device === 'object' ? device : { name: device });
// eslint-disable-next-line no-control-regex -- control characters are removed from device names
const cleanDevice = (name) => String(name || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 60) || 'Device';

export class Auth {
  /**
   * @param {object} deps
   * @param {object} deps.db
   * @param {{send:(msg:{to:string, subject:string, text:string})=>Promise<void>}} deps.mailer
   * @param {string} deps.secret  key for the code hashes
   * @param {()=>Date} [deps.clock]
   */
  constructor({ db, mailer, secret, trials, clock = () => new Date() }) {
    if (!secret || secret.length < 16) throw new Error('AUTH_SECRET is missing or too short (at least 16 characters)');
    this.trials = trials || new TrialGuard({ secret });
    this.db = db;
    this.mailer = mailer;
    this.secret = secret;
    this.clock = clock;
  }

  hashCode(email, code) {
    return createHmac('sha256', this.secret).update(`${email}:${code}`).digest('hex');
  }

  /** Sends a sign-in code by email. */
  async start(rawEmail) {
    const email = normalizeEmail(rawEmail);
    const now = this.clock();
    const [prev] = await this.db.query('SELECT sent_at FROM auth_codes WHERE email = $1', [email]);
    const recent = (prev?.sent_at || []).filter((t) => now - new Date(t) < 3_600_000);
    if (recent.length >= MAX_CODES_PER_HOUR) throw new AuthError(429, 'Too many codes requested: try again in an hour.');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.db.query(
      `INSERT INTO auth_codes (email, code_hash, expires_at, attempts, sent_at) VALUES ($1, $2, $3, 0, $4)
       ON CONFLICT (email) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, sent_at = EXCLUDED.sent_at`,
      [email, this.hashCode(email, code), new Date(now.getTime() + CODE_MINUTES * 60_000), [...recent, now]],
    );
    await this.mailer.send({
      to: email,
      subject: `${code} is your Interwyse sign-in code`,
      text: `Your Interwyse sign-in code is ${code}.\n\nIt is valid for ${CODE_MINUTES} minutes. If you did not ask for it, ignore this email.`,
    });
    return code;
  }

  /**
   * Checks the code; on success returns a token for this device (and creates
   * the account the first time). An account can be signed in on several
   * devices at once; they all use the same balance.
   */
  async verify(rawEmail, rawCode, device) {
    const email = normalizeEmail(rawEmail);
    const code = String(rawCode || '').replace(/\s+/g, '');
    const now = this.clock();
    const [row] = await this.db.query('SELECT * FROM auth_codes WHERE email = $1', [email]);
    if (!row || row.expires_at <= now || row.attempts >= MAX_ATTEMPTS) {
      throw new AuthError(400, 'The code has expired: ask for a new one.');
    }
    const expected = Buffer.from(row.code_hash, 'hex');
    const given = Buffer.from(this.hashCode(email, code), 'hex');
    if (!/^\d{6}$/.test(code) || !timingSafeEqual(expected, given)) {
      await this.db.query('UPDATE auth_codes SET attempts = attempts + 1 WHERE email = $1', [email]);
      throw new AuthError(400, 'Wrong code.');
    }
    await this.db.query('DELETE FROM auth_codes WHERE email = $1', [email]);

    const [user] = await this.db.query('SELECT * FROM users WHERE email = $1', [email]);
    if (user) return { token: await this.issueToken(user.id, device), user: { id: user.id, email: user.email }, created: false };
    const info = await this.trials.check(deviceInfo(device));
    const result = await this.db.transaction(async (q) => {
      const { user: created, trial } = await this.createAccount(q, email, info);
      return { token: await this.issueToken(created.id, device, q), user: { id: created.id, email }, created: true, trial };
    });
    if (result.trial.granted) await this.trials.remember(info);
    return result;
  }

  /** A new account, with the free trial if its device never had one (one trial per device). */
  async createAccount(q, email, info) {
    const now = this.clock();
    const user = await createUser(q, email, now);
    const trial = await this.trials.claim(q, info, user.id, now);
    if (!trial.granted) await denyTrial(q, user.id, trial.reason, now);
    return { user, trial };
  }

  /** A new token for a device of this account. */
  async issueToken(userId, device, q = this.db) {
    const token = `iw_${randomBytes(32).toString('base64url')}`;
    await q.query('INSERT INTO auth_tokens (token_hash, user_id, device, created_at, last_used_at) VALUES ($1, $2, $3, $4, $4)', [hashToken(token), userId, cleanDevice(deviceInfo(device).name), this.clock()]);
    return token;
  }

  /**
   * Sign in with Google or Apple (the identity checked by SocialSignIn):
   *   - the same Google/Apple account always opens the same Interwyse account;
   *   - the first time, an account with the same (verified) email is used, so
   *     signing in by email code, with Google or with Apple all lead to it;
   *   - otherwise a new account starts, with the free trial.
   */
  async signInWithIdentity(provider, { subject, email, emailVerified }, device) {
    const now = this.clock();
    // Only a new account needs the device check (it may ask Apple).
    const [known] = await this.db.query(
      'SELECT 1 FROM identities WHERE provider = $1 AND subject = $2 UNION ALL SELECT 1 FROM users WHERE email = $3 LIMIT 1',
      [provider, subject, email || ''],
    );
    const info = known ? null : await this.trials.check(deviceInfo(device));
    const result = await this.db.transaction(async (q) => {
      const [linked] = await q.query('SELECT u.id, u.email FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = $1 AND i.subject = $2', [provider, subject]);
      let user = linked;
      let created = false;
      let trial;
      if (!user) {
        if (!email || !emailVerified) throw new AuthError(400, 'This account has no verified email: sign in with an email code.');
        [user] = await q.query('SELECT id, email FROM users WHERE email = $1', [email]);
        if (!user) {
          ({ user, trial } = await this.createAccount(q, email, info || (await this.trials.check(deviceInfo(device)))));
          created = true;
        }
        await q.query('INSERT INTO identities (provider, subject, user_id, email, created_at) VALUES ($1, $2, $3, $4, $5)', [provider, subject, user.id, email, now]);
      }
      const token = await this.issueToken(user.id, device, q);
      return { token, user: { id: user.id, email: user.email }, created, ...(trial ? { trial } : {}) };
    });
    if (result.trial?.granted && info) await this.trials.remember(info);
    return result;
  }

  /** The user a token belongs to, or null. */
  async userFor(token) {
    if (!token || !token.startsWith('iw_')) return null;
    const hash = hashToken(token);
    const [row] = await this.db.query(
      'SELECT u.id, u.email, u.created_at, u.trial_ends_at, u.owner_id FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1',
      [hash],
    );
    if (row) await this.db.query('UPDATE auth_tokens SET last_used_at = $2 WHERE token_hash = $1', [hash, this.clock()]);
    return row || null;
  }

  async signOut(token) {
    if (token) await this.db.query('DELETE FROM auth_tokens WHERE token_hash = $1', [hashToken(token)]);
  }

  /** The devices signed in to an account (the id is a short public reference, not the token). */
  async devices(userId, currentToken) {
    const current = currentToken ? hashToken(currentToken) : null;
    const rows = await this.db.query('SELECT token_hash, device, created_at, last_used_at FROM auth_tokens WHERE user_id = $1 ORDER BY last_used_at DESC', [userId]);
    return rows.map((r) => ({ id: r.token_hash.slice(0, 16), name: r.device, signedInAt: r.created_at, lastUsedAt: r.last_used_at, current: r.token_hash === current }));
  }

  /** Signs a device out of the account. */
  async removeDevice(userId, deviceId) {
    if (!/^[0-9a-f]{16}$/.test(String(deviceId))) throw new AuthError(404, 'Device not found.');
    const rows = await this.db.query('DELETE FROM auth_tokens WHERE user_id = $1 AND left(token_hash, 16) = $2 RETURNING token_hash', [userId, deviceId]);
    if (!rows.length) throw new AuthError(404, 'Device not found.');
  }
}
