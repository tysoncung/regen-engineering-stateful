#!/usr/bin/env node
// Does each contract actually assert anything?
//
// A suite that passes first time is the moment to distrust it. Traceability
// counts contracts that exist; it cannot tell whether one would fail if the rule
// it claims to verify were violated. Running the change loop on the reference
// demo produced exactly that: three of five new scenarios passed against an
// implementation that ignored the new rule entirely, while validation reported
// no problems and the debt report counted the rule as fully verified.
//
// Run the suite against a deliberately wrong service. Every scenario should
// fail. Anything that passes asserts nothing.
//
//   node contracts/vacuity.mjs

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

const port = await freePort()

// The straw service. Syntactically plausible, semantically empty: it accepts
// anything, remembers nothing, and enforces no rule. It answers /health
// correctly on purpose, because a suite that only detects a dead port is not
// testing the rules, and letting that one through keeps this check honest about
// what it is measuring.
const straw = `
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const path = new URL(req.url, 'http://x').pathname
    const json = (s, b) => { const t = JSON.stringify(b); res.writeHead(s, {'content-type':'application/json'}); res.end(t) }
    if (path === '/health') return json(200, { ok: true, schema_version: 5 })
    if (req.method === 'DELETE') { res.writeHead(204).end(); return }
    // Everything else: a created-looking object with plausible keys and no
    // behaviour behind any of them.
    json(201, {
      id: randomUUID(), given_name: 'x', family_name: 'x', email: 'x@example.com',
      status: 'active', created_at: new Date(0).toISOString(),
      subscription: null, payment_methods: [],
      code: 'x', name: 'x', monthly_price_minor: 0, currency: 'GBP',
      is_default: true, last4: '0000', added_at: new Date(0).toISOString(),
    })
  })
}).listen(${port}, '127.0.0.1')
`

const server = spawn('node', ['--no-warnings', '--input-type=module', '-e', straw], { stdio: ['pipe', 'ignore', 'inherit'] })
await new Promise((r) => setTimeout(r, 500))

const run = spawn('node', [join(HERE, 'run.mjs'), '--base', `http://127.0.0.1:${port}`], { cwd: ROOT })
let out = ''
run.stdout.on('data', (d) => (out += d))
run.stderr.on('data', (d) => (out += d))
await new Promise((r) => run.on('exit', r))
server.kill()

const survivors = []
for (const line of out.split('\n')) {
  const m = /^(PASS|FAIL)\s+(CT-\d+)\s+(.*?)\s+\((\d+)\/(\d+)\)/.exec(line.trim())
  if (m && Number(m[4]) > 0) survivors.push({ id: m[2], title: m[3], passed: Number(m[4]), total: Number(m[5]) })
}

console.log('Vacuity check: the contract suite against a straw service.')
console.log('Every scenario should FAIL. Anything that passes asserts nothing.\n')

if (!survivors.length) {
  const total = /(\d+)\/(\d+) scenarios passed/.exec(out)
  console.log(`No scenario survived. ${total ? total[2] : 'All'} scenarios assert something real.`)
  process.exit(0)
}

console.log('VACUOUS SCENARIOS FOUND:\n')
for (const s of survivors) console.log(`  ${s.id}  ${s.passed} of ${s.total} passed against nothing  (${s.title})`)
console.log('\nTraceability will still count these as verified, which is exactly why')
console.log('this check exists. Strengthen the assertions, or the rule is unverified.')
process.exit(1)
