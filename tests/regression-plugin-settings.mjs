import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-plugin-settings-'))
process.env.FOUR_ROLE_STATE_DIR = root
const mod = await import(new URL('../index.mjs?plugin-settings=' + Date.now(), import.meta.url))

const routes = []
const agentsById = new Map()
const ctx = {
  logger: { warn() {} },
  on() {},
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
  agents: { get(id) { return agentsById.get(id) || null } },
  subagents: {},
  approval: { setPolicy() {} },
  llm: { async stream() { return {} } },
}
mod.apply(ctx, {})
const route = routes.find((item) => item.path === '/api/harness-tetralogy/settings')
const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }
assert(!!route, 'settings route missing')

const request = (method, query = '', body) => ({
  method,
  url: 'http://localhost/api/harness-tetralogy/settings' + query,
  async json() { return body },
})
const getJson = async (query = '') => {
  const res = await route.fetch(request('GET', query))
  return res.json()
}
const postJson = async (body) => {
  const res = await route.fetch(request('POST', '', body))
  return res.json()
}

const initial = await getJson()
assert(initial && initial.ok && initial.scope === 'global', 'global GET failed')
assert(initial && initial.roles && initial.roles.engineer && initial.roles.engineer.reasoningEffort === 'high', 'initial engineer effort is wrong')
assert(initial && initial.roles && initial.roles.shrink && initial.roles.shrink.reasoningEffort === 'medium', 'initial shrink effort is wrong')
assert(initial && initial.maxSteps === 60, 'initial maxSteps is wrong')

const saved = await postJson({
  roles: {
    engineer: { enabled: true, reasoningEffort: 'max', timeoutMs: 0 },
    narrator: { enabled: false, reasoningEffort: 'low', timeoutMs: 15000 },
    shrink: { enabled: true, reasoningEffort: 'high', timeoutMs: 30000 },
    secretary: { enabled: true, reasoningEffort: 'medium', timeoutMs: 45000 },
  },
  maxSteps: 75,
})
assert(saved && saved.ok && saved.scope === 'global', 'global POST failed')
assert(saved && saved.roles.engineer.reasoningEffort === 'max', 'saved engineer effort is wrong')
assert(saved && saved.roles.narrator.enabled === false, 'saved narrator enabled state is wrong')
assert(saved && saved.roles.shrink.timeoutMs === 30000, 'saved shrink timeout is wrong')
assert(saved && saved.roles.secretary.timeoutMs === 45000, 'saved secretary timeout is wrong')
assert(saved && saved.maxSteps === 75, 'saved global maxSteps is wrong')
assert(fs.existsSync(path.join(root, 'role-defaults.json')), 'global defaults file was not written')
const storedDefaults = JSON.parse(fs.readFileSync(path.join(root, 'role-defaults.json'), 'utf8'))
assert(storedDefaults && storedDefaults.maxSteps === 75, 'maxSteps was not persisted in role-defaults.json')

const sid = 'sid-main'
agentsById.set(sid, { id: sid, session: { header: { agentPreset: 'four-role-main' } } })
fs.writeFileSync(path.join(root, sid + '.json'), JSON.stringify({ schemaVersion: 2, phase: 'idle', preset: 'four-role-main' }))
const sessionBefore = await getJson('?sessionId=' + sid)
assert(sessionBefore && sessionBefore.ok && sessionBefore.isFourRole === true, 'session GET failed')
assert(sessionBefore && sessionBefore.roles.engineer.reasoningEffort === 'max', 'session did not inherit global engineer effort')
assert(sessionBefore && sessionBefore.roles.narrator.enabled === false, 'session did not inherit global narrator toggle')
assert(sessionBefore && sessionBefore.maxSteps === 75, 'session did not inherit global maxSteps')

const sessionSaved = await postJson({
  sessionId: sid,
  roles: {
    engineer: { reasoningEffort: 'low' },
    narrator: { enabled: true },
  },
  maxSteps: 12,
})
assert(sessionSaved && sessionSaved.ok && sessionSaved.sessionId === sid, 'session POST failed')
assert(sessionSaved && sessionSaved.roles.engineer.reasoningEffort === 'low', 'session override engineer effort failed')
assert(sessionSaved && sessionSaved.roles.narrator.enabled === true, 'session override narrator toggle failed')
assert(sessionSaved && sessionSaved.roles.secretary.timeoutMs === 45000, 'session did not retain global secretary timeout')
assert(sessionSaved && sessionSaved.maxSteps === 12, 'session maxSteps override failed')
const sessionAfter = await getJson('?sessionId=' + sid)
assert(sessionAfter && sessionAfter.maxSteps === 12, 'session GET did not return the maxSteps override')

const globalAfter = await getJson()
assert(globalAfter && globalAfter.roles.engineer.reasoningEffort === 'max', 'session override changed global defaults')
assert(globalAfter && globalAfter.roles.narrator.enabled === false, 'session override changed global narrator')
assert(globalAfter && globalAfter.maxSteps === 75, 'session override changed global maxSteps')

// Real-time cap: lowering maxSteps below the current step count cancels the running engineer.
const sidCap = 'sid-cap'
const cancelCalls = []
agentsById.set(sidCap, {
  id: sidCap,
  status: 'running',
  session: { header: { agentPreset: 'four-role-main' } },
  cancel(info) { cancelCalls.push(info) },
})
fs.writeFileSync(path.join(root, sidCap + '.json'), JSON.stringify({
  schemaVersion: 2, phase: 'engineer', preset: 'four-role-main',
  digest: { stepCount: 15, tokens: 0, logs: [], steps: [] },
}))
const lowered = await postJson({ sessionId: sidCap, maxSteps: 10 })
assert(lowered && lowered.ok && lowered.maxSteps === 10, 'real-time maxSteps lowering failed')
assert(cancelCalls.length === 1 && String(cancelCalls[0]?.reason || '').includes('steps cap'), 'lowering maxSteps below stepCount did not cancel the engineer')
const afterCap = JSON.parse(fs.readFileSync(path.join(root, sidCap + '.json'), 'utf8'))
assert(afterCap && afterCap.capHit && afterCap.capHit.kind === 'steps' && afterCap.capHit.limit === 10, 'step cap hit was not recorded')
const raised = await postJson({ sessionId: sidCap, maxSteps: 20 })
assert(raised && raised.ok && raised.maxSteps === 20, 'raising maxSteps after cap failed')
const afterRaise = JSON.parse(fs.readFileSync(path.join(root, sidCap + '.json'), 'utf8'))
assert(afterRaise && afterRaise.capHit === null, 'raising maxSteps above the cap did not clear capHit')

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-plugin-settings: ok')
process.exit(0)
