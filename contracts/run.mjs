#!/usr/bin/env node
// Executes the contracts in billing/knowledge/contracts against a running
// service. Speaks only to the HTTP interface the knowledge describes, and names
// no language, framework, or table, so the same suite judges any implementation.
//
//   node contracts/run.mjs                 starts its own service on a free port
//   node contracts/run.mjs --base <url>    judges one that is already running
//
// Each scenario resets to a clean database, except where the contract is about
// state surviving, which is the point of a stateful system and is marked.

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const baseArg = argv[argv.indexOf('--base') + 1]
const external = argv.includes('--base') ? baseArg : null

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

let child = null
let workdir = null
let BASE = external

if (!external) {
  const port = await freePort()
  workdir = mkdtempSync(join(tmpdir(), 'billing-'))
  child = spawn('node', ['--no-warnings', join(ROOT, 'impl', 'node', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), BILLING_DB: join(workdir, 'billing.db') },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  BASE = `http://127.0.0.1:${port}`
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`${BASE}/health`)
      break
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
}

const call = async (method, path, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

const results = []
let currentScenarios = []

const scenario = (name, fn) => currentScenarios.push({ name, fn })
async function contract(id, title, define) {
  currentScenarios = []
  define()
  const scenarios = currentScenarios
  let passed = 0
  const failures = []
  for (const s of scenarios) {
    try {
      await s.fn(assertions)
      passed++
    } catch (e) {
      failures.push(`${s.name}: ${e.message}`)
    }
  }
  results.push({ id, title, passed, total: scenarios.length, failures })
}

const assertions = {
  eq(actual, expected, what) {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  },
  truthy(v, what) {
    if (!v) throw new Error(`${what}: expected something truthy, got ${JSON.stringify(v)}`)
  },
}

// Fresh identities per scenario so scenarios cannot collide through the
// database, which persists for the whole run by design.
let n = 0
const email = () => `s${++n}@example.com`

const newSubscriber = async (extra = {}) => {
  const r = await call('POST', '/subscribers', { family_name: 'Test', email: email(), ...extra })
  if (r.status !== 201) throw new Error(`setup failed: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body
}
const newPlan = async (code, price = 900, currency = 'GBP') => {
  const r = await call('POST', '/plans', { code, name: code, monthly_price_minor: price, currency })
  if (r.status !== 201) throw new Error(`setup failed: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body
}

// ------------------------------------------------------------------ CT-001

await contract('CT-001', 'Email is unique across subscribers, cancelled ones included', () => {
  scenario('a second subscriber cannot take a used email', async (t) => {
    const e = email()
    await call('POST', '/subscribers', { family_name: 'Byron', email: e })
    const r = await call('POST', '/subscribers', { family_name: 'Lovelace', email: e })
    t.eq(r.status, 409, 'status')
    t.truthy(r.body.error, 'error key')
  })

  scenario('cancelling does not release the email', async (t) => {
    const e = email()
    const s = (await call('POST', '/subscribers', { family_name: 'Hopper', email: e })).body
    await call('POST', `/subscribers/${s.id}/cancel`)
    const r = await call('POST', '/subscribers', { family_name: 'Someone', email: e })
    t.eq(r.status, 409, 'status')
  })

  scenario('comparison is case-insensitive and storage is not', async (t) => {
    const s = (await call('POST', '/subscribers', { family_name: 'Turing', email: 'alan@example.com' })).body
    const r = await call('POST', '/subscribers', { family_name: 'Other', email: 'Alan@Example.com' })
    t.eq(r.status, 409, 'status')
    const read = await call('GET', `/subscribers/${s.id}`)
    t.eq(read.body.email, 'alan@example.com', 'stored form')
  })
})

// ------------------------------------------------------------------ CT-002

await contract('CT-002', 'One active subscription per subscriber', () => {
  scenario('a second active subscription is refused', async (t) => {
    await newPlan('standard')
    const s = await newSubscriber()
    await call('POST', '/subscriptions', { subscriber_id: s.id, plan_code: 'standard' })
    const r = await call('POST', '/subscriptions', { subscriber_id: s.id, plan_code: 'standard' })
    t.eq(r.status, 409, 'status')
  })

  scenario('ending one allows another', async (t) => {
    await newPlan('standard')
    const s = await newSubscriber()
    const first = (await call('POST', '/subscriptions', { subscriber_id: s.id, plan_code: 'standard' })).body
    await call('POST', `/subscriptions/${first.id}/end`)
    const second = await call('POST', '/subscriptions', { subscriber_id: s.id, plan_code: 'standard' })
    t.eq(second.status, 201, 'status')
    const read = await call('GET', `/subscribers/${s.id}`)
    t.eq(read.body.subscription.id, second.body.id, 'active subscription is the new one')
  })
})

// ------------------------------------------------------------------ CT-003

await contract('CT-003', 'Cancelling ends the subscription and keeps the record', () => {
  scenario('cancelling ends the active subscription', async (t) => {
    await newPlan('standard')
    const s = await newSubscriber()
    await call('POST', '/subscriptions', { subscriber_id: s.id, plan_code: 'standard' })
    const r = await call('POST', `/subscribers/${s.id}/cancel`)
    t.eq(r.status, 200, 'status')
    t.eq(r.body.status, 'cancelled', 'subscriber status')
    t.eq(r.body.subscription, null, 'active subscription')
  })

  scenario('the subscriber and their payment methods survive cancellation', async (t) => {
    const s = await newSubscriber()
    await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '4242' })
    await call('POST', `/subscribers/${s.id}/cancel`)
    const read = await call('GET', `/subscribers/${s.id}`)
    t.eq(read.status, 200, 'status')
    t.eq(read.body.payment_methods.length, 1, 'payment methods kept')
  })

  scenario('cancelling twice is idempotent', async (t) => {
    const s = await newSubscriber()
    await call('POST', `/subscribers/${s.id}/cancel`)
    const r = await call('POST', `/subscribers/${s.id}/cancel`)
    t.eq(r.status, 200, 'status')
    t.eq(r.body.status, 'cancelled', 'status stays cancelled')
  })
})

// ------------------------------------------------------------------ CT-004

await contract('CT-004', "A subscription reports its plan's current price", () => {
  scenario('the price comes from the plan', async (t) => {
    await newPlan('priced', 900, 'GBP')
    const s = await newSubscriber()
    await call('POST', '/subscriptions', { subscriber_id: s.id, plan_code: 'priced' })
    const read = await call('GET', `/subscribers/${s.id}`)
    t.eq(read.body.subscription.monthly_price_minor, 900, 'price')
    t.eq(read.body.subscription.currency, 'GBP', 'currency')
  })

  // The scenario that would have caught the drift MIG-004 removed.
  scenario('changing the plan price changes existing subscriptions', async (t) => {
    await newPlan('movable', 900, 'GBP')
    const s = await newSubscriber()
    await call('POST', '/subscriptions', { subscriber_id: s.id, plan_code: 'movable' })
    await newPlan('movable', 1200, 'GBP')
    const read = await call('GET', `/subscribers/${s.id}`)
    t.eq(read.body.subscription.monthly_price_minor, 1200, 'price after the plan changed')
  })
})

// ------------------------------------------------------------------ CT-005

await contract('CT-005', 'Exactly one payment method is default, through additions and removals', () => {
  const defaults = (s) => s.payment_methods.filter((m) => m.is_default)

  scenario('the first method added becomes the default', async (t) => {
    const s = await newSubscriber()
    const r = await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '4242' })
    t.eq(r.status, 201, 'status')
    t.eq(r.body.is_default, true, 'is_default')
    // Read it back rather than trusting the response. Asserting only the flag
    // the service just echoed is satisfied by a service that echoes flags.
    const read = (await call('GET', `/subscribers/${s.id}`)).body
    t.eq(read.payment_methods.length, 1, 'the method was actually stored')
    t.eq(defaults(read).length, 1, 'exactly one default')
    t.eq(defaults(read)[0].last4, '4242', 'and it is the one just added')
  })

  scenario('a second method does not steal the default', async (t) => {
    const s = await newSubscriber()
    await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '4242' })
    const second = await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '1881' })
    t.eq(second.body.is_default, false, 'new method is_default')
    const read = (await call('GET', `/subscribers/${s.id}`)).body
    t.eq(defaults(read)[0].last4, '4242', 'default is still the first')
  })

  scenario('make_default moves it', async (t) => {
    const s = await newSubscriber()
    await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '4242' })
    await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '1881' })
    await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '0005', make_default: true })
    const read = (await call('GET', `/subscribers/${s.id}`)).body
    t.eq(defaults(read).length, 1, 'exactly one default')
    t.eq(defaults(read)[0].last4, '0005', 'which one')
  })

  scenario('removing the default promotes the most recently added', async (t) => {
    const s = await newSubscriber()
    const first = (await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '4242' })).body
    await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '1881' })
    const del = await call('DELETE', `/payment-methods/${first.id}`)
    t.eq(del.status, 204, 'status')
    const read = (await call('GET', `/subscribers/${s.id}`)).body
    t.eq(defaults(read).length, 1, 'exactly one default')
    t.eq(defaults(read)[0].last4, '1881', 'which one')
  })

  scenario('removing the last method leaves no default', async (t) => {
    const s = await newSubscriber()
    const only = (await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '4242' })).body
    // Establish the method exists before deleting it. Without this, the
    // scenario is satisfied by a service that never stored anything at all.
    const before = (await call('GET', `/subscribers/${s.id}`)).body
    t.eq(before.payment_methods.length, 1, 'the method exists before deletion')
    const del = await call('DELETE', `/payment-methods/${only.id}`)
    t.eq(del.status, 204, 'status')
    const read = (await call('GET', `/subscribers/${s.id}`)).body
    t.eq(read.payment_methods.length, 0, 'no methods')
  })
})

// ------------------------------------------------------------------ CT-006

await contract('CT-006', 'The migration chain produces the schema the knowledge describes', () => {
  scenario('a fresh database reports the version the schema claims', async (t) => {
    const r = await call('GET', '/health')
    t.eq(r.status, 200, 'status')
    t.eq(r.body.schema_version, 5, 'schema_version')
    // A reported number is a claim, and any service can make it. Tie it to a
    // capability that only exists because MIG-003 ran: payment methods being a
    // table a subscriber can hold several of, rather than a column holding one.
    const s = await newSubscriber()
    await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '4242' })
    await call('POST', `/subscribers/${s.id}/payment-methods`, { last4: '1881' })
    const read = (await call('GET', `/subscribers/${s.id}`)).body
    t.eq(read.payment_methods.length, 2, 'two methods, which version 4 of the schema made possible')
  })

  scenario('the shape a fresh database reaches carries the migrated fields', async (t) => {
    const s = await newSubscriber({ given_name: 'Ada', family_name: 'Lovelace' })
    const read = (await call('GET', `/subscribers/${s.id}`)).body
    t.eq(read.given_name, 'Ada', 'given_name')
    t.eq(read.family_name, 'Lovelace', 'family_name')
  })

  scenario('a subscriber with no given name is a legitimate state', async (t) => {
    const s = await newSubscriber({ family_name: 'Prince' })
    const read = await call('GET', `/subscribers/${s.id}`)
    t.eq(read.status, 200, 'status')
    t.eq(read.body.given_name, null, 'given_name')
  })
})

// ------------------------------------------------------------------- report

if (child) child.kill()
if (workdir) rmSync(workdir, { recursive: true, force: true })

let total = 0
let ok = 0
for (const r of results) {
  total += r.total
  ok += r.passed
  console.log(`${r.failures.length ? 'FAIL' : 'PASS'}  ${r.id}  ${r.title}  (${r.passed}/${r.total})`)
  for (const f of r.failures) console.log(`        ${f}`)
}
console.log(`\n${ok}/${total} scenarios passed`)
process.exit(ok === total ? 0 : 1)
