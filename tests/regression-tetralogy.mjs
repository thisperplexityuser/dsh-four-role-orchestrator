import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = here + '/..'
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }

const pkg = JSON.parse(read('package.json'))
const mod = await import(new URL('../index.mjs?tetralogy=' + Date.now(), import.meta.url))
assert(mod.name === 'harness-tetralogy', 'module name is not harness-tetralogy')
assert(pkg.name === 'harness-tetralogy', 'package name is not harness-tetralogy')
assert(pkg.version === '0.9.2', 'package version is not 0.9.2')

const files = ['index.mjs', 'client.js', 'cordis.patch.yml', 'prompts/shrink.txt', 'prompts/engineer.txt', 'README.md']
for (const f of files) {
  const s = read(f)
  assert(!/verifier|Verifier|VERIFIER|بازرس/.test(s), f + ' still contains verifier text')
  assert(!/dsh-four-role-orchestrator|Four-Role Main|Four-Role Orchestrator/.test(s), f + ' still contains the old plugin name')
}

const client = read('client.js')
const saveStart = client.indexOf('onClick: onSave, disabled')
assert(saveStart > 0, 'save button not found in client.js')
const saveChunk = client.slice(saveStart, saveStart + 700)
assert(saveChunk.includes("background: 'transparent'"), 'save button background is not transparent')
assert(saveChunk.includes('color: primary'), 'save button does not use the primary text color')
assert(!saveChunk.includes('var(--dsw-alias-brand-primary') && !saveChunk.includes("color: '#fff'"), 'save button still uses the broken brand/white style')
assert(!/ROLE_ROWS[\s\S]{0,400}verifier/.test(client), 'verifier row still exists in role settings')
assert(client.includes('plugins.bundle.config') && client.includes("key: 'harness-tetralogy'"), 'plugin page settings slot is missing')
assert(client.includes('function PluginRoleSettingsPanel'), 'plugin page settings component is missing')
assert(client.includes("'data-four-role-max-steps'") || client.includes('data-four-role-max-steps'), 'per-chat maxSteps field is missing')
assert(client.includes("'data-four-role-secretary-wake'"), 'per-chat secretary Wake Up button is missing')
assert(client.includes("action: 'wake'"), 'Wake Up button does not call the manual wake action')
assert(client.includes("'data-harness-tetralogy-plugin-max-steps'"), 'plugin-page maxSteps field is missing')
assert(client.includes('saveRoleSettings(sessionId, undefined, number)'), 'per-chat maxSteps autosave is missing')

const engineerPrompt = read('prompts/engineer.txt')
assert(engineerPrompt.includes('web_fetch (یا anysearch_search)'), 'engineer prompt lacks the web_fetch path')
assert(engineerPrompt.includes('browser_read'), 'engineer prompt lacks browser_read fallback')
assert(engineerPrompt.includes('هیچ ابزاری را که در فهرست ابزارهایت نیست صدا نزن'), 'engineer prompt lacks the missing-tool rule')
assert(!engineerPrompt.includes('browser_extract_text با selector'), 'engineer prompt still refers to browser_extract_text')
assert(!engineerPrompt.includes('browser_snapshot را فقط'), 'engineer prompt still refers to browser_snapshot')
const patchYml = read('cordis.patch.yml')
assert(patchYml.includes('browser_read'), 'bundle engineer prompt lacks browser_read fallback')
assert(patchYml.includes('general.general'), 'bundle engineer prompt lacks the AnySearch leaf-tag rule')
assert(!patchYml.includes('browser_snapshot را فقط'), 'bundle engineer prompt still refers to browser_snapshot')
assert((patchYml.match(/webFetchMaxChars: 20000/g) || []).length === 1, 'bundle webFetchMaxChars is not 20000')
assert(patchYml.includes('secMaxChars: 60000'), 'bundle secMaxChars is not 60000')
assert(patchYml.includes('secVeryHotIntervalMs: 1200000'), 'bundle secVeryHotIntervalMs is not 1200000')
assert(patchYml.includes('secSlowIntervalMs: 7200000'), 'bundle secSlowIntervalMs is not 7200000')
assert((patchYml.match(/fetchMaxOutputChars: 20000/g) || []).length === 1, 'tool-web fetchMaxOutputChars is not 20000')
assert(!patchYml.includes('اگر web_search یا web_fetch در دسترس بود، اول آن‌ها را امتحان کن'), 'old browser-first prompt text still exists')
const indexText = read('index.mjs')
assert(indexText.includes('webFetchMaxChars ?? 20000'), 'default webFetchMaxChars is not 20000')
assert(!indexText.includes('Use browser_extract_text with a CSS selector and max_chars'), 'research guard still directs every reader to browser_extract_text')

const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-test-'))
process.env.FOUR_ROLE_STATE_DIR = stateRoot
const handlers = new Map()
const ctx = {
  logger: { warn() {} },
  on(event, fn) { handlers.set(event, fn) },
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register() { return () => {} } } },
  agents: { get() { return null } },
  subagents: {},
  approval: { setPolicy() {} },
  llm: { async stream() { return { ok: true } } },
}
mod.apply(ctx, {})
const created = handlers.get('agent/created')
assert(typeof created === 'function', 'agent/created handler missing')

const sampleTools = ['read', 'pwsh', 'web_search', 'web_fetch', 'browser_read', 'anysearch_capabilities', 'cua_run_code', 'memory_search', 'memory_snapshot', 'memory_health', 'memory_source', 'memory_save', 'memory_forget', 'memory_confirm', 'memory_promote', 'memory_scan', 'unrelated_extra_tool']
async function restrictionsFor(preset) {
  const calls = []
  const agent = {
    id: 'test-' + preset,
    session: { header: { agentPreset: preset } },
    ctx: { tools: {
      get(name) { return sampleTools.includes(name) ? { name } : null },
      restrict(filter) { calls.push(filter); return () => {} },
    } },
  }
  await created({ agent, source: {} })
  return calls
}

const narrator = await restrictionsFor('narrator')
const narratorAllow = narrator.find((f) => Array.isArray(f.allow))
assert(narratorAllow && narratorAllow.allow.length === 0, 'narrator does not receive an empty allow restriction')

const secretary = await restrictionsFor('secretary')
const secretaryAllow = secretary.find((f) => Array.isArray(f.allow))
assert(secretaryAllow && secretaryAllow.allow.length > 0, 'secretary allow restriction missing')
assert(secretaryAllow && secretaryAllow.allow.every((n) => /^memory_(search|snapshot|health|source|save|forget|confirm|promote|scan)$/.test(n)), 'secretary can see non-memory tools')
assert(secretaryAllow && !secretaryAllow.allow.includes('web_search') && !secretaryAllow.allow.includes('anysearch_capabilities') && !secretaryAllow.allow.includes('cua_run_code'), 'secretary can see AnySearch, web, or computer-use tools')

const engineer = await restrictionsFor('engineer')
assert(!engineer.some((f) => Array.isArray(f.allow)), 'engineer is wrongly limited by a role allow-list')

const index = read('index.mjs')
assert(!/startVerifier\(|runVerifier\(|buildVerifierPrompt\(/.test(index), 'verifier pipeline code still present')
assert(/startShrink\(agent, st\)/.test(index), 'engineer does not go directly to startShrink')

fs.rmSync(stateRoot, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-tetralogy: ok')
process.exit(0)
