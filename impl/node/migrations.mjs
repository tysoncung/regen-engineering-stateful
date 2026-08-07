// The migration chain, executable.
//
// ADR-001: a fresh database is built by running these in order against an empty
// version 1 schema, exactly as a database with real rows in it did. There is no
// CREATE-version-5 script, because a script and a chain drift, and the drift is
// only ever discovered on somebody else's database.
//
// Each step here corresponds to a MIG- item in the knowledge tree. The knowledge
// records what changed and why; this records how. Where they disagree, the
// knowledge is right and this is a bug.

/** Version 1. The shape before anything happened to it. */
export const V1 = `
  CREATE TABLE subscriber (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    email       TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'active',
    created_at  TEXT NOT NULL,
    card_last4  TEXT
  );
  CREATE UNIQUE INDEX subscriber_email ON subscriber (lower(email));

  CREATE TABLE plan (
    id                  TEXT PRIMARY KEY,
    code                TEXT NOT NULL UNIQUE,
    name                TEXT NOT NULL,
    monthly_price_minor INTEGER NOT NULL
  );

  CREATE TABLE subscription (
    id            TEXT PRIMARY KEY,
    subscriber_id TEXT NOT NULL REFERENCES subscriber(id) ON DELETE RESTRICT,
    plan_id       TEXT NOT NULL REFERENCES plan(id) ON DELETE RESTRICT,
    status        TEXT NOT NULL,
    price_minor   INTEGER NOT NULL,
    started_at    TEXT NOT NULL,
    ended_at      TEXT
  );
`

export const MIGRATIONS = [
  {
    id: 'MIG-001',
    from: 1,
    to: 2,
    // SQLite cannot drop a column from a table with an index on it in all
    // versions, and rebuilding is the portable path anyway. The rebuild is what
    // makes this irreversible in practice as well as in principle: the old
    // table is gone by the end of the statement.
    run(db) {
      db.exec(`
        ALTER TABLE subscriber ADD COLUMN given_name TEXT;
        ALTER TABLE subscriber ADD COLUMN family_name TEXT;
      `)
      // The backfill rule, from MIG-001: split on the LAST space. A name with no
      // space goes entirely to family_name, leaving given_name null, because
      // addressing someone by too much of their name is a smaller failure than
      // addressing them by the wrong part of it.
      for (const row of db.prepare('SELECT id, name FROM subscriber').all()) {
        const name = String(row.name).trim()
        const cut = name.lastIndexOf(' ')
        const given = cut === -1 ? null : name.slice(0, cut).trim() || null
        const family = cut === -1 ? name : name.slice(cut + 1).trim()
        db.prepare('UPDATE subscriber SET given_name = ?, family_name = ? WHERE id = ?').run(given, family, row.id)
      }
      rebuildSubscriber(db, { withName: false, withCard: true })
    },
  },

  {
    id: 'MIG-002',
    from: 2,
    to: 3,
    run(db) {
      // Added with a default so existing rows are valid the instant the column
      // exists, then the default is dropped by the rebuild so future inserts
      // must say what they mean. GBP is recovered rather than guessed: no other
      // currency had ever been accepted anywhere in the system.
      db.exec(`ALTER TABLE plan ADD COLUMN currency TEXT NOT NULL DEFAULT 'GBP'`)
      db.exec(`
        CREATE TABLE plan_new (
          id                  TEXT PRIMARY KEY,
          code                TEXT NOT NULL UNIQUE,
          name                TEXT NOT NULL,
          monthly_price_minor INTEGER NOT NULL,
          currency            TEXT NOT NULL
        );
        INSERT INTO plan_new SELECT id, code, name, monthly_price_minor, currency FROM plan;
        DROP TABLE plan;
        ALTER TABLE plan_new RENAME TO plan;
      `)
    },
  },

  {
    id: 'MIG-003',
    from: 3,
    to: 4,
    run(db) {
      db.exec(`
        CREATE TABLE payment_method (
          id            TEXT PRIMARY KEY,
          subscriber_id TEXT NOT NULL REFERENCES subscriber(id) ON DELETE CASCADE,
          last4         TEXT NOT NULL,
          is_default    INTEGER NOT NULL,
          added_at      TEXT NOT NULL
        );
      `)
      // added_at is the subscriber's created_at, which is an inference and not
      // an observation. MIG-003 says so; nothing in the rows themselves does.
      const rows = db.prepare('SELECT id, card_last4, created_at FROM subscriber WHERE card_last4 IS NOT NULL').all()
      for (const row of rows) {
        db.prepare('INSERT INTO payment_method VALUES (?, ?, ?, 1, ?)').run(
          `pm_${row.id}`, row.id, row.card_last4, row.created_at,
        )
      }
      rebuildSubscriber(db, { withName: false, withCard: false })
    },
  },

  {
    id: 'MIG-004',
    from: 4,
    to: 5,
    run(db) {
      // The information in price_minor is destroyed here and cannot be
      // recovered. That is the cost MIG-004 accepts, stated there in full.
      db.exec(`
        CREATE TABLE subscription_new (
          id            TEXT PRIMARY KEY,
          subscriber_id TEXT NOT NULL REFERENCES subscriber(id) ON DELETE RESTRICT,
          plan_id       TEXT NOT NULL REFERENCES plan(id) ON DELETE RESTRICT,
          status        TEXT NOT NULL,
          started_at    TEXT NOT NULL,
          ended_at      TEXT
        );
        INSERT INTO subscription_new
          SELECT id, subscriber_id, plan_id, status, started_at, ended_at FROM subscription;
        DROP TABLE subscription;
        ALTER TABLE subscription_new RENAME TO subscription;
      `)
    },
  },
]

/** Rebuild subscriber without the columns a migration has retired. */
function rebuildSubscriber(db, { withName, withCard }) {
  const cols = ['id', 'given_name', 'family_name', 'email', 'status', 'created_at']
  if (withName) cols.splice(1, 0, 'name')
  if (withCard) cols.push('card_last4')
  const defs = {
    id: 'id TEXT PRIMARY KEY',
    name: 'name TEXT NOT NULL',
    given_name: 'given_name TEXT',
    family_name: 'family_name TEXT NOT NULL',
    email: 'email TEXT NOT NULL',
    status: "status TEXT NOT NULL DEFAULT 'active'",
    created_at: 'created_at TEXT NOT NULL',
    card_last4: 'card_last4 TEXT',
  }
  db.exec(`
    CREATE TABLE subscriber_new (${cols.map((c) => defs[c]).join(', ')});
    INSERT INTO subscriber_new SELECT ${cols.join(', ')} FROM subscriber;
    DROP TABLE subscriber;
    ALTER TABLE subscriber_new RENAME TO subscriber;
    CREATE UNIQUE INDEX subscriber_email ON subscriber (lower(email));
  `)
}

/**
 * Bring a database to the current version, from wherever it is.
 * Records every step, so the database itself carries its own history.
 */
export function migrate(db) {
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migration (
    id TEXT PRIMARY KEY, applied_to INTEGER NOT NULL, applied_at TEXT NOT NULL
  )`)

  const applied = new Set(db.prepare('SELECT id FROM schema_migration').all().map((r) => r.id))
  const started = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='subscriber'`).get().n

  if (!started) db.exec(V1)

  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue
    m.run(db)
    db.prepare('INSERT INTO schema_migration VALUES (?, ?, ?)').run(m.id, m.to, new Date().toISOString())
  }

  return version(db)
}

/** The version the database is actually at, read from its own record. */
export function version(db) {
  const row = db.prepare('SELECT max(applied_to) AS v FROM schema_migration').get()
  return row?.v ?? 1
}
