import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-parallel-'))
process.env.FOUR_ROLE_STATE_DIR = root
const mod = await import(new URL('../index.mjs?parallel=' + Date.now(), import.meta.url))

const handlers = new Map()
const agentsById = new Map()
const calls = []
let active = 0
let maxActive = 0
let failSectionOneOnce = false
let failedOnce = false
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tailText(opts) {
  const msgs = opts.messages || []
  const last = msgs[msgs.length - 1]
  return JSON.stringify(last && last.content || '')
}
function sectionNumber(opts) {
  const t = tailText(opts)
  const m = t.match(/بخش اختصاصی (\d+) از (\d+)/)
  return m ? Number(m[1]) - 1 : -1
}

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
      const k = sectionNumber(opts)
      const record = { k, opts, startedAt: Date.now() }
      calls.push(record)
      active += 1
      maxActive = Math.max(maxActive, active)
      return (async function* () {
        try {
          if (failSectionOneOnce && k === 1 && !failedOnce) {
            failedOnce = true
            await sleep(10)
            yield { type: 'finish', reason: { kind: 'error', failure: { message: 'forced test failure' } } }
            return
          }
          await sleep(20 + k * 5)
          yield { type: 'block-start', index: 0, blockType: 'reasoning' }
          await sleep(10)
          yield { type: 'reasoning-delta', index: 0, text: 'فکر بخش ' + (k + 1) }
          await sleep(10)
          yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'فکر بخش ' + (k + 1) } }
          const mark = ['ALPHA', 'BETA', 'GAMMA', 'DELTA'][k] || ('S' + k)
          yield { type: 'block-start', index: 1, blockType: 'text' }
          yield { type: 'text-delta', index: 1, text: 'پاسخ-' + mark + '-' }
          await sleep(25)
          yield { type: 'text-delta', index: 1, text: 'پایان' }
          yield { type: 'block-end', index: 1, block: { type: 'text', text: 'پاسخ-' + mark + '-پایان' } }
          const out = 10 * (k + 1)
          const inp = 100 * (k + 1)
          yield { type: 'usage', usage: { inputTokens: inp, outputTokens: out, totalTokens: inp + out, cacheReadTokens: 5 * (k + 1) } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } finally {
          active -= 1
          record.finishedAt = Date.now()
        }
      })()
    },
  },
}
mod.apply(ctx, { shrinkParallelSections: true, shrinkParallelMinChars: 400, shrinkParallelMaxSections: 4, shrinkParallelMaxConcurrency: 3 })

const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }
const text = (value) => [{ type: 'text', text: value }]
const sid = 'parallel-session'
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
const report = [
  '# بخش الف',
  'ALPHA ' + 'متن آزمایشی الف. '.repeat(40),
  '',
  '# بخش بتا',
  'BETA ' + 'متن آزمایشی بتا. '.repeat(40),
  '',
  '# بخش گاما',
  'GAMMA ' + 'متن آزمایشی گاما. '.repeat(40),
].join('\n')
assert(report.length > 1600, 'test report is too short for three sections')

fs.writeFileSync(path.join(root, sid + '.json'), JSON.stringify({
  schemaVersion: 2,
  preset: 'four-role-main',
  phase: 'shrink',
  taskId: 'task-parallel',
  originalPrompt: 'WRITE REPORT',
  steers: [],
  engineerReport: report,
  bundleText: '[درخواست اصلی کاربر]\nWRITE REPORT\n\n[گزارش مهندس]\n' + report,
  shrinkMsgIds: [],
  internalNoticeIds: [],
  triggerId: 'trigger-1',
  usedMetaphors: [],
  latency: null,
}, null, 2))

const stream = handlers.get('llm/stream')({
  sessionId: sid,
  messages: [
    { id: 'sys', role: 'system', content: text('SHRINK') },
    { id: 'u', role: 'user', source: { kind: 'user' }, content: text('WRITE REPORT') },
  ],
  tools: [{ name: 'pwsh' }],
  toolHistory: { tools: [{ name: 'pwsh' }], updates: [] },
}, () => { throw new Error('parallel shrink must re-enter, not call next') })

const chunks = []
for await (const chunk of stream) chunks.push(chunk)

assert(calls.length === 3, 'expected 3 parallel section calls, got ' + calls.length)
assert(maxActive >= 2, 'section calls did not overlap (maxActive=' + maxActive + ')')
assert(calls.every((c) => c.k === 0 || c.k === 1 || c.k === 2), 'section prompt index missing')
assert(calls.every((c) => !Object.prototype.hasOwnProperty.call(c.opts, 'tools')), 'parallel call leaked tools')
assert(calls.every((c) => !Object.prototype.hasOwnProperty.call(c.opts, 'toolHistory')), 'parallel call leaked toolHistory')
assert(calls[0].opts.messages[calls[0].opts.messages.length - 1].content[0].text.includes('ALPHA'), 'section 1 did not receive section 1 text')
assert(calls[1].opts.messages[calls[1].opts.messages.length - 1].content[0].text.includes('BETA'), 'section 2 did not receive section 2 text')
assert(calls[2].opts.messages[calls[2].opts.messages.length - 1].content[0].text.includes('GAMMA'), 'section 3 did not receive section 3 text')
assert(calls.every((c) => c.opts.messages.some((m) => m.role === 'system' && JSON.stringify(m.content).includes('SHRINK'))), 'persona system message missing in a parallel call')

const reasoningStarts = chunks.filter((c) => c.type === 'block-start' && c.blockType === 'reasoning')
assert(reasoningStarts.length === 1, 'reasoning block should appear once (call 1 only), got ' + reasoningStarts.length)
const blockStarts = chunks.filter((c) => c.type === 'block-start')
const blockEnds = chunks.filter((c) => c.type === 'block-end')
assert(blockStarts.length === 2 && blockEnds.length === 2, 'merged stream block structure is wrong')
const textStarts = blockStarts.filter((c) => c.blockType === 'text')
const textEnds = blockEnds.filter((c) => c.block.type === 'text')
assert(textStarts.length === 1 && textEnds.length === 1, 'merged stream should have one text block')
const textDeltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
assert(textDeltas === textEnds[0].block.text, 'text deltas do not match final text block')
const order = textDeltas.indexOf('ALPHA') < textDeltas.indexOf('BETA') && textDeltas.indexOf('BETA') < textDeltas.indexOf('GAMMA')
assert(order, 'sections are not in report order')
assert(textDeltas.includes('\n\n'), 'sections were not separated')
const usage = chunks.find((c) => c.type === 'usage')
assert(usage && usage.usage.inputTokens === 600 && usage.usage.outputTokens === 60, 'usage not summed: ' + JSON.stringify(usage))
assert(usage.usage.totalTokens === 660, 'totalTokens not summed')
assert(chunks.filter((c) => c.type === 'finish').length === 1, 'expected one finish chunk')
assert(chunks.find((c) => c.type === 'finish').reason.kind === 'stop', 'finish is not stop')

const st = JSON.parse(fs.readFileSync(path.join(root, sid + '.json'), 'utf8'))
assert(st.latency && st.latency.parallel === true, 'state latency.parallel not set')
assert(st.latency && st.latency.waves === 3, 'state latency.waves not 3')
assert(st.latency && st.latency.waveDetails && st.latency.waveDetails.length === 3, 'waveDetails missing')
assert(st.usedMetaphors && st.usedMetaphors.length === 1, 'locked metaphor was not recorded')

// A short report with a tiny intro line must split into balanced units, not a 20-char section.
const sid3 = 'small-balanced-session'
agentsById.set(sid3, agent)
const smallReport = 'فایل ساخته و بررسی شد:\n\n' + [
  '- **مسیر:** /home/dsh/test-061/workspace/example.txt',
  '- **وضعیت:** موجود و قابل خواندن',
  '- **حجم:** 17 بایت',
  '- **زمان:** 2026-12-19 20:55:56 +0000',
  '- **محتوا:** تست کوتاه، دقیقاً همان متن درخواستی',
  '- **تأیید:** خواندن مستقیم و بررسی بایت‌ها بدون خطا',
  '- **نکته:** هشدار landlock اثری بر نتیجه نداشت',
  '- **نتیجه:** فایل درست ساخته شده و بررسی کامل انجام شد',
  '- **یادداشت:** همهٔ بررسی‌های فنی بدون هیچ خطای واقعی به پایان رسیدند',
].join('\n')
assert(smallReport.length >= 400 && smallReport.length < 700, 'small test report length is off: ' + smallReport.length)
fs.writeFileSync(path.join(root, sid3 + '.json'), JSON.stringify({
  schemaVersion: 2, preset: 'four-role-main', phase: 'shrink', taskId: 'task-small-report',
  originalPrompt: 'SMALL', steers: [], engineerReport: smallReport, bundleText: 'BUNDLE ' + smallReport,
  shrinkMsgIds: [], internalNoticeIds: [], triggerId: 't3', usedMetaphors: [], latency: null,
}, null, 2))
calls.length = 0
const smallStream = handlers.get('llm/stream')({
  sessionId: sid3,
  messages: [
    { id: 'sys3', role: 'system', content: text('SHRINK') },
    { id: 'u3', role: 'user', source: { kind: 'user' }, content: text('SMALL') },
  ],
  tools: [{ name: 'pwsh' }],
  toolHistory: { tools: [{ name: 'pwsh' }], updates: [] },
}, () => { throw new Error('small report should re-enter') })
for await (const _ of smallStream) { /* consume */ }
assert(calls.length === 2, 'small 526-char report should split into 2 sections, got ' + calls.length)
for (const c of calls) {
  const t = c.opts.messages[c.opts.messages.length - 1].content[0].text
  const marker = t.indexOf('[متن بخش')
  const sectionText = marker >= 0 ? t.slice(t.indexOf('\n', marker) + 1).trim() : ''
  assert(sectionText.length >= 120, 'small report produced an unbalanced tiny section of ' + sectionText.length + ' chars')
}

// A failed section after the first is retried once and does not drop the answer.
const sid4 = 'retry-session'
agentsById.set(sid4, agent)
fs.writeFileSync(path.join(root, sid4 + '.json'), JSON.stringify({
  schemaVersion: 2, preset: 'four-role-main', phase: 'shrink', taskId: 'task-retry',
  originalPrompt: 'RETRY', steers: [], engineerReport: report, bundleText: 'BUNDLE ' + report,
  shrinkMsgIds: [], internalNoticeIds: [], triggerId: 't4', usedMetaphors: [], latency: null,
}, null, 2))
calls.length = 0
failSectionOneOnce = true
failedOnce = false
const retryStream = handlers.get('llm/stream')({
  sessionId: sid4,
  messages: [
    { id: 'sys4', role: 'system', content: text('SHRINK') },
    { id: 'u4', role: 'user', source: { kind: 'user' }, content: text('RETRY') },
  ],
  tools: [{ name: 'pwsh' }],
  toolHistory: { tools: [{ name: 'pwsh' }], updates: [] },
}, () => { throw new Error('retry report should re-enter') })
let retryText = ''
for await (const chunk of retryStream) {
  if (chunk.type === 'text-delta') retryText += chunk.text
}
failSectionOneOnce = false
assert(calls.filter((c) => c.k === 1).length === 2, 'failed section was not retried exactly once')
assert(retryText.includes('BETA') && retryText.includes('ALPHA') && retryText.includes('GAMMA'), 'retry answer lost a section')
assert(!retryText.includes('خطای سرویس'), 'retry retry succeeded but fallback note still appeared')

// Short report must keep the normal single-call path.
const sid2 = 'short-session'
agentsById.set(sid2, agent)
fs.writeFileSync(path.join(root, sid2 + '.json'), JSON.stringify({
  schemaVersion: 2, preset: 'four-role-main', phase: 'shrink', taskId: 'task-short',
  originalPrompt: 'SHORT', steers: [], engineerReport: 'کوتاه', bundleText: 'BUNDLE',
  shrinkMsgIds: [], internalNoticeIds: [], triggerId: 't2', usedMetaphors: [], latency: null,
}, null, 2))
calls.length = 0
active = 0
maxActive = 0
const shortStream = handlers.get('llm/stream')({
  sessionId: sid2,
  messages: [
    { id: 'sys2', role: 'system', content: text('SHRINK') },
    { id: 'u2', role: 'user', source: { kind: 'user' }, content: text('SHORT') },
  ],
  tools: [{ name: 'pwsh' }],
  toolHistory: { tools: [{ name: 'pwsh' }], updates: [] },
}, () => { throw new Error('short shrink must re-enter') })
for await (const _ of shortStream) { /* consume */ }
assert(calls.length === 1, 'short report should use exactly one call, got ' + calls.length)
assert(!tailText(calls[0].opts).includes('بخش اختصاصی'), 'short report should not receive section prompt')

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-shrink-parallel: ok')
process.exit(0)
