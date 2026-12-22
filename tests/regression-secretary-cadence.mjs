import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-secretary-cadence-'))
const memoryRoot = path.join(root, 'memory')
process.env.FOUR_ROLE_STATE_DIR = path.join(root, 'state')
process.env.FOUR_ROLE_MEMORY_DIR = memoryRoot
let tick = null
const realSetInterval = globalThis.setInterval
globalThis.setInterval = (fn, ms) => {
  if (ms === 4000) tick = fn
  return { unref() {} }
}

const mod = await import(new URL('../index.mjs?secretary-cadence=' + Date.now(), import.meta.url))
const handlers = new Map()
const agents = new Map()
const activations = []
const routes = []
const ctx = {
  logger: { warn() {}, info() {} },
  on(event, fn) { handlers.set(event, fn) },
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
  agents: { get(id) { return agents.get(id) || null } },
  subagents: {
    async startActivation(opts) {
      activations.push(opts)
      return {
        childId: 'child-' + activations.length,
        result: Promise.resolve({ output: [{ type: 'text', text: '[{"topic":"Rules","text":"The user prefers short answers."}]' }] }),
        dispose() {},
      }
    },
  },
  approval: { setPolicy() {} },
  llm: { async stream() {} },
  tools: { register() { return () => {} } },
}
mod.apply(ctx, {})
const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }
assert(typeof tick === 'function', 'tick timer was not captured')

const sid = 'sid-secretary-cadence'
const now = Date.now()
fs.mkdirSync(path.join(root, 'state'), { recursive: true })
const pairs = Array.from({ length: 19 }, (_, i) => ({
  id: 'pair-' + i,
  seq: i + 1,
  user: 'Question ' + (i + 1),
  at: now - 3600000,
  answer: 'Final answer ' + (i + 1),
  answeredAt: now - 3500000,
}))
fs.writeFileSync(path.join(root, 'state', 'secretary-state.json'), JSON.stringify({
  sessions: {
    [sid]: { pairs, lastActivityAt: now, lastRunAt: 0, nextSeq: 20, lastRunSummary: '' },
  },
}, null, 2))
fs.writeFileSync(path.join(root, 'state', sid + '.json'), JSON.stringify({
  schemaVersion: 2,
  userSessionId: sid,
  phase: 'idle',
  preset: 'four-role-main',
  roleSettings: {},
  digest: { stepCount: 0, tokens: 0, logs: [], steps: [] },
}, null, 2))
agents.set(sid, { id: sid, status: 'idle', session: { header: { agentPreset: 'four-role-main', cwd: root } } })

const llmStream = handlers.get('llm/stream')
assert(typeof llmStream === 'function', 'llm/stream handler missing')
llmStream({ sessionId: sid, messages: [] }, () => ({ kind: 'next' }))

// 19 completed pairs: no wake yet.
tick()
await new Promise((resolve) => setTimeout(resolve, 100))
assert(activations.length === 0, 'secretary woke before 20 Q/A pairs')

// Add the 20th completed pair: exactly one wake.
const statePath = path.join(root, 'state', 'secretary-state.json')
const sec = JSON.parse(fs.readFileSync(statePath, 'utf8'))
sec.sessions[sid].pairs.push({ id: 'pair-20', seq: 20, user: 'Question 20', at: now, answer: 'Final answer 20', answeredAt: now })
fs.writeFileSync(statePath, JSON.stringify(sec, null, 2))
tick()
await new Promise((resolve) => setTimeout(resolve, 150))
assert(activations.length === 1, 'secretary did not wake at 20 Q/A pairs')
const packet = activations[0]?.prompt?.[0]?.text || ''
assert(packet.includes('Question 1') && packet.includes('Final answer 20'), 'packet does not contain the 20 pairs')
assert(packet.includes('JSON'), 'extraction prompt is missing JSON instructions')
assert(packet.length <= 65000, 'secretary packet exceeded the char budget')
const after = JSON.parse(fs.readFileSync(statePath, 'utf8')).sessions[sid]
assert((after.pairs || []).length === 0, 'sent pairs were not removed from the queue')
assert(after.lastRunAt > 0, 'lastRunAt was not updated')
const mem = JSON.parse(fs.readFileSync(path.join(memoryRoot, 'drafts.json'), 'utf8'))
assert(Array.isArray(mem.drafts) && mem.drafts.length === 1, 'secretary result did not become a pending draft')
assert(mem.drafts[0].text === 'The user prefers short answers.', 'wrong draft text')
const secRoute = routes.find((r) => r.path === '/api/harness-tetralogy/secretary')
assert(!!secRoute, 'secretary snapshot route missing')
if (secRoute) {
  const res = await secRoute.fetch({ url: 'http://local/api/harness-tetralogy/secretary?sessionId=' + sid, method: 'GET' })
  const snap = await res.json()
  assert(snap.ok && snap.drafts.length === 1, 'session secretary snapshot did not return its draft')
  assert(typeof snap.drafts[0].createdAt === 'number' && snap.drafts[0].createdAt > 0, 'secretary draft has no timestamp')
  assert(snap.threshold === 20, 'secretary snapshot threshold is wrong')
}

// With empty queue, no second wake.
tick()
await new Promise((resolve) => setTimeout(resolve, 100))
assert(activations.length === 1, 'secretary woke again without enough pairs')

globalThis.setInterval = realSetInterval
fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-secretary-cadence: ok')
process.exit(0)
