import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-role-requests-'))
process.env.FOUR_ROLE_STATE_DIR = root
const mod = await import(new URL('../index.mjs?role-requests=' + Date.now(), import.meta.url))

const handlers = new Map()
const agentsById = new Map()
let captured = null
const ctx = {
  logger: { warn() {} },
  on(event, fn) { handlers.set(event, fn) },
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register() { return () => {} } } },
  agents: { get(id) { return agentsById.get(id) || null } },
  subagents: {},
  approval: { setPolicy() {} },
  llm: { async stream(opts) { captured = opts; return { ok: true } } },
}
mod.apply(ctx, {})
const llmStream = handlers.get('llm/stream')

const text = (value) => [{ type: 'text', text: value }]
const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }
const fakeAgent = (id, preset) => ({ id, session: { header: { agentPreset: preset } } })

function writeState(sid, state) {
  fs.writeFileSync(path.join(root, sid + '.json'), JSON.stringify(state, null, 2))
}

// Narrator: no tool definitions at all, even when CUA and AnySearch are visible to the runtime.
agentsById.set('narr-session', fakeAgent('narr-session', 'narrator'))
captured = null
let nextCalls = 0
await llmStream({
  sessionId: 'narr-session',
  messages: [
    { id: 'narr-sys', role: 'system', content: text('NARRATOR PROMPT') },
    { id: 'narr-dev', role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', tools: [{ name: 'cua_run_code' }] }] },
    { id: 'narr-user', role: 'user', source: { kind: 'user' }, content: text('NARRATE') },
  ],
  tools: [{ name: 'cua_run_code' }, { name: 'cua' }, { name: 'anysearch_capabilities' }, { name: 'web_search' }],
  toolHistory: { tools: [{ name: 'cua_run_code' }], updates: [] },
}, () => { nextCalls += 1 })
assert(nextCalls === 0, 'narrator request should be filtered, not passed through')
assert(captured && !Object.prototype.hasOwnProperty.call(captured, 'tools'), 'narrator still receives tools')
assert(captured && !Object.prototype.hasOwnProperty.call(captured, 'toolHistory'), 'narrator still receives toolHistory')
assert(captured && captured.messages.some((m) => m.role === 'system'), 'narrator system message dropped')
assert(captured && captured.messages.some((m) => m.id === 'narr-user'), 'narrator user message dropped')
assert(captured && !captured.messages.some((m) => m.role === 'developer' && m.source && m.source.kind === 'tool-registry'), 'narrator tool-registry message survived')

// Secretary: only memory tools, no CUA and no AnySearch extras.
const memoryTools = ['memory_search', 'memory_snapshot', 'memory_health', 'memory_source', 'memory_save', 'memory_forget', 'memory_confirm', 'memory_promote', 'memory_scan']
agentsById.set('sec-session', fakeAgent('sec-session', 'secretary'))
captured = null
nextCalls = 0
await llmStream({
  sessionId: 'sec-session',
  messages: [
    { id: 'sec-sys', role: 'system', content: text('SECRETARY PROMPT') },
    { id: 'sec-dev', role: 'developer', source: { kind: 'tool-registry' }, content: [] },
    { id: 'sec-user', role: 'user', source: { kind: 'user' }, content: text('SAVE MEMORY') },
  ],
  tools: [...memoryTools, 'cua_run_code', 'cua', 'anysearch_capabilities', 'web_search'].map((name) => ({ name })),
  toolHistory: { tools: [{ name: 'cua_run_code' }, { name: 'memory_search' }], updates: [] },
}, () => { nextCalls += 1 })
assert(nextCalls === 0, 'secretary request should be filtered, not passed through')
assert(captured && Array.isArray(captured.tools), 'secretary tools missing')
assert(captured && captured.tools.every((tool) => memoryTools.includes(tool.name)), 'secretary receives a non-memory tool')
assert(captured && memoryTools.every((name) => captured.tools.some((tool) => tool.name === name)), 'secretary lost a memory tool')
assert(captured && !Object.prototype.hasOwnProperty.call(captured, 'toolHistory'), 'secretary still receives toolHistory')
assert(captured && !captured.messages.some((m) => m.role === 'developer' && m.source && m.source.kind === 'tool-registry'), 'secretary tool-registry message survived')

// Engineer (main): keeps CUA and AnySearch extras untouched.
const engSid = 'eng-session'
agentsById.set(engSid, fakeAgent(engSid, 'four-role-main'))
writeState(engSid, { schemaVersion: 2, phase: 'engineer', internalNoticeIds: ['notice-1'], triggerId: null, seenUserIds: [], steers: [] })
captured = null
nextCalls = 0
await llmStream({
  sessionId: engSid,
  messages: [
    { id: 'notice-1', role: 'user', source: { kind: 'runtime-context' }, content: text('HIDDEN NOTICE') },
    { id: 'eng-user', role: 'user', source: { kind: 'user' }, content: text('DO WORK') },
  ],
  tools: [{ name: 'cua_run_code' }, { name: 'anysearch_capabilities' }, { name: 'pwsh' }],
  toolHistory: { tools: [{ name: 'cua_run_code' }], updates: [] },
}, () => { nextCalls += 1 })
assert(nextCalls === 0, 'engineer request should be filtered, not passed through')
assert(captured && Array.isArray(captured.tools) && captured.tools.some((tool) => tool.name === 'cua_run_code'), 'engineer lost CUA')
assert(captured && captured.tools.some((tool) => tool.name === 'anysearch_capabilities'), 'engineer lost AnySearch')
assert(captured && Object.prototype.hasOwnProperty.call(captured, 'toolHistory'), 'engineer lost toolHistory')

// Unrelated/unknown sessions pass through unchanged.
captured = null
nextCalls = 0
await llmStream({ sessionId: 'unknown', messages: [], tools: [{ name: 'pwsh' }], toolHistory: { tools: [], updates: [] } }, () => { nextCalls += 1 })
assert(nextCalls === 1 && captured === null, 'unknown session was altered')

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-role-requests: ok')
process.exit(0)
