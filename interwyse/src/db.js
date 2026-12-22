// The database: PostgreSQL. In production DATABASE_URL points to the server;
// without it (development, tests) an embedded PostgreSQL runs in-process
// (PGlite), in memory or in a folder.
//
// Both expose the same small interface:
//   query(sql, params) -> rows
//   transaction(fn)    -> fn receives { query } on one connection, in BEGIN/COMMIT
//   close()

const MIGRATIONS = [
  // 1: accounts, sign-in, plans, packs and usage
  `
  CREATE TABLE users (
    id text PRIMARY KEY,
    email text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL,
    trial_ends_at timestamptz NOT NULL
  );
  CREATE TABLE auth_codes (
    email text PRIMARY KEY,
    code_hash text NOT NULL,
    expires_at timestamptz NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    sent_at timestamptz[] NOT NULL DEFAULT '{}'
  );
  CREATE TABLE auth_tokens (
    token_hash text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL,
    last_used_at timestamptz NOT NULL
  );
  CREATE INDEX auth_tokens_user ON auth_tokens(user_id);
  CREATE TABLE subscriptions (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan text NOT NULL,
    provider text NOT NULL,
    external_id text,
    status text NOT NULL,
    period_start timestamptz NOT NULL,
    period_end timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (provider, external_id)
  );
  CREATE INDEX subscriptions_user ON subscriptions(user_id);
  CREATE TABLE packs (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    product text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('seconds', 'answers')),
    amount integer NOT NULL,
    remaining integer NOT NULL,
    purchased_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    provider text NOT NULL,
    external_id text,
    UNIQUE (provider, external_id)
  );
  CREATE INDEX packs_user ON packs(user_id);
  CREATE TABLE usage (
    id bigserial PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('seconds', 'answers')),
    amount integer NOT NULL,
    source text NOT NULL,
    ref text NOT NULL,
    at timestamptz NOT NULL
  );
  CREATE INDEX usage_user_source ON usage(user_id, source, ref, kind);
  `,
  // 2: devices and linked accounts sharing one paid plan
  `
  ALTER TABLE users ADD COLUMN owner_id text REFERENCES users(id) ON DELETE SET NULL;
  CREATE INDEX users_owner ON users(owner_id);
  ALTER TABLE auth_tokens ADD COLUMN device text NOT NULL DEFAULT 'Device';
  ALTER TABLE usage ADD COLUMN used_by text;
  UPDATE usage SET used_by = user_id;
  ALTER TABLE usage ALTER COLUMN used_by SET NOT NULL;
  CREATE INDEX usage_used_by ON usage(user_id, used_by, at);
  CREATE TABLE invites (
    id text PRIMARY KEY,
    owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    accepted_at timestamptz,
    accepted_by text REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE INDEX invites_owner ON invites(owner_id);
  `,
  // 3: sign in with Google and Apple
  `
  CREATE TABLE identities (
    provider text NOT NULL,
    subject text NOT NULL,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email text,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (provider, subject)
  );
  CREATE INDEX identities_user ON identities(user_id);
  `,
  // 4: packs with both hours and answers (one row per kind for the same purchase);
  //    the simultaneous-translation option chosen with the plan
  `
  ALTER TABLE packs DROP CONSTRAINT packs_provider_external_id_key;
  ALTER TABLE packs ADD CONSTRAINT packs_purchase_kind UNIQUE (provider, external_id, kind);
  ALTER TABLE users ADD COLUMN translation boolean NOT NULL DEFAULT false;
  `,
  // 5: sessions (private to the account that created them) and their transcript
  `
  CREATE TABLE sessions (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title text NOT NULL,
    languages text[] NOT NULL,
    speakers jsonb NOT NULL DEFAULT '[]',
    speaker_map jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id, updated_at DESC);
  CREATE TABLE blocks (
    id text PRIMARY KEY,
    session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq integer NOT NULL,
    speaker_id text,
    text text NOT NULL,
    t0 timestamptz NOT NULL,
    t1 timestamptz NOT NULL,
    lang text
  );
  CREATE INDEX blocks_session ON blocks(session_id, seq);
  `,
  // 6: one free trial per device (only a keyed hash of the device is kept)
  `
  CREATE TABLE trial_devices (
    device_hash text PRIMARY KEY,
    platform text NOT NULL,
    user_id text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL
  );
  ALTER TABLE users ADD COLUMN trial_denied text;
  `,
  // 7: sessions and transcripts are kept by the app on the user's device, not here
  `
  DROP TABLE blocks;
  DROP TABLE sessions;
  `,
  // 8: payments with Stripe (web and computer apps)
  `
  ALTER TABLE users ADD COLUMN stripe_customer_id text UNIQUE;
  `,
];

async function migrate(db) {
  await db.query('CREATE TABLE IF NOT EXISTS schema_version (version integer NOT NULL)');
  const rows = await db.query('SELECT version FROM schema_version');
  let version = rows[0]?.version ?? 0;
  if (!rows.length) await db.query('INSERT INTO schema_version (version) VALUES (0)');
  for (; version < MIGRATIONS.length; version += 1) {
    await db.transaction(async (tx) => {
      await tx.exec(MIGRATIONS[version]);
      await tx.query('UPDATE schema_version SET version = $1', [version + 1]);
    });
  }
}

/**
 * @param {{url?: string, dir?: string}} [opts] url: PostgreSQL connection string;
 *   dir: folder for the embedded database (in memory when missing)
 */
export async function openDatabase({ url, dir } = {}) {
  const db = url ? await openPostgres(url) : await openEmbedded(dir);
  await migrate(db);
  return db;
}

async function openPostgres(url) {
  const { default: pg } = await import('pg');
  // Counts and sums come back as numbers, not strings.
  pg.types.setTypeParser(20, (v) => Number(v));
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const wrap = (client) => ({
    query: async (sql, params) => (await client.query(sql, params)).rows,
    exec: async (sql) => {
      await client.query(sql);
    },
  });
  return {
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function openEmbedded(dir) {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = dir ? new PGlite(dir) : new PGlite();
  await pg.waitReady;
  const normalize = (rows) => rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])));
  const wrap = (q) => ({
    query: async (sql, params) => normalize((await q.query(sql, params)).rows),
    exec: async (sql) => {
      await q.exec(sql);
    },
  });
  // One connection: transactions run one at a time.
  let chain = Promise.resolve();
  return {
    ...wrap(pg),
    transaction(fn) {
      const run = chain.then(() => pg.transaction((tx) => fn(wrap(tx))));
      chain = run.catch(() => {});
      return run;
    },
    close: () => pg.close(),
  };
}
