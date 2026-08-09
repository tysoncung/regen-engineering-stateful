#!/usr/bin/env node
// The stateful Regeneration Test. REP-0005, section 4.
//
//   node contracts/stateful.mjs [--impl <path to a server entrypoint>]
//
// The ordinary Regeneration Test starts from an empty database every time, so it
// proves a regenerated implementation can *create* state and never that it can
// correctly *read* state the previous one wrote. The most dangerous regeneration
// defect is invisible to it.
//
// This one asks the harder question:
//
//   Populate a database with implementation A. Stop it. Point implementation B
//   at that same database, having never seen A's code. Do the contracts still
//   pass against rows B did not create?
//
// Run with no arguments and both A and B are the current implementation, which
// is a regression test rather than a regeneration test: it proves the harness
// works and that the service can restart against its own data.
//
// For a real Regeneration Test the two halves have to run at different times,
// because the implementation that populates the database is the one about to be
// deleted. So they split:
//
//   --populate <db>   run the fixture through the CURRENT implementation and
//                     leave the database behind. Do this before deleting it.
//   --judge <db>      start an implementation against that database and assert
//                     over rows it did not create. Do this after regenerating.
//
// Keep <db> outside the repository. The whole point is that it survives the
// implementation being deleted.
//
// The assertions below are deliberately about **pre-existing rows**. Anything a
// scenario creates for itself would pass on an empty database and belongs in
// run.mjs instead.

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const argv = process.argv.slice(2)
const implArg = argv.indexOf('--impl') === -1 ? null : resolve(argv[argv.indexOf('--impl') + 1])
const populateArg = argv.indexOf('--populate') === -1 ? null : resolve(argv[argv.indexOf('--populate') + 1])
const judgeArg = argv.indexOf('--judge') === -1 ? null : resolve(argv[argv.indexOf('--judge') + 1])

if (populateArg && judgeArg) {
  console.error('Pass --populate or --judge, not both. They are meant to run at different times.')
  process.exit(2)
}
const CURRENT = join(ROOT, 'impl', 'node', 'server.mjs')
const WRITER = CURRENT
const READER = implArg ?? CURRENT

if (implArg && !existsSync(READER)) {
  console.error(`No implementation at ${READER}`)
  process.exit(2)
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

// A caller-supplied database persists; a generated one is temporary. The
// distinction matters because the persisted case is the one that survives the
// implementation being deleted, which is the entire point.
const persisted = populateArg ?? judgeArg
const workdir = persisted ? dirname(persisted) : mkdtempSync(join(tmpdir(), 'billing-stateful-'))
const DB = persisted ?? join(workdir, 'billing.db')

async function start(entrypoint) {
  const port = await freePort()
  const child = spawn('node', ['--no-warnings', entrypoint], {
    env: { ...process.env, PORT: String(port), BILLING_DB: DB },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 80; i++) {
    try {
      await fetch(`${base}/health`)
      return { child, base }
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  child.kill()
  throw new Error(`${entrypoint} never became ready`)
}

const api = (base) => async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

// ---------------------------------------------------------------- populate

const fixture = JSON.parse(readFileSync(join(ROOT, 'fixtures', 'representative.json'), 'utf8'))

console.log('Stateful Regeneration Test')
console.log(`  writer  ${WRITER.replace(ROOT + '/', '')}`)
console.log(`  reader  ${READER.replace(ROOT + '/', '')}${implArg || judgeArg ? '' : '   (same implementation: this is a regression test, not a regeneration test)'}`)
console.log()

const IDS = join(workdir, 'ids.json')
const writerIds = {}

if (judgeArg) {
  if (!existsSync(IDS)) {
    console.error(`No ids.json beside ${DB}. Run --populate first, with the implementation that is about to be replaced.`)
    process.exit(2)
  }
  console.log('Skipping population: judging an existing database.\n')
}

const writer = judgeArg ? null : await start(WRITER)
if (!judgeArg) {
  const call = api(writer.base)
  for (const p of fixture.plans) {
    await call('POST', '/plans', { code: p.code, name: p.name, monthly_price_minor: p.monthly_price_minor, currency: p.currency })
  }
  // Started before the price moved, so the fixture contains a subscription that
  // began at 900 on a plan now priced 1200. That is BR-004's case and it cannot
  // be constructed after the fact.
  await call('POST', '/plans', { code: 'standard', name: 'Standard', monthly_price_minor: 900, currency: 'GBP' })

  for (const s of fixture.subscribers) {
    const created = await call('POST', '/subscribers', {
      given_name: s.given_name, family_name: s.family_name, email: s.email,
    })
    if (created.status !== 201) throw new Error(`fixture failed for ${s.email}: ${created.status}`)
    const id = created.body.id
    writerIds[s.email] = id
    for (const pm of s.payment_methods ?? []) {
      await call('POST', `/subscribers/${id}/payment-methods`, { last4: pm.last4, make_default: pm.default })
    }
    if (s.plan_code) await call('POST', '/subscriptions', { subscriber_id: id, plan_code: s.plan_code })
    if (s.cancel) await call('POST', `/subscribers/${id}/cancel`)
  }

  // The price change happens after the subscriptions exist, which is the only
  // way to get a row that started at one price and is read at another.
  await call('POST', '/plans', { code: 'standard', name: 'Standard', monthly_price_minor: 1200, currency: 'GBP' })
}
// The writer's ids are handed to the reader deliberately. A caller in the real
// world holds ids it was given earlier and expects them to still mean something,
// which is exactly the guarantee under test.
if (writer) {
  writeFileSync(IDS, JSON.stringify(writerIds, null, 2))
  writer.child.kill()
  await new Promise((r) => setTimeout(r, 300))
  console.log(`Populated ${DB} with ${fixture.subscribers.length} subscriber(s).`)
}

if (populateArg) {
  console.log(`\nIds written to ${IDS}.`)
  console.log('\nThe database now exists independently of the implementation that made it.')
  console.log('Delete the implementation, regenerate it from the knowledge alone, then:')
  console.log(`\n  node contracts/stateful.mjs --judge ${DB}\n`)
  process.exit(0)
}

console.log('Everything below is read by a service that did not create any of it.\n')

// ------------------------------------------------------------------- judge

const reader = await start(READER)
const call = api(reader.base)

const failures = []
let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (e) {
    failures.push(`${name}: ${e.message}`)
    console.log(`  FAIL  ${name}`)
    console.log(`        ${e.message}`)
  }
}
const eq = (actual, expected, what) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
const ids = new Map(Object.entries(JSON.parse(readFileSync(IDS, 'utf8'))))

await check('the schema version survives a restart against an existing database', async () => {
  const r = await call('GET', '/health')
  eq(r.status, 200, 'status')
  eq(r.body.schema_version, 5, 'schema_version')
})

await check('every id the writer issued still resolves', async () => {
  const missing = []
  for (const [email, id] of ids) {
    const r = await call('GET', `/subscribers/${id}`)
    if (r.status !== 200) missing.push(`${email} (${r.status})`)
  }
  eq(missing, [], 'ids the reader could not resolve')
})

await check('email uniqueness still holds against rows the reader did not write', async () => {
  // A read-only assertion would not catch an implementation that rebuilt the
  // uniqueness index over an empty set. This writes, and must be refused.
  const r = await call('POST', '/subscribers', { family_name: 'Impostor', email: 'ada@example.com' })
  eq(r.status, 409, 'status')
})

// Raised by a reader on the write-up: the assertions below check specific rows
// by id and never count anything, so a service losing rows it was not asked
// about passes. Every subscriber id is checked above, so a lost subscriber is
// caught; a lost payment method or subscription was not, until this.
await check('nothing was lost that no other assertion asks about', async () => {
  const expectedMethods = fixture.subscribers.reduce((n, s) => n + (s.payment_methods ?? []).length, 0)
  const expectedSubs = fixture.subscribers.filter((s) => s.plan_code && !s.cancel).length

  let methods = 0
  let actives = 0
  for (const [, id] of ids) {
    const r = await call('GET', `/subscribers/${id}`)
    if (r.status !== 200) throw new Error(`subscriber ${id} did not resolve`)
    methods += r.body.payment_methods.length
    if (r.body.subscription) actives++
  }
  eq(methods, expectedMethods, 'payment methods across the whole fixture')
  eq(actives, expectedSubs, 'active subscriptions across the whole fixture')
})

await check('a subscriber whose given name is null reads back as null, not as missing', async () => {
  const r = await call('GET', `/subscribers/${ids.get('prince@example.com')}`)
  eq(r.status, 200, 'status')
  eq(r.body.given_name, null, 'given_name')
  eq(r.body.family_name, 'Prince', 'family_name')
})

await check('a cancelled subscriber, their ended subscription and their payment method all survive', async () => {
  const r = await call('GET', `/subscribers/${ids.get('grace@example.com')}`)
  eq(r.status, 200, 'the row still exists')
  eq(r.body.status, 'cancelled', 'status')
  eq(r.body.subscription, null, 'no active subscription')
  eq(r.body.payment_methods.length, 1, 'payment method kept')
})

await check('a subscription started at one price reports the plan price now', async () => {
  const r = await call('GET', `/subscribers/${ids.get('maria@example.com')}`)
  eq(r.body.subscription.monthly_price_minor, 1200, 'price read from the plan, not from when it started')
})

await check('a default that is neither the newest nor the oldest method is preserved', async () => {
  const r = await call('GET', `/subscribers/${ids.get('ada@example.com')}`)
  const methods = r.body.payment_methods
  eq(methods.length, 3, 'method count')
  const def = methods.filter((m) => m.is_default)
  eq(def.length, 1, 'exactly one default')
  eq(def[0].last4, '2222', 'which one')
})

await check('a subscriber with no payment methods has no default', async () => {
  const r = await call('GET', `/subscribers/${ids.get('alan@example.com')}`)
  eq(r.body.payment_methods.length, 0, 'method count')
})

await check('a subscriber with no subscription is still a subscriber', async () => {
  const r = await call('GET', `/subscribers/${ids.get('katherine@example.com')}`)
  eq(r.status, 200, 'status')
  eq(r.body.subscription, null, 'subscription')
  eq(r.body.payment_methods.length, 1, 'payment method')
})

reader.child.kill()
// Only clean up a directory this script created. A caller-supplied database is
// theirs, and deleting it would destroy the evidence mid-experiment.
if (!persisted) rmSync(workdir, { recursive: true, force: true })

console.log()
console.log(`${passed}/${passed + failures.length} assertions passed against rows this service did not create.`)
if (failures.length) {
  console.log('\nAn empty-database pass proves an implementation is internally coherent.')
  console.log('This is the one that proves the knowledge captured the data contract.')
  process.exit(1)
}
process.exit(0)
