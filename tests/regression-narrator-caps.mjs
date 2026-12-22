import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-narrator-caps-'))
const stateDir = path.join(root, 'state')
const memoryDir = path.join(root, 'memory')
process.env.FOUR_ROLE_STATE_DIR = stateDir
process.env.FOUR_ROLE_MEMORY_DIR = memoryDir
fs.mkdirSync(stateDir, { recursive: true })
let tick = null
const realSetInterval = globalThis.setInterval
globalThis.setInterval = (fn, ms) => {
  if (ms === 4000) tick = fn
  return { unref() {} }
}

const mod = await import(new URL('../index.mjs?narrator-caps=' + Date.now(), import.meta.url))
const handlers = new Map()
const agents = new Map()
const activations = []
const registeredTools = []
const ctx = {
  logger: { warn() {}, info() {} },
  on(event, fn) { handlers.set(event, fn) },
  effect(fn) { try { fn() } catch {} },
  connection: { fetch: { register() { return () => {} } } },
  agents: { get(id) { return agents.get(id) || null } },
  inject() {},
  tools: { register(tool) { registeredTools.push(tool); return () => {} } },
  subagents: {
    async startActivation(opts) {
      activations.push(opts)
      return {
        childId: 'child-' + activations.length,
        result: Promise.resolve({ output: [{ type: 'text', text: 'گزارش تازه ناظر.' }] }),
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
assert(registeredTools.map((t) => t.name).sort().join(',') === 'memory_read_topic,memory_search', 'only read-only memory tools should be registered')

const sid = 'sid-narrator-caps'
const now = Date.now()
const longPrompt = 'PROMPT-START ' + 'p'.repeat(1500) + ' PROMPT-END'
fs.writeFileSync(path.join(stateDir, sid + '.json'), JSON.stringify({
  schemaVersion: 2,
  userSessionId: sid,
  phase: 'engineer',
  preset: 'four-role-main',
  originalPrompt: longPrompt,
  startedAt: now - 10000,
  roleSettings: {},
  digest: {
    stepCount: 5,
    tokens: 100,
    logCount: 3,
    lastNarratorLogCount: 0,
    narratorHistory: ['reply-one', 'reply-two', 'reply-three', 'reply-four', 'reply-five'],
    lastSlice: 'OLD-SLICE-START ' + 's'.repeat(1000) + ' OLD-SLICE-END',
    logs: [
      { n: 1, kind: 'think', text: 'ENGINEER-THOUGHT-ONE', at: now },
      { n: 2, kind: 'tool', tool: 'pwsh', args: 'huge', ok: true, out: 'X'.repeat(6000), outChars: 50000, at: now },
      { n: 3, kind: 'tool', tool: 'read', args: 'small', ok: true, out: 'SMALL-OUTPUT-VISIBLE', outChars: 20, at: now },
    ],
    steps: [],
    narratorInFlight: false,
  },
}, null, 2))
fs.writeFileSync(path.join(stateDir, 'tetralogy-settings.json'), JSON.stringify({
  narratorToolOutputMaxChars: 500,
  narratorPreviousAnswers: 2,
  narratorPreviousOverlapPercent: 30,
  narratorPreviousOverlapChars: 0,
  narratorUserPromptMaxChars: 5000,
  narratorDigestChars: 12000,
  prompts: { narrator: 'NARRATOR-SYSTEM-PROMPT' },
}, null, 2))
agents.set(sid, { id: sid, status: 'running', session: { header: { agentPreset: 'four-role-main', cwd: root } } })

handlers.get('llm/stream')({ sessionId: sid, messages: [] }, () => ({ kind: 'next' }))
tick()
await new Promise((resolve) => setTimeout(resolve, 200))
assert(activations.length === 1, 'narrator did not wake')
const prompt = activations[0]?.prompt?.[0]?.text || ''
assert(prompt.includes('PROMPT-END'), 'the full user prompt was truncated too early')
assert(prompt.includes('NARRATOR-SYSTEM-PROMPT'), 'configured narrator prompt was not used')
assert(prompt.includes('ENGINEER-THOUGHT-ONE'), 'engineer thoughts missing')
assert(prompt.includes('SMALL-OUTPUT-VISIBLE'), 'short tool output missing')
assert(!prompt.includes('X'.repeat(1000)), 'large tool output content leaked into the narrator prompt')
assert(prompt.includes('خروجی بزرگ حذف شد'), 'large tool output omission marker missing')
assert(prompt.includes('OLD-SLICE-END'), 'previous-slice overlap tail missing')
assert(prompt.includes('reply-five') && prompt.includes('reply-four'), 'configured previous answers missing')
assert(!prompt.includes('reply-one'), 'unconfigured old narrator answers leaked in')

globalThis.setInterval = realSetInterval
fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-narrator-caps: ok')
process.exit(0)
