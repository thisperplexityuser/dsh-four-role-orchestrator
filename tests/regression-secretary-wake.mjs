import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-secretary-wake-'))
const stateRoot = path.join(root, 'state')
const memoryRoot = path.join(root, 'memory')
process.env.FOUR_ROLE_STATE_DIR = stateRoot
process.env.FOUR_ROLE_MEMORY_DIR = memoryRoot
const realSetInterval = globalThis.setInterval
globalThis.setInterval = (fn, ms) => {
  if (ms === 4000) return { unref() {} }
  return realSetInterval(fn, ms)
}

const mod = await import(new URL('../index.mjs?secretary-wake=' + Date.now(), import.meta.url))
const routes = []
const agentsById = new Map()
const activations = []
const ctx = {
  logger: { warn() {}, info() {} },
  on() {},
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
  agents: { get(id) { return agentsById.get(id) || null } },
  subagents: {
    async startActivation(opts) {
      activations.push(opts)
      const n = activations.length
      return {
        childId: 'child-' + n,
        result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify([{ topic: 'Rules', text: 'Fact number ' + n }]) }] }),
        dispose() {},
      }
    },
  },
  approval: { setPolicy() {} },
  llm: { async stream() {} },
  tools: { register() { return () => {} } },
}
// Small packet budget: every pair gets its own secretary batch, so a manual
// wake must loop until the whole unread queue is consumed.
mod.apply(ctx, { secMaxChars: 160 })

const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }
const secRoute = routes.find((r) => r.path === '/api/harness-tetralogy/secretary')
const settingsRoute = routes.find((r) => r.path === '/api/harness-tetralogy/settings')
assert(!!secRoute, 'secretary route missing')
assert(!!settingsRoute, 'settings route missing')

const sid = 'sid-secretary-wake'
const now = Date.now()
fs.mkdirSync(stateRoot, { recursive: true })
const pairs = [
  { id: 'pair-1', seq: 1, user: 'Question A '.repeat(20), at: now - 3000, answer: 'Answer A '.repeat(20), answeredAt: now - 2900 },
  { id: 'pair-2', seq: 2, user: 'Question B '.repeat(20), at: now - 2000, answer: 'Answer B '.repeat(20), answeredAt: now - 1900 },
  { id: 'pair-3', seq: 3, user: 'Question C '.repeat(20), at: now - 1000, answer: 'Answer C '.repeat(20), answeredAt: now - 900 },
  { id: 'pair-4', seq: 4, user: 'Unanswered question', at: now - 500, answer: null, answeredAt: null },
]
fs.writeFileSync(path.join(stateRoot, 'secretary-state.json'), JSON.stringify({
  sessions: {
    [sid]: {
      pairs,
      lastActivityAt: now,
      // Fresh cooldown and retry timestamps: manual wake must ignore both.
      lastRunAt: now - 1000,
      lastErrorAt: now - 1000,
      lastRunSummary: 'old run',
      nextSeq: 5,
    },
  },
}, null, 2))
fs.writeFileSync(path.join(stateRoot, sid + '.json'), JSON.stringify({
  schemaVersion: 2,
  userSessionId: sid,
  phase: 'idle',
  preset: 'four-role-main',
  roleSettings: {},
  digest: { stepCount: 0, tokens: 0, logs: [], steps: [] },
}, null, 2))
agentsById.set(sid, { id: sid, status: 'idle', session: { header: { agentPreset: 'four-role-main', cwd: root } } })

const request = (method, query = '', body) => ({
  method,
  url: 'http://localhost' + (query.startsWith('/') ? query : '/api/harness-tetralogy/secretary' + query),
  async json() { return body },
})
const postWake = async () => secRoute.fetch(request('POST', '', { sessionId: sid, action: 'wake' }))

const snapRes = await secRoute.fetch(request('GET', '?sessionId=' + sid))
const snap = await snapRes.json()
assert(snap.ok && snap.pendingPairs === 3, 'snapshot did not report 3 pending pairs')
assert(snap.threshold === 20, 'snapshot threshold is wrong')

// 3 pairs is far below the 20-pair cadence and the last run was 1 second ago.
// The manual wake must still read all of them.
const res = await postWake()
const data = await res.json()
assert(res.status === 200, 'wake HTTP status is not 200')
assert(data && data.ok === true, 'wake response is not ok')
assert(data && data.woke === true, 'wake did not report woke=true')
assert(data && data.processedPairs === 3, 'wake did not process all 3 completed pairs')
assert(data && data.batches === 3, 'wake did not batch the oversized pairs one by one')
assert(data && data.draftsAdded === 3, 'wake did not add 3 drafts')
assert(data && data.draftsSkipped === 0, 'wake wrongly skipped drafts')
assert(data && data.pendingPairs === 0, 'wake left completed pairs unread')
assert(data && data.waitingForAnswer === 1, 'wake did not report the unanswered pair')
assert(activations.length === 3, 'secretary was not activated once per batch')
const promptBlob = activations.map((a) => a?.prompt?.[0]?.text || '').join('\n')
assert(promptBlob.includes('Question A') && promptBlob.includes('Answer A'), 'first pair missing from secretary packets')
assert(promptBlob.includes('Question B') && promptBlob.includes('Answer B'), 'second pair missing from secretary packets')
assert(promptBlob.includes('Question C') && promptBlob.includes('Answer C'), 'third pair missing from secretary packets')
assert(!promptBlob.includes('Unanswered question'), 'unanswered prompt was sent to the secretary')
assert(promptBlob.includes('JSON'), 'extraction prompt is missing JSON instructions')
assert(activations.every((a) => a?.agentPreset === 'secretary'), 'wake did not use the secretary preset')

const secAfter = JSON.parse(fs.readFileSync(path.join(stateRoot, 'secretary-state.json'), 'utf8')).sessions[sid]
assert(Array.isArray(secAfter.pairs) && secAfter.pairs.length === 1, 'only the unanswered pair should remain queued')
assert(secAfter.pairs[0].id === 'pair-4' && secAfter.pairs[0].answer === null, 'the wrong pair remained in the queue')
assert(secAfter.lastRunAt > now - 1000, 'lastRunAt was not refreshed')
assert(String(secAfter.lastRunSummary || '').startsWith('manual wake: 3 Q/A'), 'manual run summary was not recorded')
const drafts = JSON.parse(fs.readFileSync(path.join(memoryRoot, 'drafts.json'), 'utf8')).drafts
assert(Array.isArray(drafts) && drafts.length === 3, 'wake drafts were not written')
assert(drafts.every((d) => d.sessionId === sid), 'wake drafts have the wrong session id')
assert(data.snapshot && Array.isArray(data.snapshot.drafts) && data.snapshot.drafts.length === 3, 'wake response snapshot lacks drafts')

// Nothing unread left: the button reports no work instead of waking the model.
const againRes = await postWake()
const again = await againRes.json()
assert(againRes.status === 200 && again.ok === true, 'second wake failed')
assert(again.woke === false && again.reason === 'no-pending', 'second wake did not report no pending pairs')
assert(activations.length === 3, 'second wake called the secretary without pending pairs')

// A disabled secretary is respected and explained.
const disableRes = await settingsRoute.fetch({
  method: 'POST',
  url: 'http://localhost/api/harness-tetralogy/settings',
  async json() { return { sessionId: sid, roles: { secretary: { enabled: false } } } },
})
const disabled = await disableRes.json()
assert(disabled.ok === true && disabled.roles && disabled.roles.secretary.enabled === false, 'could not disable the secretary for the test session')
const deniedRes = await postWake()
const denied = await deniedRes.json()
assert(deniedRes.status === 400, 'disabled-secretary wake did not return 400')
assert(denied && denied.ok === false && /disabled/i.test(String(denied.error || '')), 'disabled-secretary wake did not explain the refusal')
assert(activations.length === 3, 'disabled secretary still ran')

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-secretary-wake: ok')
process.exit(0)
