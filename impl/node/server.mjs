// billing, implemented from the knowledge in ../../billing/knowledge.
//
// No dependencies: node:sqlite and node:http. ADR-001 covers the choice and its
// discomfort, which is that node:sqlite is experimental and this system argues
// about durability.

import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { migrate, version } from './migrations.mjs'

const DB_PATH = process.env.BILLING_DB ?? ':memory:'
const db = new DatabaseSync(DB_PATH)
migrate(db)

const now = () => new Date().toISOString()
const q = (sql) => db.prepare(sql)

// ------------------------------------------------------------- projections

function planOf(planId) {
  return q('SELECT * FROM plan WHERE id = ?').get(planId) ?? null
}

/**
 * BR-004: the price is the plan's price, read now. There is no stored copy, so
 * this join is the only place a subscription's cost comes from.
 */
function subscriptionView(row) {
  if (!row) return null
  const plan = planOf(row.plan_id)
  return {
    id: row.id,
    subscriber_id: row.subscriber_id,
    plan_code: plan?.code ?? null,
    status: row.status,
    started_at: row.started_at,
    ended_at: row.ended_at ?? null,
    monthly_price_minor: plan?.monthly_price_minor ?? null,
    currency: plan?.currency ?? null,
  }
}

function subscriberView(row) {
  if (!row) return null
  const active = q(`SELECT * FROM subscription WHERE subscriber_id = ? AND status = 'active'`).get(row.id)
  const methods = q('SELECT * FROM payment_method WHERE subscriber_id = ? ORDER BY added_at, id').all(row.id)
  return {
    id: row.id,
    // Null is a real state, not a missing value. MIG-001 produces it for any
    // name that had no space in it.
    given_name: row.given_name ?? null,
    family_name: row.family_name,
    email: row.email,
    status: row.status,
    created_at: row.created_at,
    subscription: subscriptionView(active),
    payment_methods: methods.map((m) => ({
      id: m.id,
      last4: m.last4,
      is_default: Boolean(m.is_default),
      added_at: m.added_at,
    })),
  }
}

// ---------------------------------------------------------------- handlers

const routes = [
  ['GET', /^\/health$/, () => [200, { ok: true, schema_version: version(db) }]],

  ['POST', /^\/subscribers$/, (_m, body) => {
    if (!body?.family_name || !body?.email) return [400, { error: 'family_name and email are required' }]
    // BR-001: case-insensitive comparison, stored as given. The unique index is
    // on lower(email), so this check and the constraint agree by construction.
    const clash = q('SELECT id FROM subscriber WHERE lower(email) = lower(?)').get(body.email)
    if (clash) return [409, { error: 'email already belongs to a subscriber' }]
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
    // BR-003: one operation, and idempotent. Running it on an already cancelled
    // subscriber changes nothing and still succeeds.
    q(`UPDATE subscription SET status = 'ended', ended_at = ? WHERE subscriber_id = ? AND status = 'active'`)
      .run(now(), row.id)
    q(`UPDATE subscriber SET status = 'cancelled' WHERE id = ?`).run(row.id)
    return [200, subscriberView(q('SELECT * FROM subscriber WHERE id = ?').get(row.id))]
  }],

  ['POST', /^\/subscribers\/([^/]+)\/payment-methods$/, (m, body) => {
    const row = q('SELECT * FROM subscriber WHERE id = ?').get(m[1])
    if (!row) return [404, { error: 'no such subscriber' }]
    if (!/^[0-9]{4}$/.test(String(body?.last4 ?? ''))) return [400, { error: 'last4 must be four digits' }]
    const existing = q('SELECT count(*) AS n FROM payment_method WHERE subscriber_id = ?').get(row.id).n
    // BR-005: the first is the default; a later one only takes it if asked.
    const makeDefault = existing === 0 || body.make_default === true
    if (makeDefault) q('UPDATE payment_method SET is_default = 0 WHERE subscriber_id = ?').run(row.id)
    const id = randomUUID()
    q('INSERT INTO payment_method VALUES (?, ?, ?, ?, ?)').run(id, row.id, body.last4, makeDefault ? 1 : 0, now())
    const created = q('SELECT * FROM payment_method WHERE id = ?').get(id)
    return [201, { id: created.id, last4: created.last4, is_default: Boolean(created.is_default), added_at: created.added_at }]
  }],

  ['DELETE', /^\/payment-methods\/([^/]+)$/, (m) => {
    const row = q('SELECT * FROM payment_method WHERE id = ?').get(m[1])
    if (!row) return [404, { error: 'no such payment method' }]
    q('DELETE FROM payment_method WHERE id = ?').run(row.id)
    // BR-005: removing the default promotes the most recently added of the rest,
    // so the invariant survives without the caller having to think about it.
    if (row.is_default) {
      const next = q('SELECT id FROM payment_method WHERE subscriber_id = ? ORDER BY added_at DESC, id DESC LIMIT 1')
        .get(row.subscriber_id)
      if (next) q('UPDATE payment_method SET is_default = 1 WHERE id = ?').run(next.id)
    }
    return [204, null]
  }],

  ['GET', /^\/plans$/, () => [200, q('SELECT * FROM plan ORDER BY code').all()]],

  ['POST', /^\/plans$/, (_m, body) => {
    const { code, name, monthly_price_minor: price, currency } = body ?? {}
    if (!code || !name || !Number.isInteger(price) || price < 0) return [400, { error: 'code, name and a non-negative integer price are required' }]
    if (!['GBP', 'USD', 'EUR'].includes(currency)) return [400, { error: 'currency must be GBP, USD or EUR' }]
    const existing = q('SELECT id FROM plan WHERE code = ?').get(code)
    if (existing) {
      // Recreating a plan updates its price, which is what makes BR-004
      // observable: every subscription on it reports the new number at once.
      q('UPDATE plan SET name = ?, monthly_price_minor = ?, currency = ? WHERE id = ?')
        .run(name, price, currency, existing.id)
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
    // BR-002.
    const active = q(`SELECT id FROM subscription WHERE subscriber_id = ? AND status = 'active'`).get(sub.id)
    if (active) return [409, { error: 'subscriber already has an active subscription' }]
    const id = randomUUID()
    q(`INSERT INTO subscription (id, subscriber_id, plan_id, status, started_at) VALUES (?, ?, ?, 'active', ?)`)
      .run(id, sub.id, plan.id, now())
    return [201, subscriptionView(q('SELECT * FROM subscription WHERE id = ?').get(id))]
  }],

  ['POST', /^\/subscriptions\/([^/]+)\/end$/, (m) => {
    const row = q('SELECT * FROM subscription WHERE id = ?').get(m[1])
    if (!row) return [404, { error: 'no such subscription' }]
    if (row.status === 'active') q(`UPDATE subscription SET status = 'ended', ended_at = ? WHERE id = ?`).run(now(), row.id)
    return [200, subscriptionView(q('SELECT * FROM subscription WHERE id = ?').get(row.id))]
  }],
]

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/'
    let body = null
    if (raw) {
      try {
        body = JSON.parse(raw)
      } catch {
        return send(res, 400, { error: 'body is not valid JSON' })
      }
    }
    for (const [method, pattern, handler] of routes) {
      const m = pattern.exec(path)
      if (!m) continue
      if (req.method !== method) continue
      try {
        const [status, payload] = handler(m, body)
        return send(res, status, payload)
      } catch (e) {
        return send(res, 500, { error: e.message })
      }
    }
    send(res, 404, { error: 'no such route' })
  })
})

const port = Number(process.env.PORT ?? 8099)
server.listen(port, '127.0.0.1', () => console.log(`billing on ${port}, schema version ${version(db)}`))

function send(res, status, payload) {
  if (payload === null) return void res.writeHead(status).end()
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}
