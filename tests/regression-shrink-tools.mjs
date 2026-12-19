import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-test-'))
process.env.FOUR_ROLE_STATE_DIR = root
const mod = await import(new URL('../index.mjs?test=' + Date.now(), import.meta.url))

const handlers = new Map()
let captured = null
const ctx = {
  logger: { warn() {} },
  on(event, fn) { handlers.set(event, fn) },
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register() { return () => {} } } },
  agents: { get() { return null } },
  subagents: {},
  approval: { setPolicy() {} },
  llm: { async stream(opts) { captured = opts; return { ok: true } } },
}
mod.apply(ctx, {})

function writeState(sid, state) {
  fs.writeFileSync(path.join(root, sid + '.json'), JSON.stringify(state, null, 2))
}
const textBlock = (text) => [{ type: 'text', text }]
const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }

const shrinkSid = 'sid-shrink'
writeState(shrinkSid, {
  schemaVersion: 2,
  phase: 'shrink',
  shrinkMsgIds: ['a-shrink'],
  internalNoticeIds: [],
  triggerId: 'trigger-1',
  bundleText: 'BUNDLE',
})
let nextCalls = 0
await handlers.get('llm/stream')({
  sessionId: shrinkSid,
  messages: [
    { id: 'sys', role: 'system', content: textBlock('SHRINK PROMPT') },
    { id: 'dev-tools', role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', tools: [{ name: 'pwsh' }] }] },
    { id: 'u1', role: 'user', source: { kind: 'user' }, content: textBlock('HELLO') },
    { id: 'a-old', role: 'assistant', content: textBlock('OLD ENGINEER') },
    { id: 'a-shrink', role: 'assistant', content: textBlock('SHRINK RESULT') },
    { id: 'tool1', role: 'tool', content: textBlock('TOOL RESULT') },
  ],
  tools: [{ name: 'pwsh' }, { name: 'read' }, { name: 'browser_fetch' }],
  toolHistory: { initial: [{ name: 'pwsh' }], additions: [{ name: 'read' }] },
}, () => { nextCalls += 1 })

const shrinkOpts = captured
assert(nextCalls === 0, 'shrink should re-enter llm.stream instead of next()')
assert(shrinkOpts && !Object.prototype.hasOwnProperty.call(shrinkOpts, 'tools'), 'shrink request still has tools')
assert(shrinkOpts && !Object.prototype.hasOwnProperty.call(shrinkOpts, 'toolHistory'), 'shrink request still has toolHistory')
assert(shrinkOpts.messages.some((m) => m.role === 'system'), 'system prompt was dropped')
assert(!shrinkOpts.messages.some((m) => m.role === 'developer' && m.source && m.source.kind === 'tool-registry'), 'tool-registry developer message survived')
assert(!shrinkOpts.messages.some((m) => m.role === 'assistant' && m.id === 'a-old'), 'old engineer assistant message survived')
assert(!shrinkOpts.messages.some((m) => m.role === 'tool'), 'tool role message survived')
assert(shrinkOpts.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('BUNDLE')), 'bundle missing')
assert(shrinkOpts.messages.some((m) => m.role === 'assistant' && JSON.stringify(m.content).includes('SHRINK RESULT')), 'shrink result missing')

captured = null
const engSid = 'sid-engineer'
writeState(engSid, {
  schemaVersion: 2,
  phase: 'engineer',
  internalNoticeIds: ['notice-1'],
  triggerId: null,
  seenUserIds: [],
  steers: [],
})
await handlers.get('llm/stream')({
  sessionId: engSid,
  messages: [
    { id: 'notice-1', role: 'user', source: { kind: 'runtime-context' }, content: textBlock('HIDDEN NOTICE') },
    { id: 'u2', role: 'user', source: { kind: 'user' }, content: textBlock('ENGINEER') },
  ],
  tools: [{ name: 'pwsh' }],
  toolHistory: { initial: [{ name: 'pwsh' }] },
}, () => { nextCalls += 1 })

const engOpts = captured
assert(engOpts && Object.prototype.hasOwnProperty.call(engOpts, 'tools'), 'engineer request lost tools')
assert(engOpts && Object.prototype.hasOwnProperty.call(engOpts, 'toolHistory'), 'engineer request lost toolHistory')
assert(engOpts.messages.every((m) => m.id !== 'notice-1'), 'engineer hidden notice survived')

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-shrink-tools: ok')
process.exit(0)
