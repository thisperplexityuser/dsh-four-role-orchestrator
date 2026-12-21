import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-secretary-cadence-'))
process.env.FOUR_ROLE_STATE_DIR = root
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
const ctx = {
  logger: { warn() {}, info() {} },
  on(event, fn) { handlers.set(event, fn) },
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register() { return () => {} } } },
  agents: { get(id) { return agents.get(id) || null } },
  subagents: {
    async startActivation(opts) {
      activations.push(opts)
      return {
        childId: 'child-' + activations.length,
        result: Promise.resolve({ output: [{ type: 'text', text: 'هیچ' }] }),
        dispose() {},
      }
    },
  },
  approval: { setPolicy() {} },
  llm: { async stream() {} },
}
mod.apply(ctx, {})
const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }
assert(typeof tick === 'function', 'tick timer was not captured')

const sid = 'sid-secretary-cadence'
const now = Date.now()
const entries = Array.from({ length: 130 }, (_, i) => ({
  seq: i + 1,
  kind: 'engineer-result',
  text: 'نتیجهٔ آزمون ' + (i + 1) + ' ' + 'x'.repeat(780),
  at: now - 60 * 60 * 1000,
}))
fs.writeFileSync(path.join(root, 'secretary-state.json'), JSON.stringify({
  sessions: {
    [sid]: {
      pending: entries,
      lastActivityAt: now,
      lastRunAt: now - 21 * 60 * 1000,
      nextSeq: 131,
      activityRate: 20,
      lastRunSummary: 'هیچ',
    },
  },
}, null, 2))
fs.writeFileSync(path.join(root, sid + '.json'), JSON.stringify({
  schemaVersion: 2,
  userSessionId: sid,
  phase: 'idle',
  preset: 'four-role-main',
  roleSettings: {},
  digest: { stepCount: 0, tokens: 0, logs: [], steps: [] },
}, null, 2))
agents.set(sid, {
  id: sid,
  status: 'idle',
  session: { header: { agentPreset: 'four-role-main', cwd: root } },
})

// Populate the plugin's state cache without triggering an engineer turn.
const llmStream = handlers.get('llm/stream')
assert(typeof llmStream === 'function', 'llm/stream handler missing')
llmStream({ sessionId: sid, messages: [] }, () => ({ kind: 'next' }))

tick()
await new Promise((resolve) => setTimeout(resolve, 150))
assert(activations.length === 1, 'first secretary wake did not start')
const packet = activations[0]?.prompt?.[0]?.text || ''
assert(packet.length > 40000, 'secretary packet stayed under the old 12000-char cap')
assert(packet.length <= 65000, 'secretary packet exceeded the new 60000-char budget')
const body = packet.split('[وضعیت]')[0]
const sectionCount = (body.match(/^## /gm) || []).length
assert(sectionCount > 28, 'large packet did not batch enough entries')
const afterFirst = JSON.parse(fs.readFileSync(path.join(root, 'secretary-state.json'), 'utf8')).sessions[sid]
assert(afterFirst.pending.length > 0 && afterFirst.pending.length < 100, 'large packet did not leave the expected backlog')
assert(afterFirst.lastRunAt >= now, 'lastRunAt was not updated after the first run')

// Leftover old entries must not trigger an immediate second wake before the interval.
tick()
await new Promise((resolve) => setTimeout(resolve, 150))
assert(activations.length === 1, 'secretary woke again before the minimum interval')
assert(afterFirst.pending[0]?.at < now - 60 * 60 * 1000 + 1000, 'test lost its old pending backlog')

// After the interval, the leftover backlog must be processed in another large packet.
const recent = JSON.parse(fs.readFileSync(path.join(root, 'secretary-state.json'), 'utf8'))
recent.sessions[sid].lastRunAt = Date.now() - 21 * 60 * 1000
fs.writeFileSync(path.join(root, 'secretary-state.json'), JSON.stringify(recent, null, 2))
tick()
await new Promise((resolve) => setTimeout(resolve, 150))
assert(activations.length === 2, 'secretary did not wake after the interval elapsed')
assert(afterFirst.pending.length >= 10, 'not enough backlog remained for the second wake test')

globalThis.setInterval = realSetInterval
fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-secretary-cadence: ok')
process.exit(0)
