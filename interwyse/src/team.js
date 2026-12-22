// Linked accounts: the owner of a paid plan invites people by email; each one
// signs in with their own email and accepts. A linked account has its own home
// and its own private sessions (nobody else in the plan can see them), and uses
// the owner's plan: all their usage comes off the same balance. The owner sees
// how much each linked account has used, never what is in their sessions.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuthError, normalizeEmail } from './auth.js';
import { PACKS, PLANS } from './catalog.js';
import { getBalance } from './entitlements.js';

/**
 * How many accounts can share the owner's plan (besides the owner): the plan's
 * number, or more while a valid XL or larger pack is held. If it goes down
 * (a pack expires) nobody is removed: new invites wait until there is room.
 */
export async function linkedLimit(q, ownerId, now) {
  const rows = await q.query('SELECT DISTINCT product FROM packs WHERE user_id = $1 AND expires_at > $2', [ownerId, now]);
  return Math.max(PLANS.base.linkedAccounts, ...rows.map((r) => PACKS[r.product]?.linkedAccounts || 0));
}
const INVITE_DAYS = 7;

const hash = (token) => createHash('sha256').update(token).digest('hex');

export class Team {
  /**
   * @param {object} deps
   * @param {object} deps.db
   * @param {{send:Function}} deps.mailer
   * @param {string} [deps.appUrl] where the invite link opens
   * @param {()=>Date} [deps.clock]
   */
  constructor({ db, mailer, appUrl = 'https://app.example.com', clock = () => new Date() }) {
    this.db = db;
    this.mailer = mailer;
    this.appUrl = appUrl;
    this.clock = clock;
  }

  async user(id) {
    const [user] = await this.db.query('SELECT id, email, owner_id FROM users WHERE id = $1', [id]);
    if (!user) throw new AuthError(401, 'Please sign in again.');
    return user;
  }

  /** The owner invites someone to use their plan. */
  async invite(ownerId, rawEmail) {
    const email = normalizeEmail(rawEmail);
    const owner = await this.user(ownerId);
    const now = this.clock();
    if (owner.owner_id) throw new AuthError(403, 'Only the plan owner can invite other people.');
    const balance = await getBalance(this.db, ownerId, now);
    if (!balance.plan) throw new AuthError(402, 'Inviting other people requires an active subscription.');
    if (email === owner.email) throw new AuthError(400, 'You cannot invite yourself.');
    const [member] = await this.db.query('SELECT id FROM users WHERE email = $1 AND owner_id = $2', [email, ownerId]);
    if (member) throw new AuthError(409, 'This person already uses your plan.');
    const [{ count }] = await this.db.query(
      `SELECT (SELECT COUNT(*) FROM users WHERE owner_id = $1)
            + (SELECT COUNT(*) FROM invites WHERE owner_id = $1 AND accepted_at IS NULL AND expires_at > $2 AND email <> $3) AS count`,
      [ownerId, now, email],
    );
    const limit = await linkedLimit(this.db, ownerId, now);
    if (count >= limit) {
      throw new AuthError(
        409,
        limit < 100
          ? `The plan can be shared with at most ${limit} accounts. With an XL or larger pack the limit is 50, with Max or Ultra 100.`
          : `The plan can be shared with at most ${limit} accounts.`,
      );
    }

    // A new invite to the same email replaces the previous one.
    await this.db.query('DELETE FROM invites WHERE owner_id = $1 AND email = $2 AND accepted_at IS NULL', [ownerId, email]);
    const token = `inv_${randomBytes(24).toString('base64url')}`;
    const id = `invt_${randomUUID()}`;
    const expires = new Date(now.getTime() + INVITE_DAYS * 86_400_000);
    await this.db.query(
      'INSERT INTO invites (id, owner_id, email, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, ownerId, email, hash(token), now, expires],
    );
    await this.mailer.send({
      to: email,
      subject: `${owner.email} invites you to use Interwyse`,
      text:
        `${owner.email} invites you to use their Interwyse plan.\n\n` +
        `Open this link, sign in with this email (${email}) and accept the invitation:\n${this.appUrl}/invite?code=${token}\n\n` +
        `You will have your own account with your own private sessions: the other people on the plan cannot see them. ` +
        `Recording time and answers come off the shared plan.\n\nThe invitation is valid for ${INVITE_DAYS} days.`,
    });
    return { id, email, expiresAt: expires };
  }

  /** The invited person, signed in with the invited email, accepts. */
  async accept(userId, token) {
    const user = await this.user(userId);
    const now = this.clock();
    const [invite] = await this.db.query('SELECT * FROM invites WHERE token_hash = $1', [hash(String(token || ''))]);
    if (!invite || invite.accepted_at || invite.expires_at <= now) throw new AuthError(400, 'Invalid or expired invitation: ask for a new one.');
    if (invite.email !== user.email) {
      throw new AuthError(403, `This invitation is for ${invite.email}: sign in with that email to accept it.`);
    }
    if (invite.owner_id === user.id) throw new AuthError(400, 'You cannot accept your own invitation.');
    const [{ linked }] = await this.db.query('SELECT COUNT(*) AS linked FROM users WHERE owner_id = $1', [user.id]);
    if (linked > 0) throw new AuthError(409, 'People are already linked to your plan: remove them first.');
    const [ownSub] = await this.db.query(
      "SELECT id FROM subscriptions WHERE user_id = $1 AND status = 'active' AND period_end > $2",
      [user.id, now],
    );
    if (ownSub) throw new AuthError(409, 'You already have your own subscription: cancel it before using a shared plan.');
    await this.db.transaction(async (q) => {
      await q.query('UPDATE users SET owner_id = $1 WHERE id = $2', [invite.owner_id, user.id]);
      await q.query('UPDATE invites SET accepted_at = $1, accepted_by = $2 WHERE id = $3', [now, user.id, invite.id]);
    });
    const [owner] = await this.db.query('SELECT email FROM users WHERE id = $1', [invite.owner_id]);
    return { owner: { email: owner.email } };
  }

  /** For the owner: linked accounts with what each used this billing period, and pending invites. For a linked account: the owner. */
  async overview(userId) {
    const user = await this.user(userId);
    const now = this.clock();
    if (user.owner_id) {
      const [owner] = await this.db.query('SELECT email FROM users WHERE id = $1', [user.owner_id]);
      return { role: 'member', owner: { email: owner.email } };
    }
    const balance = await getBalance(this.db, userId, now);
    const since = balance.plan ? balance.plan.periodStart : new Date(0);
    const members = await this.db.query(
      `SELECT u.id, u.email,
              COALESCE(SUM(g.amount) FILTER (WHERE g.kind = 'seconds'), 0)::int AS seconds,
              COALESCE(SUM(g.amount) FILTER (WHERE g.kind = 'answers'), 0)::int AS answers
         FROM users u
         LEFT JOIN usage g ON g.user_id = $1 AND g.used_by = u.id AND g.at >= $2
        WHERE u.owner_id = $1 OR u.id = $1
        GROUP BY u.id, u.email
        ORDER BY (u.id = $1) DESC, u.email`,
      [userId, since],
    );
    const invites = await this.db.query(
      'SELECT id, email, expires_at FROM invites WHERE owner_id = $1 AND accepted_at IS NULL AND expires_at > $2 ORDER BY created_at',
      [userId, now],
    );
    return {
      role: 'owner',
      maxLinked: await linkedLimit(this.db, userId, now),
      usageSince: since,
      people: members.map((m) => ({ id: m.id, email: m.email, owner: m.id === userId, used: { seconds: m.seconds, answers: m.answers } })),
      invites: invites.map((i) => ({ id: i.id, email: i.email, expiresAt: i.expires_at })),
    };
  }

  async revokeInvite(ownerId, inviteId) {
    await this.db.query('DELETE FROM invites WHERE id = $1 AND owner_id = $2 AND accepted_at IS NULL', [inviteId, ownerId]);
  }

  /** The owner removes a linked account: it keeps its sessions, but no longer uses the plan. */
  async remove(ownerId, memberId) {
    const rows = await this.db.query('UPDATE users SET owner_id = NULL WHERE id = $1 AND owner_id = $2 RETURNING id', [memberId, ownerId]);
    if (!rows.length) throw new AuthError(404, 'Linked account not found.');
  }

  /** A linked account leaves the shared plan. */
  async leave(userId) {
    const user = await this.user(userId);
    if (!user.owner_id) throw new AuthError(400, 'You are not linked to a shared plan.');
    await this.db.query('UPDATE users SET owner_id = NULL WHERE id = $1', [userId]);
  }
}
