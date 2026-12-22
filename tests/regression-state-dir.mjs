import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-home-'))
process.env.HOME = root
process.env.USERPROFILE = root
delete process.env.FOUR_ROLE_STATE_DIR
delete process.env.DSH_HOME

const mod = await import(new URL('../index.mjs?state=' + Date.now(), import.meta.url))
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

const stateDir = path.join(root, '.dsh', 'four-role-state')
fs.mkdirSync(stateDir, { recursive: true })
const sid = 'sid-home'
fs.writeFileSync(path.join(stateDir, sid + '.json'), JSON.stringify({
  schemaVersion: 2,
  phase: 'shrink',
  shrinkMsgIds: [],
  internalNoticeIds: [],
  triggerId: null,
  bundleText: 'BUNDLE',
}, null, 2))
let nextCalls = 0
await handlers.get('llm/stream')({
  sessionId: sid,
  messages: [
    { id: 'sys', role: 'system', content: [{ type: 'text', text: 'S' }] },
    { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'U' }] },
  ],
  tools: [{ name: 'x' }],
  toolHistory: {},
}, () => { nextCalls += 1 })

const ok = !!captured && nextCalls === 0 && !Object.prototype.hasOwnProperty.call(captured, 'tools')
fs.rmSync(root, { recursive: true, force: true })
if (!ok) {
  console.error('regression-state-dir: state was not loaded from the user home .dsh directory')
  process.exit(1)
}
console.log('regression-state-dir: ok')
process.exit(0)
