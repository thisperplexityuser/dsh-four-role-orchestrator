import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-latency-'))
process.env.FOUR_ROLE_STATE_DIR = root
const mod = await import(new URL('../index.mjs?latency=' + Date.now(), import.meta.url))

const handlers = new Map()
const agentsById = new Map()
let captured = null
const ctx = {
  logger: { warn() {}, info() {} },
  on(event, fn) { handlers.set(event, fn) },
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register() { return () => {} } } },
  agents: { get(id) { return agentsById.get(id) || null } },
  subagents: {},
  approval: { setPolicy() {} },
  llm: {
    stream(opts) {
      captured = opts
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'reasoning' }
        yield { type: 'reasoning-delta', index: 0, text: 'فکر' }
        yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'فکر' } }
        yield { type: 'block-start', index: 1, blockType: 'text' }
        yield { type: 'text-delta', index: 1, text: 'پاسخ ' }
        yield { type: 'text-delta', index: 1, text: 'روان‌شناس' }
        yield { type: 'block-end', index: 1, block: { type: 'text', text: 'پاسخ روان‌شناس' } }
        yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, cacheReadTokens: 80 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  },
}
mod.apply(ctx, {})

const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }
const text = (value) => [{ type: 'text', text: value }]
const sid = 'latency-session'
const agent = {
  id: sid,
  session: { header: { agentPreset: 'four-role-main' } },
  ctx: {
    systemPrompt: { section() { return () => {} } },
    tools: { restrict() { return () => {} }, guard() { return () => {} } },
  },
  model: { current() { return null }, select() {} },
  followup() {},
}
agentsById.set(sid, agent)
fs.writeFileSync(path.join(root, sid + '.json'), JSON.stringify({
  schemaVersion: 2,
  preset: 'four-role-main',
  phase: 'shrink',
  originalPrompt: 'HELLO',
  steers: [{ text: 'STEER' }],
  engineerReport: 'REPORT',
  bundleText: '[درخواست اصلی کاربر]\nHELLO\n\n[گزارش مهندس]\nREPORT',
  shrinkMsgIds: [],
  internalNoticeIds: [],
  triggerId: 'trigger-1',
  latencies: undefined,
  latency: null,
}, null, 2))

const stream = handlers.get('llm/stream')({
  sessionId: sid,
  messages: [
    { id: 'sys', role: 'system', content: text('SHRINK') },
    { id: 'u-hello', role: 'user', source: { kind: 'user' }, content: text('HELLO') },
    { id: 'u-steer', role: 'user', source: { kind: 'user' }, content: text('STEER') },
    { id: 'u-extra', role: 'user', source: { kind: 'user' }, content: text('EXTRA') },
  ],
  tools: [{ name: 'pwsh' }],
  toolHistory: { tools: [{ name: 'pwsh' }], updates: [] },
}, () => { throw new Error('must re-enter, not next') })
let chunks = 0
for await (const chunk of stream) chunks += 1
assert(chunks === 9, 'wrapped shrink stream lost chunks')
assert(captured && !Object.prototype.hasOwnProperty.call(captured, 'tools'), 'latency test: tools survived')
assert(captured && !Object.prototype.hasOwnProperty.call(captured, 'toolHistory'), 'latency test: toolHistory survived')
const users = captured.messages.filter((m) => m.role === 'user')
assert(!users.some((m) => m.id === 'u-hello'), 'original prompt duplicated outside bundle')
assert(!users.some((m) => m.id === 'u-steer'), 'steer duplicated outside bundle')
assert(users.some((m) => JSON.stringify(m.content).includes('EXTRA')), 'unseen user message dropped')
assert(users.some((m) => JSON.stringify(m.content).includes('BUNDLE') || JSON.stringify(m.content).includes('REPORT')), 'bundle missing')

const before = JSON.parse(fs.readFileSync(path.join(root, sid + '.json'), 'utf8'))
assert(before.latency && before.latency.shrinkRequestAt, 'shrinkRequestAt not recorded')
assert(before.latency.shrinkFirstReasoningAt, 'first reasoning time not recorded')
assert(before.latency.shrinkFirstTextAt, 'first text time not recorded')
assert(before.latency.shrinkFinishAt, 'finish time not recorded')
assert(before.latency.usage && before.latency.usage.outputTokens === 50, 'usage not summed')
assert(before.latency.usage.cacheReadTokens === 80, 'cache usage lost')

handlers.get('session/event')({
  id: sid,
  header: { agentPreset: 'four-role-main' },
}, { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'completed' } } })
const after = JSON.parse(fs.readFileSync(path.join(root, sid + '.json'), 'utf8'))
assert(after.phase === 'idle', 'shrink turn/end did not finish')
assert(after.latency && after.latency.summary, 'latency summary missing')
assert(after.latency.summary.requestToFirstReasoningMs !== null, 'requestToFirstReasoningMs missing')
assert(after.latency.summary.requestToFirstTextMs !== null, 'requestToFirstTextMs missing')
assert(after.latency.summary.waves === 1 && after.latency.summary.parallel === false, 'single-call summary wrong')

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-latency: ok')
process.exit(0)
