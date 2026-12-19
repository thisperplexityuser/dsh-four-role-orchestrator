import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-hmr-cleanup-'))
process.env.FOUR_ROLE_STATE_DIR = root
const mod = await import(new URL('../index.mjs?hmr-cleanup=' + Date.now(), import.meta.url))

const handlers = new Map()
const cleanups = []
const routes = []
const ctx = {
  logger: { warn() {}, info() {} },
  on(event, fn) { handlers.set(event, fn) },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') cleanups.push(dispose)
  },
  connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
  agents: { get() { return null } },
  subagents: {},
  approval: { setPolicy() {} },
  llm: { async stream() { return { ok: true } } },
}
mod.apply(ctx, {})

const created = handlers.get('agent/created')
const restrictions = []
const sections = []
const guards = []
const selections = []
const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }

function makeAgent(id) {
  return {
    id,
    session: { header: { agentPreset: 'four-role-main', cwd: 'D:\\DSH\\workstation-1' } },
    ctx: {
      tools: {
        get() { return null },
        restrict(filter) {
          const rec = { filter, disposed: false }
          restrictions.push(rec)
          return () => { rec.disposed = true }
        },
        guard() {
          const rec = { disposed: false }
          guards.push(rec)
          return () => { rec.disposed = true }
        },
      },
      systemPrompt: {
        section(section) {
          const rec = { section, disposed: false }
          sections.push(rec)
          return () => { rec.disposed = true }
        },
      },
    },
    model: {
      current() { return { provider: 'p', model: 'm', reasoningEffort: 'high' } },
      select(selection) { selections.push(selection) },
    },
    status: 'idle',
  }
}

const engineerAgent = makeAgent('session-hmr-engineer')
await created({ agent: engineerAgent, source: {} })

const template = JSON.parse(fs.readFileSync(path.join(root, engineerAgent.id + '.json'), 'utf8'))
const shrinkAgent = makeAgent('session-hmr-shrink')
const shrinkState = { ...template, userSessionId: shrinkAgent.id, phase: 'shrink', schemaVersion: 2 }
fs.writeFileSync(path.join(root, shrinkAgent.id + '.json'), JSON.stringify(shrinkState, null, 2))
await created({ agent: shrinkAgent, source: {} })

assert(restrictions.some((r) => Array.isArray(r.filter?.allow) && r.filter.allow.length === 0), 'shrink allow-empty restriction was never registered')
assert(guards.length === 1, 'shrink guard was never registered')
assert(sections.length === 2, 'engineer and shrink prompt sections were not both registered')

for (const dispose of cleanups) dispose()

assert(restrictions.every((r) => r.disposed), 'a tool restriction survived plugin cleanup')
assert(guards.every((g) => g.disposed), 'a tool guard survived plugin cleanup')
assert(sections.every((s) => s.disposed), 'a system prompt section survived plugin cleanup')
assert(fs.existsSync(path.join(root, engineerAgent.id + '.json')), 'engineer state file disappeared unexpectedly')

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-hmr-cleanup: ok')
process.exit(0)
