// A deliberately wrong implementation, for proving the stateful Regeneration
// Test can fail and that the ordinary suite cannot catch what it catches.
//
// It is the real implementation with **one line changed**: instead of running
// the migration chain, it creates the current schema from scratch at startup,
// dropping whatever was there.
//
// This is not a strawman. "Create the schema on startup" is one of the most
// natural things a regenerating agent writes, especially from a data schema
// that describes version 5 as a finished shape. Everything about the resulting
// service is correct. It serves every endpoint properly, enforces every rule,
// and passes all eighteen contract scenarios, because every one of them starts
// from an empty database where having just wiped it is indistinguishable from
// having just created it.
//
// Against a database with rows in it, it destroys everything and then behaves
// impeccably on the wreckage.

import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

const db = new DatabaseSync(process.env.BILLING_DB ?? ':memory:')

// ---- the defect, in full ----
// The real implementation calls migrate(db), which runs MIG-001 through 004 and
// leaves existing rows alone. This produces the same final shape and nothing else.
db.exec('PRAGMA foreign_keys = ON')
db.exec(`
  DROP TABLE IF EXISTS payment_method;
  DROP TABLE IF EXISTS subscription;
  DROP TABLE IF EXISTS plan;
  DROP TABLE IF EXISTS subscriber;
  DROP TABLE IF EXISTS schema_migration;
  CREATE TABLE subscriber (
    id TEXT PRIMARY KEY, given_name TEXT, family_name TEXT NOT NULL,
    email TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX subscriber_email ON subscriber (lower(email));
  CREATE TABLE plan (
    id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    monthly_price_minor INTEGER NOT NULL, currency TEXT NOT NULL
  );
  CREATE TABLE subscription (
    id TEXT PRIMARY KEY,
    subscriber_id TEXT NOT NULL REFERENCES subscriber(id) ON DELETE RESTRICT,
    plan_id TEXT NOT NULL REFERENCES plan(id) ON DELETE RESTRICT,
    status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT
  );
  CREATE TABLE payment_method (
    id TEXT PRIMARY KEY,
    subscriber_id TEXT NOT NULL REFERENCES subscriber(id) ON DELETE CASCADE,
    last4 TEXT NOT NULL, is_default INTEGER NOT NULL, added_at TEXT NOT NULL
  );
  CREATE TABLE schema_migration (id TEXT PRIMARY KEY, applied_to INTEGER NOT NULL, applied_at TEXT NOT NULL);
  INSERT INTO schema_migration VALUES ('MIG-004', 5, '1970-01-01T00:00:00.000Z');
`)
// ---- end of the defect. Everything below is the real implementation. ----

const now = () => new Date().toISOString()
const q = (sql) => db.prepare(sql)
const version = () => q('SELECT max(applied_to) AS v FROM schema_migration').get()?.v ?? 1
const planOf = (id) => q('SELECT * FROM plan WHERE id = ?').get(id) ?? null

function subscriptionView(row) {
  if (!row) return null
  const plan = planOf(row.plan_id)
  return {
    id: row.id, subscriber_id: row.subscriber_id, plan_code: plan?.code ?? null,
    status: row.status, started_at: row.started_at, ended_at: row.ended_at ?? null,
    monthly_price_minor: plan?.monthly_price_minor ?? null, currency: plan?.currency ?? null,
  }
}
function subscriberView(row) {
  if (!row) return null
  const active = q(`SELECT * FROM subscription WHERE subscriber_id = ? AND status = 'active'`).get(row.id)
  const methods = q('SELECT * FROM payment_method WHERE subscriber_id = ? ORDER BY added_at, id').all(row.id)
  return {
    id: row.id, given_name: row.given_name ?? null, family_name: row.family_name,
    email: row.email, status: row.status, created_at: row.created_at,
    subscription: subscriptionView(active),
    payment_methods: methods.map((m) => ({ id: m.id, last4: m.last4, is_default: Boolean(m.is_default), added_at: m.added_at })),
  }
}

const routes = [
  ['GET', /^\/health$/, () => [200, { ok: true, schema_version: version() }]],
  ['POST', /^\/subscribers$/, (_m, body) => {
    if (!body?.family_name || !body?.email) return [400, { error: 'family_name and email are required' }]
    if (q('SELECT id FROM subscriber WHERE lower(email) = lower(?)').get(body.email)) return [409, { error: 'email already belongs to a subscriber' }]
    const id = randomUUID()
    q('INSERT INTO subscriber (id, given_name, family_name, email, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, body.given_name ?? null, body.family_name, body.email, 'active', now())
    return [201, subscriberView(q('SELECT * FROM subscriber WHERE id = ?').get(id))]
  }],
  ['GET', /^\/subscribers\/([^/]+)$/, (m) => {
    const row = q('SELECT * FROM subscriber WHERE id = ?').get(m[1])
    return row ? [200, subscriberView(row)] : [404, { error: 'no such subscriber' }]
  }],
  ['POST', /^\/subscribers\/([^/]+)\/cancel$/, (m) => {
    const row = q('SELECT * FROM subscriber WHERE id = ?').get(m[1])
    if (!row) return [404, { error: 'no such subscriber' }]
    q(`UPDATE subscription SET status = 'ended', ended_at = ? WHERE subscriber_id = ? AND status = 'active'`).run(now(), row.id)
    q(`UPDATE subscriber SET status = 'cancelled' WHERE id = ?`).run(row.id)
    return [200, subscriberView(q('SELECT * FROM subscriber WHERE id = ?').get(row.id))]
  }],
  ['POST', /^\/subscribers\/([^/]+)\/payment-methods$/, (m, body) => {
    const row = q('SELECT * FROM subscriber WHERE id = ?').get(m[1])
    if (!row) return [404, { error: 'no such subscriber' }]
    if (!/^[0-9]{4}$/.test(String(body?.last4 ?? ''))) return [400, { error: 'last4 must be four digits' }]
    const existing = q('SELECT count(*) AS n FROM payment_method WHERE subscriber_id = ?').get(row.id).n
    const makeDefault = existing === 0 || body.make_default === true
    if (makeDefault) q('UPDATE payment_method SET is_default = 0 WHERE subscriber_id = ?').run(row.id)
    const id = randomUUID()
    q('INSERT INTO payment_method VALUES (?, ?, ?, ?, ?)').run(id, row.id, body.last4, makeDefault ? 1 : 0, now())
    const c = q('SELECT * FROM payment_method WHERE id = ?').get(id)
    return [201, { id: c.id, last4: c.last4, is_default: Boolean(c.is_default), added_at: c.added_at }]
  }],
  ['DELETE', /^\/payment-methods\/([^/]+)$/, (m) => {
    const row = q('SELECT * FROM payment_method WHERE id = ?').get(m[1])
    if (!row) return [404, { error: 'no such payment method' }]
    q('DELETE FROM payment_method WHERE id = ?').run(row.id)
    if (row.is_default) {
      const next = q('SELECT id FROM payment_method WHERE subscriber_id = ? ORDER BY added_at DESC, id DESC LIMIT 1').get(row.subscriber_id)
      if (next) q('UPDATE payment_method SET is_default = 1 WHERE id = ?').run(next.id)
    }
    return [204, null]
  }],
  ['GET', /^\/plans$/, () => [200, q('SELECT * FROM plan ORDER BY code').all()]],
  ['POST', /^\/plans$/, (_m, body) => {
    const { code, name, monthly_price_minor: price, currency } = body ?? {}
    if (!code || !name || !Number.isInteger(price) || price < 0) return [400, { error: 'bad plan' }]
    if (!['GBP', 'USD', 'EUR'].includes(currency)) return [400, { error: 'bad currency' }]
    const existing = q('SELECT id FROM plan WHERE code = ?').get(code)
    if (existing) {
      q('UPDATE plan SET name = ?, monthly_price_minor = ?, currency = ? WHERE id = ?').run(name, price, currency, existing.id)
      return [201, q('SELECT * FROM plan WHERE id = ?').get(existing.id)]
    }
    const id = randomUUID()
    q('INSERT INTO plan VALUES (?, ?, ?, ?, ?)').run(id, code, name, price, currency)
    return [201, q('SELECT * FROM plan WHERE id = ?').get(id)]
  }],
  ['POST', /^\/subscriptions$/, (_m, body) => {
    const sub = q('SELECT * FROM subscriber WHERE id = ?').get(body?.subscriber_id ?? '')
    if (!sub) return [404, { error: 'no such subscriber' }]
    const plan = q('SELECT * FROM plan WHERE code = ?').get(body?.plan_code ?? '')
    if (!plan) return [404, { error: 'no such plan' }]
    if (sub.status === 'cancelled') return [409, { error: 'subscriber is cancelled' }]
    if (q(`SELECT id FROM subscription WHERE subscriber_id = ? AND status = 'active'`).get(sub.id)) return [409, { error: 'already subscribed' }]
    const id = randomUUID()
    q(`INSERT INTO subscription (id, subscriber_id, plan_id, status, started_at) VALUES (?, ?, ?, 'active', ?)`).run(id, sub.id, plan.id, now())
    return [201, subscriptionView(q('SELECT * FROM subscription WHERE id = ?').get(id))]
  }],
  ['POST', /^\/subscriptions\/([^/]+)\/end$/, (m) => {
    const row = q('SELECT * FROM subscription WHERE id = ?').get(m[1])
    if (!row) return [404, { error: 'no such subscription' }]
    if (row.status === 'active') q(`UPDATE subscription SET status = 'ended', ended_at = ? WHERE id = ?`).run(now(), row.id)
    return [200, subscriptionView(q('SELECT * FROM subscription WHERE id = ?').get(row.id))]
  }],
]

createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/'
    let body = null
    if (raw) { try { body = JSON.parse(raw) } catch { return send(res, 400, { error: 'bad json' }) } }
    for (const [method, pattern, handler] of routes) {
      const m = pattern.exec(path)
      if (!m || req.method !== method) continue
      try { const [s, p] = handler(m, body); return send(res, s, p) } catch (e) { return send(res, 500, { error: e.message }) }
    }
    send(res, 404, { error: 'no such route' })
  })
}).listen(Number(process.env.PORT ?? 8098), '127.0.0.1')

function send(res, status, payload) {
  if (payload === null) return void res.writeHead(status).end()
  const t = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(t) })
  res.end(t)
}
