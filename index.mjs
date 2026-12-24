import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createMemoryCore } from './lib/memory-core.mjs'

export const name = 'harness-tetralogy'
export const inject = ['agents', 'subagents', 'approval', 'llm', 'connection']

const DSH_HOME_DIR = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : path.join(homedir(), '.dsh')
const STATE_DIR = process.env.FOUR_ROLE_STATE_DIR || path.join(DSH_HOME_DIR, 'four-role-state')
const SCHEMA_VERSION = 2
const MAIN_PRESET = 'four-role-main'
const SECRETARY_TOOLS = ['memory_search', 'memory_read_topic']

function readPrompt(name) {
  try {
    return fs.readFileSync(new URL('./prompts/' + name, import.meta.url), 'utf8').trim() + '\n'
  } catch (error) {
    return ''
  }
}

const ENGINEER_PROMPT = readPrompt('engineer.txt')
const SHRINK_PROMPT = readPrompt('shrink.txt')
const NARRATOR_PROMPT = readPrompt('narrator.txt')
const SECRETARY_EXTRACT_PROMPT = readPrompt('secretary.txt')
const SECRETARY_REVIEW_PROMPT = readPrompt('secretary-review.txt')

function ensureDir() { fs.mkdirSync(STATE_DIR, { recursive: true }) }
function statePath(sid) { return path.join(STATE_DIR, sid + '.json') }
const stateCache = new Map()
function loadState(sid) {
  if (stateCache.has(sid)) return stateCache.get(sid)
  try {
    const v = JSON.parse(fs.readFileSync(statePath(sid), 'utf8'))
    stateCache.set(sid, v)
    return v
  } catch { return null }
}
function saveState(sid, st) {
  ensureDir()
  stateCache.set(sid, st)
  const f = statePath(sid)
  const tmp = f + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2))
  fs.renameSync(tmp, f)
}

function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}
function messageText(m) { return textOf(m && m.content) }
function allText(m) {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  return messageText(m)
}
function makeUserMessage(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}
function makeAssistantMessage(text) {
  return { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }] }
}
function makeNoticeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'runtime-context', form: 'notice', summary: text.slice(0, 120) },
  }
}
function trunc(s, n) {
  const t = String(s ?? '')
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}
function isInternalUserText(text) {
  const x = String(text || '').trimStart()
  return x.startsWith('[four-role') || x.startsWith('[harness-tetralogy') || x.startsWith('[درون‌سیستمی]')
}

function defaultLatency() {
  return {
    engineerFinalAt: null,
    engineerTurnEndAt: null,
    shrinkRequestAt: null,
    shrinkFirstReasoningAt: null,
    shrinkFirstTextAt: null,
    shrinkFinishAt: null,
    shrinkFinishKind: null,
    usage: null,
    waves: 1,
    parallel: false,
    summary: null,
  }
}

function mergeUsage(a, b) {
  const out = { ...(a || {}) }
  for (const [key, value] of Object.entries(b || {})) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = (Number(out[key]) || 0) + value
    }
  }
  return out
}

function freshState(sid) {
  return {
    schemaVersion: SCHEMA_VERSION,
    userSessionId: sid,
    preset: MAIN_PRESET,
    phase: 'idle',
    taskId: null,
    originalPrompt: '',
    startedAt: null,
    finishedAt: null,
    steers: [],
    seenUserIds: [],
    engineerReport: '',
    engineerTurnEndReason: null,
    stopped: null,
    toolCalls: 0,
    lastTool: null,
    bundleText: '',
    internalNoticeIds: [],
    triggerId: null,
    shrinkMsgIds: [],
    lastShrinkText: '',
    numericWarnings: [],
    shrinkStartedAt: null,
    lastInterrupted: null,
    pendingUserPrompts: [],
    digest: defaultDigest(),
    capHit: null,
    narratorFeed: [],
    latency: defaultLatency(),
    usedMetaphors: [],
  }
}

const MAX_STEPS_MIN = 1
const MAX_STEPS_MAX = 1000
const DEFAULT_MAX_STEPS = 60

function normalizeMaxSteps(value, fallback = DEFAULT_MAX_STEPS) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  const integer = Math.round(number)
  if (integer < MAX_STEPS_MIN || integer > MAX_STEPS_MAX) return fallback
  return integer
}

function toLatinDigits(s) {
  const fa = '۰۱۲۳۴۵۶۷۸۹'
  const ar = '٠١٢٣٤٥٦٧٨٩'
  let out = ''
  for (const ch of String(s || '')) {
    const i = fa.indexOf(ch)
    const j = ar.indexOf(ch)
    out += i >= 0 ? String(i) : j >= 0 ? String(j) : ch
  }
  return out
}
function normalizeNumText(s) {
  let t = toLatinDigits(s)
  t = t.replace(/(\d)[,٬](\d{3})(?!\d)/g, '$1$2')
  t = t.replace(/٫/g, '.')
  return t
}
function checkNumericFidelity(st) {
  const ans = normalizeNumText(st.lastShrinkText || '')
  if (!ans) return []
  const allowText = normalizeNumText([
    st.originalPrompt || '',
    (st.steers || []).map((x) => x.text || '').join('\n'),
    st.engineerReport || '',
  ].join('\n'))
  const allowNums = []
  for (const m of allowText.matchAll(/\d+(?:\.\d+)?/g)) allowNums.push(Number(m[0]))
  const warnings = []
  const re = /\d+(?:\.\d+)?/g
  let m
  while ((m = re.exec(ans))) {
    const raw = m[0]
    const idx = m.index
    const after = ans.slice(idx + raw.length, idx + raw.length + 12)
    const isPct = /^\s*(%|٪|درصد)/.test(after)
    const single = raw.replace('.', '').length === 1
    if (single && !isPct) continue
    const num = Number(raw)
    const win = ans.slice(Math.max(0, idx - 40), idx + raw.length + 40)
    const cue = /(حدود|تقریب|نزدیک|≈|~|about|around|roughly|almost)/i.test(win)
    const exact = allowNums.some((a) => Math.abs(a - num) < 1e-9)
    const tolerance = cue && allowNums.some((a) => Math.abs(a - num) <= 3)
    if (!exact && !tolerance) warnings.push(raw + (isPct ? '%' : ''))
  }
  return [...new Set(warnings)]
}

function defaultDigest() {
  return {
    steps: [],
    stepCount: 0,
    tokens: 0,
    logCount: 0,
    logs: [],
    lastNarratorLogCount: 0,
    lastNarratorAt: 0,
    loopFlag: false,
    narratorHistory: [],
    narratorInFlight: false,
  }
}
function ensureDigest(st) {
  if (!st.digest) st.digest = defaultDigest()
  if (!st.digest.steps) st.digest.steps = []
  if (!st.digest.narratorHistory) st.digest.narratorHistory = []
  if (typeof st.digest.logCount !== 'number') st.digest.logCount = 0
  if (!Array.isArray(st.digest.logs)) st.digest.logs = []
  if (typeof st.digest.lastNarratorLogCount !== 'number') st.digest.lastNarratorLogCount = 0
  return st.digest
}

function phaseNotice(st) {
  if (st.stopRequestedAt) return NARRATOR_PREFIX + 'درخواست توقف به مهندس فرستاده شد.'
  if (st.capHit) return NARRATOR_PREFIX + 'سقف مصرف یا گام پر شد؛ مهندس متوقف شد.'
  if (st.phase === 'engineer') return NARRATOR_PREFIX + 'تسک به مهندس سپرده شد؛ منتظر گزارش پایانی هستم.'
  return NARRATOR_PREFIX + 'در حال کار…'
}

function syntheticStream(text) {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

function buildNarratorDigest(st, extra) {
  const d = st.digest || defaultDigest()
  const now = Date.now()
  const toolCap = Math.max(200, Number(extra && extra.narratorToolOutputMaxChars) || 2000)
  const head = [
    'وظیفه: پرامپت کاربر در بخش [پرامت کاربر] آمده است.',
    st.steers && st.steers.length ? 'پیام‌های میان‌راهی کاربر:\n' + st.steers.map((x) => '- ' + trunc(x.text || '', 2000)).join('\n') : '',
    `بازه سپری‌شده: ${Math.round((now - st.startedAt) / 1000)} ثانیه؛ گام‌ها: ${d.stepCount}؛ مصرف توکن: ${d.tokens}`,
    d.loopFlag ? 'هشدار: تکرار/لوپ تشخیص داده شد.' : '',
    st.capHit ? `هشدار: سقف خورد (${JSON.stringify(st.capHit)}).` : '',
  ].filter(Boolean).join('\n')
  const allLogs = Array.isArray(d.logs) ? d.logs : []
  const freshMarker = Number(d.lastNarratorLogCount) || 0
  const freshLogs = allLogs.filter((l) => (Number(l.n) || 0) > freshMarker)
  const chosen = freshLogs.length ? freshLogs.slice(-60) : allLogs.slice(-24)
  const logLines = chosen.map((l) => {
    const tag = l.kind === 'think' ? 'فکر' : l.kind === 'text' ? 'متن' : 'ابزار'
    const name = l.tool ? ' ' + l.tool : ''
    if (l.kind === 'tool') {
      const outChars = Number(l.outChars || 0)
      const rawOut = String(l.out || '')
      const cap = Math.max(80, Math.min(toolCap, Math.floor(toolCap / 2)))
      const out = (outChars > toolCap || rawOut.length > toolCap)
        ? `[خروجی بزرگ حذف شد: ${l.tool || '?'} — ${outChars || rawOut.length} کاراکتر]`
        : trunc(rawOut, cap)
      const body = [trunc(l.args, 300), l.ok === false ? 'خطا' : (l.ok === true ? 'موفق' : ''), out].filter(Boolean).join(' | ')
      return trunc(`[${l.n}] ${tag}${name}: ${body}`, Math.max(1200, toolCap + 500))
    }
    return trunc(`[${l.n}] ${tag}${name}: ${trunc(l.text || '', 1400)}`, 1800)
  }).join('\n')
  const fresh = [
    logLines ? '--- برش تازه‌ی مهندس (افکار، ابزارها، خروجی‌ها) ---\n' + logLines : '--- برش تازه‌ی مهندس ---\n(در این بازه رخداد تازه‌ای نیست.)',
  ].join('\n')

  const previousCount = extra && Number.isFinite(Number(extra.narratorPreviousAnswers)) ? Number(extra.narratorPreviousAnswers) : 4
  const history = Array.isArray(d.narratorHistory) ? d.narratorHistory : []
  const prevAnswers = previousCount < 0 ? history : history.slice(-Math.max(0, previousCount))
  const overlapPct = Math.max(0, Math.min(100, Number(extra && extra.narratorPreviousOverlapPercent) || 0))
  const overlapFixed = Math.max(0, Number(extra && extra.narratorPreviousOverlapChars) || 0)
  const prevSlice = String(d.lastSlice || '')
  const overlapLen = overlapFixed > 0 ? overlapFixed : Math.floor(prevSlice.length * overlapPct / 100)
  const overlap = overlapLen > 0 && prevSlice ? prevSlice.slice(-overlapLen) : ''
  const parts = [head]
  if (overlap) parts.push('--- هم‌پوشانی با برش قبلی (برای پیوستگی) ---\n' + overlap)
  parts.push(fresh)
  if (prevAnswers.length) parts.push('--- پاسخ‌های قبلی خودت ---\n' + prevAnswers.map((x, i) => `[${i + 1}] ${trunc(x, 1400)}`).join('\n'))
  const maxChars = Math.max(1000, Number(extra && extra.narratorDigestChars) || 12000)
  let out = parts.join('\n\n')
  if (out.length > maxChars) out = out.slice(0, maxChars)
  return { text: out, fresh }
}

function digestText(st, maxChars, extra) {
  const built = buildNarratorDigest(st, extra || { narratorToolOutputMaxChars: 2000, narratorDigestChars: maxChars })
  return maxChars ? trunc(built.text, maxChars) : built.text
}



const LOCKED_METAPHOR_POOL = [
  'میز کالبدشکافی',
  'صف طولانی ادارهٔ دولتی',
  'قرارداد اجاره با بندهای ریز',
  'قلاده و بند',
  'زنگ خطر آتش‌نشانی',
  'آسانسور خراب',
  'دفتر حساب کازینو',
  'پردهٔ صحنه',
  'دستگاه فروش خودکار',
  'میدان و دوربرگردان',
  'در قفل‌شده و کلید گم‌شده',
  'بایگانی رسیدها',
  'ترموستات اتاق',
  'صف چمدان فرودگاه',
  'خانهٔ کارت‌ها',
  'پروکسی معکوس و صف پشت دروازه',
  'قاعدهٔ فایروال و مسیر مسدود',
  'کشتی و لنگر',
  'دوربین مداربسته',
  'چرخ‌دنده و روغن‌ریزی',
]

function chooseLockedMetaphor(st) {
  const previous = Array.isArray(st && st.usedMetaphors) ? st.usedMetaphors : []
  const recent = new Set(previous.slice(-3).map((x) => String(x)))
  const seed = String((st && (st.taskId || st.userSessionId)) || '') + ':' + previous.length
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  for (let i = 0; i < LOCKED_METAPHOR_POOL.length; i++) {
    const pick = LOCKED_METAPHOR_POOL[(h + i) % LOCKED_METAPHOR_POOL.length]
    if (!recent.has(pick)) return pick
  }
  return LOCKED_METAPHOR_POOL[h % LOCKED_METAPHOR_POOL.length]
}

function mergeSegmentList(items, target) {
  const arr = items.slice()
  while (arr.length > target) {
    let best = 0
    let bestLen = Infinity
    for (let i = 0; i < arr.length - 1; i++) {
      const len = arr[i].length + arr[i + 1].length
      if (len < bestLen) { bestLen = len; best = i }
    }
    arr.splice(best, 2, arr[best].trimEnd() + '\n\n' + arr[best + 1].trimStart())
  }
  return arr.map((x) => x.trim()).filter(Boolean)
}

function splitEngineerReport(report, options = {}) {
  const raw = String(report || '').replace(/\r\n/g, '\n')
  const text = raw.trim()
  const minChars = Math.max(1, Number(options.minChars ?? 700))
  const maxSections = Math.max(1, Math.min(Number(options.maxSections ?? 4), 6))
  if (!text) return ['']
  if (text.length < minChars || maxSections <= 1) return [text]
  const desired = text.length <= 1600 ? 2 : text.length <= 3000 ? 3 : 4
  const target = Math.max(2, Math.min(desired, maxSections))
  const lines = text.split('\n')
  const toggleFence = (line, cur) => {
    const m = line.match(/^\s*(`{3,}|~{3,})/)
    if (!m) return cur
    const ch = m[1][0]
    if (!cur.fence) { cur.fence = true; cur.char = ch }
    else if (cur.char === ch) { cur.fence = false; cur.char = '' }
    return cur
  }
  const segs = []
  let cur = []
  const state = { fence: false, char: '' }
  for (const line of lines) {
    const heading = !state.fence && /^#{1,3}\s+\S/.test(line)
    if (heading && cur.some((x) => x.trim() !== '')) {
      segs.push(cur.join('\n'))
      cur = []
    }
    cur.push(line)
    toggleFence(line, state)
  }
  if (cur.some((x) => x.trim() !== '')) segs.push(cur.join('\n'))
  const headingSegs = segs.filter((x) => x.trim())
  const balanced = (items) => {
    const clean = items.map((x) => x.trim()).filter(Boolean)
    if (clean.length < 2 || clean.some((x) => x.length < 120)) return null
    return mergeSegmentList(clean, target)
  }
  const headResult = balanced(headingSegs)
  if (headResult) return headResult

  const blocks = []
  cur = []
  const pstate = { fence: false, char: '' }
  for (const line of lines) {
    if (!pstate.fence && line.trim() === '') {
      if (cur.length) { blocks.push(cur.join('\n')); cur = [] }
      continue
    }
    cur.push(line)
    toggleFence(line, pstate)
  }
  if (cur.length) blocks.push(cur.join('\n'))
  const paraResult = balanced(blocks)
  if (paraResult) return paraResult

  // Prefer whole fenced code blocks; otherwise treat non-empty lines as units
  // and merge adjacent units until the target count is reached. This avoids a
  // tiny title/intro line becoming an entire "section" of its own.
  const units = []
  let code = []
  const ustate = { fence: false, char: '' }
  for (const line of lines) {
    if (ustate.fence) {
      code.push(line)
      toggleFence(line, ustate)
      if (!ustate.fence) { units.push(code.join('\n')); code = [] }
      continue
    }
    const m = line.match(/^\s*(`{3,}|~{3,})/)
    if (m) {
      ustate.fence = true
      ustate.char = m[1][0]
      code = [line]
      continue
    }
    if (line.trim()) units.push(line)
  }
  if (code.length) units.push(code.join('\n'))
  if (units.length >= 2) return mergeSegmentList(units, target)
  return [text]
}

function buildParallelSectionPrompt(index, total, metaphor, sectionText) {
  const lines = [
    `[بخش اختصاصی ${index + 1} از ${total}]`,
    `حوزهٔ استعارهٔ قفل‌شده برای کل پاسخ: ${metaphor}`,
    'این فراخوانی یکی از چند فراخوانی موازی برای نوشتن پاسخ نهایی است. فقط وظیفهٔ همین بخش را انجام بده؛ کل گزارش در بسته آمده است و متن بخش تو در پایین آمده است.',
    'فقط از اطلاعات گزارش مهندس و بسته استفاده کن؛ عدد، تاریخ، نام، مسیر یا نتیجهٔ تازه نساز. هیچ ابزار یا tool call تولید نکن و دربارهٔ فرایند یا نداشتن ابزار حرفی نزن.',
    'قواعد پرسونا، لحن Clinical Shrink، واکنش به هر بخش و VOICE LOCK را کامل رعایت کن. خروجی فارسی و بدون مقدمهٔ بی‌ربط باشد.',
  ]
  if (index === 0) {
    lines.push('جملهٔ اول تو باید حکم تیز و نهایی کل گزارش باشد. سپس فقط بخش ۱ را با دو حرکت پشت‌سرهم بنویس: ساده‌سازی فارسی، بعد واکنش Clinical Shrink. به بخش‌های دیگر و پاراگراف فرود پایانی نپرداز و آن‌ها را خلاصه نکن.')
  } else if (index === total - 1) {
    lines.push('حکم آغازین و بخش‌های قبلی قبلاً نوشته شده‌اند؛ آن‌ها را تکرار نکن. مستقیماً ساده‌سازی فارسی و واکنش Clinical Shrink را فقط برای همین بخش بنویس. در پایان، یک پاراگراف فرود پایانی روی This User بنویس که به همان استعارهٔ قفل‌شده وصل باشد.')
  } else {
    lines.push('حکم آغازین و بخش‌های قبلی قبلاً نوشته شده‌اند؛ آن‌ها را تکرار نکن و مقدمهٔ کلی ننویس. مستقیماً ساده‌سازی فارسی و واکنش Clinical Shrink را فقط برای همین بخش بنویس و پاراگراف فرود پایانی ننویس.')
  }
  lines.push('', `[متن بخش ${index + 1}]`, String(sectionText || ''))
  return lines.join('\n')
}

export function apply(ctx, config = {}) {
  const phaseByAgent = new Map()
  const memoryWriterDisposers = new Map()
  const roleToolDisposers = new Map()
  const narratorActive = new Map()
  const reentry = new Set()
  const maxTokens = Number(config?.maxTokens ?? 200000000)
  const maxStepsConfig = normalizeMaxSteps(config?.maxSteps, DEFAULT_MAX_STEPS)
  const narratorLogBatch = Number(config?.narratorLogBatch ?? 3)
  const narratorTimeoutMs = Number(config?.narratorTimeoutMs ?? 120000)
  const digestChars = Number(config?.digestChars ?? 9000)
  const shrinkParallelSections = config?.shrinkParallelSections !== false
  const shrinkParallelMinChars = Number(config?.shrinkParallelMinChars ?? 700)
  const shrinkParallelMaxSections = Number(config?.shrinkParallelMaxSections ?? 4)
  const shrinkParallelMaxConcurrency = Math.max(1, Number(config?.shrinkParallelMaxConcurrency ?? 3))
  const secVeryHotIntervalMs = Number(config?.secVeryHotIntervalMs ?? 1200000)
  const secHotIntervalMs = Number(config?.secHotIntervalMs ?? 1800000)
  const secNormalIntervalMs = Number(config?.secNormalIntervalMs ?? 3600000)
  const secSlowIntervalMs = Number(config?.secSlowIntervalMs ?? 7200000)
  const secVeryHotRatePerMin = Number(config?.secVeryHotRatePerMin ?? 4)
  const secHotRatePerMin = Number(config?.secHotRatePerMin ?? 1.5)
  const secNormalRatePerMin = Number(config?.secNormalRatePerMin ?? 0.4)
  const secRetryMs = Number(config?.secRetryMs ?? 30000)
  const secMaxChars = Number(config?.secMaxChars ?? 60000)
  const secTimeoutMs = Number(config?.secretaryTimeoutMs ?? config?.secTimeoutMs ?? 180000)
  const webGuardCharCaps = {
    browser_extract_text: Number(config?.browserExtractMaxChars ?? 3500),
    browser_snapshot: Number(config?.browserSnapshotMaxChars ?? 6000),
    browser_extract_links: Number(config?.browserLinksMaxChars ?? 3000),
    browser_console: Number(config?.browserConsoleMaxChars ?? 3000),
    browser_network: Number(config?.browserNetworkMaxChars ?? 3000),
    browser_evaluate: Number(config?.browserEvaluateMaxChars ?? 3000),
    web_fetch: Number(config?.webFetchMaxChars ?? 20000),
    web_search: Number(config?.webSearchMaxChars ?? 3000),
  }
  const pendingCall = new Map()
  const DEFAULT_MEMORY_DIR = process.env.FOUR_ROLE_MEMORY_DIR || path.join(DSH_HOME_DIR, 'tetralogy-memory')
  const memoryCore = createMemoryCore(DEFAULT_MEMORY_DIR)
  const EXTRA_PATH = path.join(STATE_DIR, 'tetralogy-settings.json')
  const EXTRA_PROMPT_DEFAULTS = {
    engineer: ENGINEER_PROMPT.trim(),
    shrink: SHRINK_PROMPT.trim(),
    narrator: NARRATOR_PROMPT.trim(),
    secretaryExtract: SECRETARY_EXTRACT_PROMPT.trim(),
    secretaryReview: SECRETARY_REVIEW_PROMPT.trim(),
  }
  const EXTRA_DEFAULTS = {
    memoryDir: DEFAULT_MEMORY_DIR,
    narratorToolOutputMaxChars: 2000,
    narratorPreviousAnswers: 4,
    narratorPreviousOverlapPercent: 30,
    narratorPreviousOverlapChars: 0,
    narratorUserPromptMaxChars: 12000,
    narratorDigestChars: digestChars,
    secretaryEveryPairs: 20,
    reviewTime: '23:30:00',
    reviewTimeZone: 'Asia/Tehran',
    prompts: EXTRA_PROMPT_DEFAULTS,
    scheduleTaskId: '',
  }
  function isValidMemoryDir(value) {
    if (typeof value !== 'string') return false
    const s = value.trim()
    if (!s || s.length > 500 || s.includes('\0')) return false
    return path.isAbsolute(s)
  }
  function normalizeExtra(input, base = EXTRA_DEFAULTS) {
    const raw = input && typeof input === 'object' ? input : {}
    const int = (value, fallback, min, max) => {
      const n = Number(value)
      if (!Number.isFinite(n)) return fallback
      return Math.max(min, Math.min(max, Math.round(n)))
    }
    const promptsIn = raw.prompts && typeof raw.prompts === 'object' ? raw.prompts : {}
    const prompts = {}
    for (const key of Object.keys(EXTRA_PROMPT_DEFAULTS)) {
      const candidate = promptsIn[key]
      prompts[key] = typeof candidate === 'string' && candidate.trim()
        ? candidate.trim()
        : (base.prompts && base.prompts[key]) || EXTRA_PROMPT_DEFAULTS[key]
    }
    return {
      memoryDir: isValidMemoryDir(raw.memoryDir) ? String(raw.memoryDir).trim() : (base.memoryDir || DEFAULT_MEMORY_DIR),
      narratorToolOutputMaxChars: int(raw.narratorToolOutputMaxChars, base.narratorToolOutputMaxChars, 200, 60000),
      narratorPreviousAnswers: int(raw.narratorPreviousAnswers, base.narratorPreviousAnswers, -1, 50),
      narratorPreviousOverlapPercent: int(raw.narratorPreviousOverlapPercent, base.narratorPreviousOverlapPercent, 0, 100),
      narratorPreviousOverlapChars: int(raw.narratorPreviousOverlapChars, base.narratorPreviousOverlapChars, 0, 200000),
      narratorUserPromptMaxChars: int(raw.narratorUserPromptMaxChars, base.narratorUserPromptMaxChars, 500, 100000),
      narratorDigestChars: int(raw.narratorDigestChars, base.narratorDigestChars, 1000, 200000),
      secretaryEveryPairs: int(raw.secretaryEveryPairs, base.secretaryEveryPairs, 1, 200),
      reviewTime: /^\d{2}:\d{2}:\d{2}$/.test(String(raw.reviewTime || '')) ? String(raw.reviewTime) : base.reviewTime,
      reviewTimeZone: String(raw.reviewTimeZone || base.reviewTimeZone).trim() || 'Asia/Tehran',
      prompts,
      scheduleTaskId: typeof raw.scheduleTaskId === 'string' ? raw.scheduleTaskId : (base.scheduleTaskId || ''),
    }
  }
  function loadExtra() {
    let normalized
    try {
      const raw = JSON.parse(fs.readFileSync(EXTRA_PATH, 'utf8'))
      normalized = normalizeExtra(raw, EXTRA_DEFAULTS)
    } catch {
      normalized = normalizeExtra({}, EXTRA_DEFAULTS)
    }
    memoryCore.setRoot(normalized.memoryDir)
    return normalized
  }
  function saveExtra(extra) {
    const normalized = normalizeExtra(extra, loadExtra())
    memoryCore.setRoot(normalized.memoryDir)
    ensureDir()
    const tmp = EXTRA_PATH + '.tmp-' + process.pid + '-' + Date.now()
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2))
    fs.renameSync(tmp, EXTRA_PATH)
    return normalized
  }
  function promptFor(key) {
    const extra = loadExtra()
    return (extra.prompts && extra.prompts[key]) || EXTRA_PROMPT_DEFAULTS[key] || ''
  }
  const memoryToolDisposers = []
  for (const tool of memoryCore.tools) {
    try {
      const dispose = ctx.tools.register(tool)
      if (typeof dispose === 'function') memoryToolDisposers.push(dispose)
    } catch (error) {
      logWarn('memory tool register failed (' + tool.name + '): ' + String(error))
    }
  }

  let scheduleService = null
  try {
    ctx.inject?.(['schedule'], (scoped) => {
      scheduleService = scoped && scoped.schedule ? scoped.schedule : scheduleService
    })
  } catch (error) {
    logWarn('schedule service inject failed: ' + String(error))
  }

  const isMain = (agent) => !!(agent && agent.session && agent.session.header && agent.session.header.agentPreset === MAIN_PRESET)

  function logWarn(message) {
    try { ctx.logger?.warn?.('harness-tetralogy: ' + message) } catch {}
  }

  function logInfo(message) {
    try { ctx.logger?.info?.('harness-tetralogy: ' + message) } catch {}
  }

  function noteShrinkChunk(sid, chunk) {
    if (!chunk || !chunk.type) return
    const cur = loadState(sid)
    if (!cur || cur.schemaVersion !== SCHEMA_VERSION || cur.phase !== 'shrink') return
    if (!cur.latency) cur.latency = defaultLatency()
    const l = cur.latency
    let changed = false
    if (chunk.type === 'block-start' && chunk.blockType === 'reasoning' && !l.shrinkFirstReasoningAt) {
      l.shrinkFirstReasoningAt = Date.now(); changed = true
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.trim() && !l.shrinkFirstReasoningAt) {
      l.shrinkFirstReasoningAt = Date.now(); changed = true
    } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.trim() && !l.shrinkFirstTextAt) {
      l.shrinkFirstTextAt = Date.now(); changed = true
    } else if (chunk.type === 'usage' && chunk.usage) {
      l.usage = mergeUsage(l.usage, chunk.usage); changed = true
    } else if (chunk.type === 'finish') {
      l.shrinkFinishAt = Date.now()
      l.shrinkFinishKind = chunk.reason && chunk.reason.kind ? chunk.reason.kind : null
      changed = true
    }
    if (changed) saveState(sid, cur)
  }

  function observeShrinkStream(stream, sid) {
    return (async function* () {
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
        yield* []
        return
      }
      for await (const chunk of stream) {
        try { noteShrinkChunk(sid, chunk) } catch (error) { logWarn('latency chunk note failed: ' + String(error)) }
        yield chunk
      }
    })()
  }

  function finalizeLatency(st) {
    const l = { ...defaultLatency(), ...(st.latency || {}) }
    const endAt = Date.now()
    const engineerFinal = l.engineerFinalAt || null
    const engineerEnd = l.engineerTurnEndAt || st.shrinkStartedAt || null
    const firstText = l.shrinkFirstTextAt || null
    const finish = l.shrinkFinishAt || endAt
    const span = (a, b) => (a && b ? Math.max(0, b - a) : null)
    const summary = {
      engineerFinalToTurnEndMs: span(engineerFinal, engineerEnd),
      handoffMs: span(engineerEnd, l.shrinkRequestAt),
      requestToFirstReasoningMs: span(l.shrinkRequestAt, l.shrinkFirstReasoningAt),
      requestToFirstTextMs: span(l.shrinkRequestAt, firstText),
      requestToFinishMs: span(l.shrinkRequestAt, finish),
      engineerFinalToFirstTextMs: span(engineerFinal, firstText),
      engineerFinalToFinishMs: span(engineerFinal, finish),
      firstTextToFinishMs: span(firstText, finish),
      outputChars: (st.lastShrinkText || '').length,
      finishKind: l.shrinkFinishKind,
      waves: l.waves || 1,
      parallel: !!l.parallel,
      waveDetails: Array.isArray(l.waveDetails) ? l.waveDetails : [],
      usage: l.usage || null,
      finishedAt: endAt,
    }
    l.shrinkEndAt = endAt
    l.summary = summary
    st.latency = l
    logInfo('latency ' + JSON.stringify(summary))
  }

  const DEFAULT_ROLE_EFFORTS = {
    engineer: 'high',
    narrator: 'high',
    shrink: 'medium',
    secretary: 'medium',
  }
  const ROLE_KEYS = ['engineer', 'narrator', 'shrink', 'secretary']
  const EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'max']

  function configuredEffort(role) {
    const raw = config?.[role + 'ReasoningEffort']
    if (raw === undefined) return DEFAULT_ROLE_EFFORTS[role] || ''
    if (raw === null || raw === false) return ''
    const value = String(raw).trim()
    if (!value || /^(inherit|default|none)$/i.test(value)) return ''
    return value
  }

  function configuredRoleSettings() {
    return {
      engineer: { enabled: true, reasoningEffort: configuredEffort('engineer'), timeoutMs: Number(config?.engineerTimeoutMs ?? 0) },
      narrator: { enabled: true, reasoningEffort: configuredEffort('narrator'), timeoutMs: narratorTimeoutMs },
      shrink: { enabled: true, reasoningEffort: configuredEffort('shrink'), timeoutMs: Number(config?.shrinkTimeoutMs ?? 0) },
      secretary: { enabled: true, reasoningEffort: configuredEffort('secretary'), timeoutMs: secTimeoutMs },
    }
  }

  function normalizeRoleSettings(input, base) {
    const source = input && typeof input === 'object' ? input : {}
    const result = {}
    for (const role of ROLE_KEYS) {
      const fallback = base[role] || {}
      const raw = source[role] && typeof source[role] === 'object' ? source[role] : {}
      const enabled = role === 'engineer'
        ? true
        : (typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled !== false)
      let effort = String(fallback.reasoningEffort || '').toLowerCase()
      if (typeof raw.reasoningEffort === 'string') {
        const candidate = raw.reasoningEffort.trim().toLowerCase()
        if (EFFORT_OPTIONS.includes(candidate)) effort = candidate
      }
      let timeoutMs = Number(fallback.timeoutMs ?? 0)
      if (raw.timeoutMs !== undefined && Number.isFinite(Number(raw.timeoutMs))) {
        const candidate = Math.round(Number(raw.timeoutMs))
        const minAllowed = (role === 'engineer' || role === 'shrink') ? 0 : 1000
        if (candidate >= minAllowed && candidate <= 14400000) {
          if (candidate === 0 && minAllowed > 0) {
            // zero means disabled only for main phases; subagent roles need a real limit
          } else timeoutMs = candidate
        }
      }
      result[role] = { enabled, reasoningEffort: effort, timeoutMs }
    }
    return result
  }

  const ROLE_DEFAULTS_FILE = path.join(STATE_DIR, 'role-defaults.json')
  let roleDefaultsLoaded = false
  let roleDefaultsCache = null
  function loadStoredRoleDefaults() {
    if (!roleDefaultsLoaded) {
      roleDefaultsLoaded = true
      try {
        const raw = JSON.parse(fs.readFileSync(ROLE_DEFAULTS_FILE, 'utf8'))
        roleDefaultsCache = raw && typeof raw === 'object' ? raw : null
      } catch {
        roleDefaultsCache = null
      }
    }
    return roleDefaultsCache
  }
  function saveStoredRoleDefaults(roles, nextMaxSteps = defaultMaxSteps()) {
    ensureDir()
    const tmp = ROLE_DEFAULTS_FILE + '.tmp-' + process.pid + '-' + Date.now()
    const payload = { ...roles, maxSteps: normalizeMaxSteps(nextMaxSteps, maxStepsConfig) }
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2))
    fs.renameSync(tmp, ROLE_DEFAULTS_FILE)
    roleDefaultsCache = payload
    roleDefaultsLoaded = true
  }
  function defaultRoleSettings() {
    return normalizeRoleSettings(loadStoredRoleDefaults(), configuredRoleSettings())
  }
  function defaultMaxSteps() {
    const stored = loadStoredRoleDefaults()
    return normalizeMaxSteps(stored && stored.maxSteps, maxStepsConfig)
  }
  function effectiveMaxSteps(st) {
    if (st && st.maxSteps !== undefined && st.maxSteps !== null && st.maxSteps !== '') {
      return normalizeMaxSteps(st.maxSteps, defaultMaxSteps())
    }
    return defaultMaxSteps()
  }

  function effectiveRoleSettings(st) {
    return normalizeRoleSettings(st && st.roleSettings, defaultRoleSettings())
  }

  function roleEnabled(st, role) {
    return effectiveRoleSettings(st)[role]?.enabled !== false
  }

  function roleTimeoutMs(st, role) {
    return Number(effectiveRoleSettings(st)[role]?.timeoutMs || 0)
  }

  function applyModelEffort(agent, role, st) {
    const settings = effectiveRoleSettings(st || loadState(agent && agent.id))
    const effort = settings[role] && settings[role].reasoningEffort
    if (!effort) return
    try {
      const model = agent && agent.model
      const current = model && typeof model.current === 'function' ? model.current() : null
      if (!current || !current.provider || !current.model) return
      if (current.reasoningEffort === effort) return
      model.select({ provider: current.provider, model: current.model, reasoningEffort: effort })
    } catch (error) {
      logWarn(role + ' reasoning effort failed: ' + String(error))
    }
  }

  function roleAgentOptions(agent, role, st) {
    const settings = effectiveRoleSettings(st || loadState(agent && agent.id))
    const effort = settings[role] && settings[role].reasoningEffort
    if (!effort) return undefined
    try {
      const model = agent && agent.model
      const current = model && typeof model.current === 'function' ? model.current() : null
      if (current && current.provider && current.model) {
        return { provider: current.provider, model: current.model, reasoningEffort: effort }
      }
    } catch (error) {
      logWarn(role + ' role option lookup failed: ' + String(error))
    }
    return { reasoningEffort: effort }
  }

  const roleTimers = new Map()
  function roleTimerKey(sid, role) { return sid + ':' + role }
  function clearRoleTimeout(sid, role) {
    const key = roleTimerKey(sid, role)
    const timer = roleTimers.get(key)
    if (timer) { try { clearTimeout(timer) } catch {} roleTimers.delete(key) }
  }
  function clearAllRoleTimeouts(sid) {
    for (const role of ROLE_KEYS) clearRoleTimeout(sid, role)
  }
  function armRoleTimeout(agent, sid, role, timeoutMs) {
    clearRoleTimeout(sid, role)
    const ms = Number(timeoutMs) || 0
    if (ms <= 0) return
    const key = roleTimerKey(sid, role)
    const timer = setTimeout(() => {
      roleTimers.delete(key)
      const cur = loadState(sid)
      if (!cur) return
      if (role === 'engineer' && cur.phase !== 'engineer') return
      if (role === 'shrink' && cur.phase !== 'shrink') return
      logWarn(role + ' timeout after ' + ms + 'ms')
      try {
        if (agent && agent.status === 'running') agent.cancel({ kind: 'hook', reason: 'harness-tetralogy ' + role + ' timeout' })
      } catch (error) { logWarn(role + ' timeout cancel failed: ' + String(error)) }
    }, ms)
    try { timer.unref?.() } catch {}
    roleTimers.set(key, timer)
  }

  function isWebGuardTarget(exec) {
    try {
      const agent = exec && exec.agent
      if (!agent || !isMain(agent)) return false
      const st = loadState(agent.id)
      return !!(st && st.schemaVersion === SCHEMA_VERSION && st.phase === 'engineer')
    } catch { return false }
  }

  function capToolContent(content, cap) {
    if (!Array.isArray(content) || !Number.isFinite(cap) || cap <= 0) return null
    let textLen = 0
    for (const b of content) {
      if (b && b.type === 'text' && typeof b.text === 'string') textLen += b.text.length
    }
    if (textLen <= cap) return null
    const blocks = []
    let left = cap
    for (const b of content) {
      if (!b || typeof b !== 'object') continue
      if (b.type === 'text' && typeof b.text === 'string') {
        if (left <= 0) continue
        const part = b.text.length > left ? b.text.slice(0, left) : b.text
        left -= part.length
        blocks.push({ ...b, text: part })
      } else {
        blocks.push(b)
      }
    }
    blocks.push({
      type: 'text',
      text: `\n[Four-role research guard: output truncated from ${textLen} to ${cap} chars. Read a more specific URL or section, or use a tool that accepts a selector; do not re-read the full page.]`,
    })
    return blocks
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      if (exec && isWebGuardTarget(exec) && exec.name === 'browser_extract_text') {
        const cap = webGuardCharCaps.browser_extract_text
        const requested = Number(exec.arguments && exec.arguments.max_chars != null ? exec.arguments.max_chars : 30000)
        if (Number.isFinite(requested) && requested > cap) {
          return {
            kind: 'deny',
            reason: `browser_extract_text max_chars is capped at ${cap}. Call again with max_chars <= ${cap} and a CSS selector for the main content (for example main or article).`,
          }
        }
      }
    } catch (error) {
      logWarn('web guard pre-execute failed: ' + String(error))
    }
    return next()
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (!exec || !result || !decision || decision.kind !== 'accept') return decision
      if (Object.hasOwn(decision, 'value') || result.isError) return decision
      if (!isWebGuardTarget(exec)) return decision
      const cap = webGuardCharCaps[exec.name]
      if (!cap) return decision
      const content = decision.content ?? result.content
      const capped = capToolContent(content, cap)
      return capped ? { ...decision, content: capped } : decision
    } catch (error) {
      logWarn('web guard failed: ' + String(error))
      return decision
    }
  })

  function narratorSnapshot(request) {
    let sid = ''
    try { sid = new URL(request.url).searchParams.get('sessionId') || '' } catch {}
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(sid)) {
      return { ok: false, error: 'invalid sessionId' }
    }
    const agent = ctx.agents.get(sid)
    const st = loadState(sid)
    const isFourRole = !!(agent && isMain(agent)) || !!(st && st.schemaVersion === SCHEMA_VERSION && st.preset === MAIN_PRESET)
    const d = (st && st.digest) || {}
    const feed = Array.isArray(st && st.narratorFeed)
      ? st.narratorFeed.slice(-50).map((x) => ({ id: x.id, at: x.at, text: String(x.text || '') }))
      : []
    const last = feed[feed.length - 1]
    const allowedMaxSteps = effectiveMaxSteps(st)
    const revision = [feed.length, last ? last.at : 0, d.logCount || 0, d.tokens || 0, st && st.phase || 'idle', st && st.capHit && st.capHit.at || 0, allowedMaxSteps].join(':')
    return {
      ok: true,
      sessionId: sid,
      isFourRole,
      phase: st && st.phase || 'idle',
      tokens: Number(d.tokens || 0),
      stepCount: Number(d.stepCount || 0),
      maxSteps: allowedMaxSteps,
      maxTokens: Number(maxTokens || 0),
      loopFlag: !!d.loopFlag,
      capHit: st && st.capHit || null,
      narratorFeed: feed,
      revision,
      updatedAt: Date.now(),
    }
  }

  try {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/harness-tetralogy/narrator',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: (request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          const payload = narratorSnapshot(request)
          if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
          if (!payload.ok) return Response.json({ ok: false, error: payload.error }, { status: 400, headers })
          return Response.json(payload, { headers })
        } catch (error) {
          logWarn('narrator snapshot failed: ' + String(error))
          return Response.json({ ok: false, error: 'internal' }, { status: 500, headers })
        }
      },
    }), 'harness-tetralogy: narrator snapshot route')
  } catch (error) {
    logWarn('narrator snapshot route failed: ' + String(error))
  }

  async function createReviewTask() {
    const extra = loadExtra()
    const svc = scheduleService || (typeof ctx.get === 'function' ? ctx.get('schedule') : null)
    if (!svc || typeof svc.create !== 'function') {
      return { ok: false, error: 'schedule service is not available in this profile' }
    }
    const prompt = promptFor('secretaryReview') + '\n\n' + memoryCore.memoryHint
    const timing = { kind: 'daily', daily: { time: extra.reviewTime, time_zone: extra.reviewTimeZone } }
    const target = { kind: 'new_once', create: { agentPreset: 'secretary' } }
    if (extra.scheduleTaskId) {
      try {
        const res = await (svc.edit || svc.update)?.({ id: extra.scheduleTaskId, prompt, timing, status: 'paused' })
        if (res && (res.ok === true || res.value || res.id)) {
          return { ok: true, taskId: extra.scheduleTaskId, updated: true, paused: true }
        }
      } catch (error) { logWarn('review task update failed: ' + String(error)) }
    }
    let created
    try {
      created = await svc.create({ title: 'Memory Tetralogy review', prompt, timing, target })
    } catch (error) {
      return { ok: false, error: 'schedule create failed: ' + String(error) }
    }
    if (created && created.ok === false) return { ok: false, error: String(created.error?.message || created.error || 'schedule create failed') }
    const task = (created && (created.value || created.task)) || created || {}
    if (!task.id) return { ok: false, error: 'schedule create returned no task id' }
    let paused = false
    try {
      const res = await (svc.edit || svc.update)?.({ id: task.id, expectedUpdatedAt: task.updatedAt, status: 'paused' })
      paused = !!(res && (res.ok === true || res.value))
    } catch (error) { logWarn('review task pause failed: ' + String(error)) }
    saveExtra({ ...loadExtra(), scheduleTaskId: task.id })
    return { ok: true, taskId: task.id, created: true, paused, ...(paused ? {} : { warning: 'Task created active; pause it from Automation Tasks.' }) }
  }

  function settingsSnapshot(request) {
    let sid = ''
    try { sid = new URL(request.url).searchParams.get('sessionId') || '' } catch {}
    if (!sid) {
      return {
        ok: true,
        scope: 'global',
        roles: defaultRoleSettings(),
        maxSteps: defaultMaxSteps(),
        maxStepsLimits: { min: MAX_STEPS_MIN, max: MAX_STEPS_MAX },
        effortOptions: EFFORT_OPTIONS,
        extra: loadExtra(),
        updatedAt: Date.now(),
      }
    }
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(sid)) return { ok: false, error: 'invalid sessionId' }
    const agent = ctx.agents.get(sid)
    const st = loadState(sid)
    const isFourRole = !!(agent && isMain(agent)) || !!(st && st.schemaVersion === SCHEMA_VERSION && st.preset === MAIN_PRESET)
    return {
      ok: true,
      sessionId: sid,
      isFourRole,
      phase: (st && st.phase) || 'idle',
      roles: effectiveRoleSettings(st),
      maxSteps: effectiveMaxSteps(st),
      maxStepsLimits: { min: MAX_STEPS_MIN, max: MAX_STEPS_MAX },
      effortOptions: EFFORT_OPTIONS,
      extra: loadExtra(),
      updatedAt: Date.now(),
    }
  }

  try {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/harness-tetralogy/settings',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          if (request.method === 'GET' || request.method === 'HEAD') {
            const payload = settingsSnapshot(request)
            if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
            if (!payload.ok) return Response.json({ ok: false, error: payload.error }, { status: 400, headers })
            return Response.json(payload, { headers })
          }
          if (request.method !== 'POST') return Response.json({ ok: false, error: 'method not allowed' }, { status: 405, headers })
          let body = null
          try { body = await request.json() } catch { return Response.json({ ok: false, error: 'invalid json' }, { status: 400, headers }) }
          const sid = String(body && body.sessionId || '')
          if (body && body.action === 'createReviewTask') {
            const result = await createReviewTask()
            return Response.json({ ...result, extra: loadExtra() }, { status: result.ok ? 200 : 400, headers })
          }
          if (!sid) {
            const hasRoles = !!(body && typeof body.roles === 'object' && body.roles !== null)
            const hasMaxSteps = !!(body && body.maxSteps !== undefined)
            const hasExtra = !!(body && typeof body.extra === 'object' && body.extra !== null)
            if (!hasRoles && !hasMaxSteps && !hasExtra) {
              return Response.json({ ok: false, error: 'roles, maxSteps or extra required' }, { status: 400, headers })
            }
            if (hasExtra && body.extra.memoryDir !== undefined && !isValidMemoryDir(body.extra.memoryDir)) {
              return Response.json({ ok: false, error: 'memoryDir must be an absolute path' }, { status: 400, headers })
            }
            const next = normalizeRoleSettings(hasRoles ? body.roles : defaultRoleSettings(), configuredRoleSettings())
            const nextMaxSteps = hasMaxSteps ? normalizeMaxSteps(body.maxSteps, defaultMaxSteps()) : defaultMaxSteps()
            saveStoredRoleDefaults(next, nextMaxSteps)
            if (hasExtra) saveExtra({ ...loadExtra(), ...body.extra, prompts: { ...(loadExtra().prompts || {}), ...(body.extra.prompts || {}) } })
            return Response.json({
              ok: true,
              scope: 'global',
              roles: defaultRoleSettings(),
              maxSteps: defaultMaxSteps(),
              maxStepsLimits: { min: MAX_STEPS_MIN, max: MAX_STEPS_MAX },
              effortOptions: EFFORT_OPTIONS,
              extra: loadExtra(),
              updatedAt: Date.now(),
            }, { headers })
          }
          if (!/^[A-Za-z0-9._-]{1,200}$/.test(sid)) return Response.json({ ok: false, error: 'invalid sessionId' }, { status: 400, headers })
          const agent = ctx.agents.get(sid)
          const cur = loadState(sid)
          const isFourRole = !!(agent && isMain(agent)) || !!(cur && cur.schemaVersion === SCHEMA_VERSION && cur.preset === MAIN_PRESET)
          if (!isFourRole || !cur || cur.schemaVersion !== SCHEMA_VERSION) {
            return Response.json({ ok: false, error: 'not a Harness Tetralogy session' }, { status: 404, headers })
          }
          const hasSessionRoles = !!(body && body.roles !== undefined)
          const next = normalizeRoleSettings(hasSessionRoles ? body.roles : effectiveRoleSettings(cur), effectiveRoleSettings(cur))
          cur.roleSettings = next
          const hasSessionMaxSteps = !!(body && body.maxSteps !== undefined)
          if (hasSessionMaxSteps) {
            const priorMaxSteps = effectiveMaxSteps(cur)
            const nextMaxSteps = normalizeMaxSteps(body.maxSteps, priorMaxSteps)
            cur.maxSteps = nextMaxSteps
            if (cur.capHit && cur.capHit.kind === 'steps' && nextMaxSteps > cur.capHit.value) {
              cur.capHit = null
            }
          }
          saveState(sid, cur)
          if (hasSessionMaxSteps && agent && cur.phase === 'engineer') {
            const d = ensureDigest(cur)
            if (d.stepCount >= effectiveMaxSteps(cur)) maybeCap(agent, cur, d)
          }
          if (agent && hasSessionRoles) {
            if (cur.phase === 'engineer' || cur.phase === 'shrink') applyModelEffort(agent, cur.phase, cur)
            if (cur.phase === 'engineer') {
              clearRoleTimeout(sid, 'engineer')
              armRoleTimeout(agent, sid, 'engineer', roleTimeoutMs(cur, 'engineer'))
            } else if (cur.phase === 'shrink') {
              clearRoleTimeout(sid, 'shrink')
              armRoleTimeout(agent, sid, 'shrink', roleTimeoutMs(cur, 'shrink'))
            }
          }
          return Response.json({
            ok: true,
            sessionId: sid,
            isFourRole: true,
            phase: cur.phase || 'idle',
            roles: effectiveRoleSettings(cur),
            maxSteps: effectiveMaxSteps(cur),
            maxStepsLimits: { min: MAX_STEPS_MIN, max: MAX_STEPS_MAX },
            effortOptions: EFFORT_OPTIONS,
            extra: loadExtra(),
            updatedAt: Date.now(),
          }, { headers })
        } catch (error) {
          logWarn('role settings route failed: ' + String(error))
          return Response.json({ ok: false, error: 'internal' }, { status: 500, headers })
        }
      },
    }), 'harness-tetralogy: role settings route')
  } catch (error) {
    logWarn('role settings route failed: ' + String(error))
  }

  function memoryState(extraFields = {}) {
    const nb = memoryCore.listNotebook()
    const dr = memoryCore.listDrafts()
    return { ...extraFields, ok: true, topics: nb.topics, drafts: dr.drafts, factsTotal: nb.total, draftsTotal: dr.total }
  }
  function secretarySnapshotFor(sid) {
    const all = memoryCore.listDrafts().drafts
    const drafts = all
      .filter((d) => d && d.sessionId === sid)
      .slice()
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    const sec = loadSec()
    const s = sec.sessions[sid] || {}
    const pendingPairs = (s.pairs || []).filter((p) => p && p.answer != null).length
    const extra = loadExtra()
    return {
      ok: true,
      sessionId: sid,
      drafts,
      pendingPairs,
      threshold: extra.secretaryEveryPairs,
      lastRunAt: Number(s.lastRunAt) || 0,
      lastRunSummary: String(s.lastRunSummary || ''),
      updatedAt: Date.now(),
    }
  }
  function secretarySnapshot(request) {
    let sid = ''
    try { sid = new URL(request.url).searchParams.get('sessionId') || '' } catch {}
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(sid)) return { ok: false, error: 'invalid sessionId' }
    return secretarySnapshotFor(sid)
  }
  try {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/harness-tetralogy/secretary',
      methods: ['GET', 'HEAD', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          if (request.method === 'POST') {
            let body = null
            try { body = await request.json() } catch { return Response.json({ ok: false, error: 'invalid json' }, { status: 400, headers }) }
            const sid = String(body && body.sessionId || '')
            if (!/^[A-Za-z0-9._-]{1,200}$/.test(sid)) return Response.json({ ok: false, error: 'invalid sessionId' }, { status: 400, headers })
            if (String(body && body.action || '') !== 'wake') return Response.json({ ok: false, error: 'unknown action' }, { status: 400, headers })
            const agent = ctx.agents.get(sid)
            const st = loadState(sid)
            const isFourRole = !!(agent && isMain(agent)) || !!(st && st.schemaVersion === SCHEMA_VERSION && st.preset === MAIN_PRESET)
            if (!isFourRole || !st || st.schemaVersion !== SCHEMA_VERSION) {
              return Response.json({ ok: false, error: 'not a Harness Tetralogy session' }, { status: 404, headers })
            }
            const result = await wakeSecretaryNow(sid)
            if (!result.ok) {
              const status = result.reason === 'busy' || result.reason === 'no-agent' ? 409 : 400
              return Response.json({ ...result, snapshot: secretarySnapshotFor(sid) }, { status, headers })
            }
            return Response.json({ ok: true, ...result, snapshot: secretarySnapshotFor(sid) }, { headers })
          }
          const payload = secretarySnapshot(request)
          if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
          if (!payload.ok) return Response.json({ ok: false, error: payload.error }, { status: 400, headers })
          return Response.json(payload, { headers })
        } catch (error) {
          logWarn('secretary snapshot failed: ' + String(error))
          return Response.json({ ok: false, error: 'internal' }, { status: 500, headers })
        }
      },
    }), 'harness-tetralogy: secretary snapshot route')
  } catch (error) {
    logWarn('secretary snapshot route failed: ' + String(error))
  }
  try {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/harness-tetralogy/memory',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const headers = { 'cache-control': 'no-store' }
        try {
          if (request.method === 'GET' || request.method === 'HEAD') {
            if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
            return Response.json(memoryState({ extra: loadExtra() }), { headers })
          }
          if (request.method !== 'POST') return Response.json({ ok: false, error: 'method not allowed' }, { status: 405, headers })
          let body = null
          try { body = await request.json() } catch { return Response.json({ ok: false, error: 'invalid json' }, { status: 400, headers }) }
          const action = String(body && body.action || '')
          let result
          switch (action) {
            case 'updateFact': result = memoryCore.updateFact(String(body.id || ''), { text: body.text, topic: body.topic }); break
            case 'deleteFact': result = memoryCore.deleteFact(String(body.id || '')); break
            case 'saveDraft': result = memoryCore.saveDraft(String(body.id || ''), { text: body.text, topic: body.topic }); break
            case 'updateDraft': result = memoryCore.updateDraft(String(body.id || ''), { text: body.text, topic: body.topic }); break
            case 'deleteDraft': result = memoryCore.deleteDraft(String(body.id || '')); break
            case 'createReviewTask': result = await createReviewTask(); break
            default: return Response.json({ ok: false, error: 'unknown action' }, { status: 400, headers })
          }
          const payload = memoryState({ ...result, action, extra: loadExtra() })
          return Response.json(payload, { status: result && result.ok ? 200 : 400, headers })
        } catch (error) {
          logWarn('memory route failed: ' + String(error))
          return Response.json({ ok: false, error: 'internal' }, { status: 500, headers })
        }
      },
    }), 'harness-tetralogy: memory ui route')
  } catch (error) {
    logWarn('memory ui route failed: ' + String(error))
  }

  // Boot recovery: an interrupted task never resumes by itself.
  try {
    for (const f of fs.readdirSync(STATE_DIR).filter((n) => n.endsWith('.json'))) {
      const sid = f.slice(0, -5)
      const st = loadState(sid)
      if (st && st.schemaVersion === SCHEMA_VERSION && st.phase !== 'idle') {
        st.lastInterrupted = { phase: st.phase, at: Date.now() }
        st.phase = 'idle'
        saveState(sid, st)
      }
    }
  } catch {}

  function applyPhase(agent, phase) {
    const prev = phaseByAgent.get(agent.id)
    if (prev) {
      try { prev.promptDispose?.() } catch {}
      try { prev.restrictDispose?.() } catch {}
      try { prev.guardDispose?.() } catch {}
    }
    const rec = { phase }
    if (phase === 'engineer' || phase === 'shrink') applyModelEffort(agent, phase)
    if (phase === 'engineer') {
      // A complete section keeps the main-agent base prompt (whose long
      // system text stalls the current OmniRoute route when tools are present)
      // out of the engineer request; tool schemas still come from the preset.
      rec.promptDispose = agent.ctx.systemPrompt.section({
        name: 'harness-tetralogy-persona',
        order: 10,
        complete: true,
        text: promptFor('engineer') + '\n\n' + memoryCore.memoryHint,
      })
    } else if (phase === 'shrink') {
      rec.promptDispose = agent.ctx.systemPrompt.section({
        name: 'harness-tetralogy-persona',
        order: 10,
        complete: true,
        text: promptFor('shrink'),
      })
      try {
        rec.restrictDispose = agent.ctx.tools.restrict({ allow: [] })
      } catch (error) {
        logWarn('restrict shrink failed: ' + String(error))
      }
      try {
        rec.guardDispose = agent.ctx.tools.guard((exec) => {
          if (!exec || !exec.agent) return undefined
          const current = phaseByAgent.get(exec.agent.id)
          if (current && current.phase === 'shrink') {
            return { reason: 'ابزارها در فاز روان‌شناس غیرفعال است.' }
          }
          return undefined
        })
      } catch (error) {
        logWarn('guard shrink failed: ' + String(error))
      }
    }
    phaseByAgent.set(agent.id, rec)
  }

  function cancelActiveNarrator(sid, reason) {
    const rec = narratorActive.get(sid)
    if (!rec) return
    narratorActive.delete(sid)
    logInfo('cancelling active narrator: ' + reason)
    try { rec.ac?.abort?.() } catch {}
    try { rec.activation?.dispose?.() } catch {}
  }

  function disposeAgent(agent) {
    try { clearAllRoleTimeouts(agent.id) } catch {}
    try { cancelActiveNarrator(agent.id, 'agent disposed') } catch {}
    const prev = phaseByAgent.get(agent.id)
    if (!prev) return
    try { prev.promptDispose?.() } catch {}
    try { prev.restrictDispose?.() } catch {}
    try { prev.guardDispose?.() } catch {}
    phaseByAgent.delete(agent.id)
  }

  function buildBundle(st) {
    const lines = []
    lines.push('[درخواست اصلی کاربر]', st.originalPrompt || '')
    if (st.steers && st.steers.length) {
      lines.push('', '[پیام‌های میان‌راهی کاربر]')
      for (const s of st.steers) lines.push('- ' + (s.text || ''))
    }
    lines.push('', '[گزارش مهندس]', st.engineerReport || '(گزارش متنی از مهندس ثبت نشد.)')
    if (st.stopped) lines.push('', '[وضعیت توقف]', 'کار مهندس با درخواست توقف کاربر قطع شد.')
    if (st.capHit) lines.push('', '[سقف]', 'سقف ' + st.capHit.kind + ' پر شد (مقدار ' + st.capHit.value + ' از ' + st.capHit.limit + ').')
    lines.push('', '[دستور]', 'تو روان‌شناس این سیستم هستی و پاسخ نهایی را به زبان کاربر و مطابق پرسونای خودت بده. اگر مهندس متوقف شده یا گزارش کامل نیست، صادقانه بگو. لازم نیست دربارهٔ نداشتن ابزار یا «فقط منتقل‌کردن حرف‌های مهندس» حرفی بزنی؛ مستقیم حکم نهایی را بده. هرگز ابزار یا tool call تولید نکن.')
    return lines.join('\n')
  }

  function fallbackReport(st) {
    const parts = ['مهندس گزارش متنی ننوشت.']
    parts.push(`تعداد فراخوانی ابزارها: ${st.toolCalls || 0}.`)
    if (st.lastTool) parts.push('آخرین ابزار: ' + (st.lastTool.name || '?') + ' — ' + trunc(st.lastTool.args || '', 300))
    if (st.stopped) parts.push('کار با درخواست توقف قطع شد.')
    return parts.join('\n')
  }

  function finishWithoutShrink(agent, st) {
    const sid = agent.id
    cancelActiveNarrator(sid, 'shrink disabled')
    clearRoleTimeout(sid, 'engineer')
    clearRoleTimeout(sid, 'shrink')
    st.phase = 'idle'
    st.finishedAt = Date.now()
    st.triggerId = null
    saveState(sid, st)
    applyPhase(agent, 'engineer')
    const pending = st.pendingUserPrompts || []
    if (pending.length) {
      const next = pending.shift()
      saveState(sid, st)
      setTimeout(() => {
        const cur = loadState(sid)
        if (!cur || cur.phase !== 'idle') return
        const ag = ctx.agents.get(sid)
        if (!ag) return
        try { ag.followup(makeUserMessage(next.text || '')) } catch (error) { logWarn('pending prompt replay failed: ' + String(error)) }
      }, 80)
    }
  }

  function startShrink(agent, st) {
    const sid = agent.id
    if (!roleEnabled(st, 'shrink')) { finishWithoutShrink(agent, st); return }
    cancelActiveNarrator(sid, 'shrink start')
    clearRoleTimeout(sid, 'engineer')
    st.phase = 'shrink'
    st.bundleText = buildBundle(st)
    st.shrinkStartedAt = Date.now()
    const priorEngineerFinal = st.latency && st.latency.engineerFinalAt ? st.latency.engineerFinalAt : null
    st.latency = { ...defaultLatency(), engineerFinalAt: priorEngineerFinal, engineerTurnEndAt: st.shrinkStartedAt }
    st.triggerId = null
    saveState(sid, st)
    applyPhase(agent, 'shrink')
    armRoleTimeout(agent, sid, 'shrink', roleTimeoutMs(st, 'shrink'))
    const notice = makeNoticeMessage('[درون‌سیستمی] نوبت روان‌شناس')
    const trigger = makeUserMessage('[harness-tetralogy phase trigger]')
    st.internalNoticeIds = [...(st.internalNoticeIds || []), notice.id]
    st.triggerId = trigger.id
    saveState(sid, st)
    // Do not force an extra secretary run when shrink starts; the slower
    // batch/debounce cadence drains it, and the turn end forces one final flush.
    // The turn/end event fires while the driver still owns the running phase;
    // queue the wake-up after the driver has become idle.
    setTimeout(() => {
      const current = loadState(sid)
      if (!current || current.phase !== 'shrink') return
      try { agent.inject(notice) } catch (error) { logWarn('inject shrink notice failed: ' + String(error)) }
      try { agent.followup(trigger) } catch (error) { logWarn('followup shrink failed: ' + String(error)) }
    }, 50)
  }

  function restrictRoleTools(agent, preset) {
    if (!agent || !agent.ctx || !agent.ctx.tools || !preset) return null
    let filter = null
    if (preset === 'narrator') {
      filter = { allow: [] }
    } else if (preset === 'secretary') {
      const allow = SECRETARY_TOOLS.filter((name) => {
        try { return !!agent.ctx.tools.get(name, agent) } catch { return false }
      })
      if (allow.length) filter = { allow }
    }
    if (!filter) return null
    try {
      return agent.ctx.tools.restrict(filter)
    } catch (error) {
      logWarn('role tool restriction failed (' + preset + '): ' + String(error))
      return null
    }
  }

  ctx.on('agent/created', async ({ agent, source }) => {
    try {
      const preset = agent && agent.session && agent.session.header && agent.session.header.agentPreset
      const roleDispose = restrictRoleTools(agent, preset)
      if (roleDispose) roleToolDisposers.set(agent.id, roleDispose)
    } catch (error) {
      logWarn('memory writer restriction failed: ' + String(error))
    }
    if (!isMain(agent)) return
    try { ctx.approval.setPolicy(agent, 'never') } catch (error) { logWarn('approval policy failed: ' + String(error)) }
    let st = loadState(agent.id)
    if (!st || st.schemaVersion !== SCHEMA_VERSION) {
      st = freshState(agent.id)
      saveState(agent.id, st)
    } else if (!['idle', 'engineer', 'shrink'].includes(st.phase)) {
      st.lastInterrupted = { phase: st.phase, at: Date.now() }
      st.phase = 'idle'
      saveState(agent.id, st)
    }
    applyPhase(agent, st.phase === 'shrink' ? 'shrink' : 'engineer')
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    if (!agent) return
    const disposeMemory = memoryWriterDisposers.get(agent.id)
    if (disposeMemory) {
      try { disposeMemory() } catch {}
      memoryWriterDisposers.delete(agent.id)
    }
    const disposeRole = roleToolDisposers.get(agent.id)
    if (disposeRole) {
      try { disposeRole() } catch {}
      roleToolDisposers.delete(agent.id)
    }
    disposeAgent(agent)
  }, { global: true })


  function maybeCap(agent, st, d) {
    if (st.capHit) return
    const allowedMaxSteps = effectiveMaxSteps(st)
    const hit = d.tokens >= maxTokens
      ? { kind: 'tokens', value: d.tokens, limit: maxTokens }
      : d.stepCount >= allowedMaxSteps
        ? { kind: 'steps', value: d.stepCount, limit: allowedMaxSteps }
        : null
    if (!hit) return
    st.capHit = { ...hit, at: Date.now() }
    saveState(agent.id, st)
    logWarn('cap hit on ' + agent.id + ': ' + JSON.stringify(hit))
    try {
      if (agent.status === 'running') agent.cancel({ kind: 'hook', reason: 'harness-tetralogy ' + hit.kind + ' cap' })
    } catch (error) {
      logWarn('cap cancel failed: ' + String(error))
    }
  }

  async function wakeNarrator(st) {
    const d = ensureDigest(st)
    const sid = st.userSessionId
    const agent = ctx.agents.get(sid)
    if (!agent) { d.narratorInFlight = false; return }
    if (!roleEnabled(st, 'narrator')) { d.narratorInFlight = false; return }
    const triggeredLogCount = d.logCount || 0
    d.narratorInFlight = true
    saveState(sid, st)
    let timer = null
    let ac = null
    try {
      const extra = loadExtra()
      const builtDigest = buildNarratorDigest(st, extra)
      const digest = builtDigest.text
      const narratorPrompt = promptFor('narrator')
      const prompt = `[پرامت کاربر]\n${trunc(st.originalPrompt || '', extra.narratorUserPromptMaxChars)}\n\n[ورودی ناظر]\n${digest}\n\n[دستور]\n${narratorPrompt}`
      ac = new AbortController()
      const narratorOptions = roleAgentOptions(agent, 'narrator', st)
      const narratorTimeoutMsNow = roleTimeoutMs(st, 'narrator') || narratorTimeoutMs
      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        parent: agent,
        prompt: [{ type: 'text', text: prompt }],
        agentPreset: 'narrator',
        label: 'narrator',
        delivery: 'caller',
        signal: ac.signal,
        ...(narratorOptions ? { agentOptions: narratorOptions } : {}),
      })
      const activeRecord = { ac, activation, at: Date.now() }
      narratorActive.set(sid, activeRecord)
      const resultPromise = Promise.resolve(activation.result).catch((error) => ({ __error: error }))
      const timeoutPromise = new Promise((resolve) => { timer = setTimeout(() => resolve({ __timeout: true }), narratorTimeoutMsNow) })
      const result = await Promise.race([resultPromise, timeoutPromise])
      if (!result || result.__timeout) {
        logWarn('narrator timeout after ' + narratorTimeoutMsNow + 'ms')
        try { activation.dispose?.() } catch {}
        d.lastNarratorAt = Date.now()
        d.lastNarratorLogCount = triggeredLogCount
        saveState(sid, st)
        return
      }
      if (result.__error) throw result.__error
      let text = (textOf(result.output) || '').trim()
      if (!text || /^SILENT/i.test(text) || /سکوت/.test(text)) {
        d.lastNarratorLogCount = triggeredLogCount
        d.lastNarratorAt = Date.now()
        saveState(sid, st)
        return
      }
      if (text.startsWith('[راوی]')) text = text.slice(6).trim()
      else if (text.startsWith('**راوی**')) text = text.replace(/^\*\*راوی\*\*[:\s]*/, '').trim()
      const live = loadState(sid)
      if (text && live && live.phase === 'engineer') {
        d.narratorHistory = [...(d.narratorHistory || []), trunc(text, 2000)].slice(-50)
        d.lastSlice = trunc(builtDigest.fresh, 30000)
        st.narratorFeed = [...(st.narratorFeed || []), { id: randomUUID(), at: Date.now(), text }].slice(-50)
      }
      d.lastNarratorLogCount = triggeredLogCount
      d.lastNarratorAt = Date.now()
      saveState(sid, st)
    } catch (error) {
      logWarn('narrator wake: ' + String(error))
      d.lastNarratorLogCount = triggeredLogCount
      saveState(sid, st)
    } finally {
      if (timer) clearTimeout(timer)
      if (narratorActive.get(sid)?.ac === ac) narratorActive.delete(sid)
      d.narratorInFlight = false
      saveState(sid, st)
    }
  }

  const SEC_PATH = path.join(STATE_DIR, 'secretary-state.json')
  const secRunning = new Set()
  function loadSec() {
    try { return JSON.parse(fs.readFileSync(SEC_PATH, 'utf8')) } catch { return { sessions: {} } }
  }
  function saveSec(sec) {
    ensureDir()
    const tmp = SEC_PATH + '.tmp-' + process.pid + '-' + Date.now()
    fs.writeFileSync(tmp, JSON.stringify(sec, null, 2))
    fs.renameSync(tmp, SEC_PATH)
  }

  const SEC_KIND_LABELS = {
    user: 'پیام کاربر',
    'engineer-text': 'متن مهندس',
    'engineer-reasoning': 'فکر مهندس',
    'engineer-tool': 'فراخوانی ابزار مهندس',
    'engineer-result': 'نتیجهٔ ابزار مهندس',
    'final-answer': 'پاسخ نهایی روان‌شناس',
  }
  const SEC_KIND_LIMITS = {
    user: 4000,
    'engineer-text': 4000,
    'engineer-reasoning': 1800,
    'engineer-tool': 1600,
    'engineer-result': 2400,
    'final-answer': 4000,
  }

  function recordSecEvent(sid, kind, text, at = Date.now()) {
    const stateNow = loadState(sid)
    if (!stateNow || stateNow.schemaVersion !== SCHEMA_VERSION || !roleEnabled(stateNow, 'secretary')) return
    if (kind !== 'user' && kind !== 'final-answer') return
    const t = String(text ?? '').trim()
    if (!t) return
    const clipped = trunc(t, SEC_KIND_LIMITS[kind] || 4000)
    const sec = loadSec()
    const s = sec.sessions[sid] || { pairs: [], lastActivityAt: 0, lastRunAt: 0, nextSeq: 1 }
    if (!Array.isArray(s.pairs)) s.pairs = []
    if (!s.nextSeq) s.nextSeq = s.pairs.length + 1
    if (kind === 'user') {
      s.pairs.push({ id: randomUUID(), seq: s.nextSeq, user: clipped, at, answer: null, answeredAt: null })
      s.nextSeq += 1
    } else {
      for (let i = s.pairs.length - 1; i >= 0; i--) {
        if (s.pairs[i] && s.pairs[i].answer == null) {
          s.pairs[i].answer = clipped
          s.pairs[i].answeredAt = at
          break
        }
      }
    }
    if (s.pairs.length > 500) s.pairs = s.pairs.slice(-500)
    s.lastActivityAt = at
    sec.sessions[sid] = s
    saveSec(sec)
  }

  function pickPacketEntries(pending) {
    const out = []
    let chars = 0
    for (const e of pending) {
      const len = (e.text || '').length + 80
      if (out.length > 0 && chars + len > secMaxChars) break
      out.push(e)
      chars += len
      if ((e.text || '').length > secMaxChars) break
    }
    return out.length ? out : pending.slice(0, 1)
  }

  function packetText(sid, entries) {
    const parts = ['# بستهٔ حافظه', 'session: ' + sid]
    for (const e of entries) {
      const label = SEC_KIND_LABELS[e.kind] || 'یادداشت'
      parts.push('', '## ' + label, e.text || '')
    }
    return parts.join('\n')
  }

  async function maybeSecretary(sid) {
    if (secRunning.has(sid)) return
    const agent = ctx.agents.get(sid)
    if (!agent) return
    const sec = loadSec()
    const s = sec.sessions[sid]
    if (!s || !Array.isArray(s.pairs)) return
    const st = loadState(sid)
    if (!st || st.schemaVersion !== SCHEMA_VERSION || !roleEnabled(st, 'secretary')) return
    const now = Date.now()
    const extra = loadExtra()
    const threshold = Math.max(1, Number(extra.secretaryEveryPairs) || 20)
    const completed = s.pairs.filter((p) => p && p.answer != null)
    if (completed.length < threshold) return
    const lastRunAt = Number(s.lastRunAt) || 0
    if (lastRunAt && (now - lastRunAt) < 60000) return
    if (s.lastErrorAt && (now - s.lastErrorAt) < secRetryMs) return
    secRunning.add(sid)
    let result = null
    try {
      result = await runSecretary(agent, sid, s, threshold)
    } catch (error) {
      logWarn('secretary failed: ' + String(error))
    } finally {
      secRunning.delete(sid)
    }
    const ok = !!(result && result.ok)
    if (!ok) {
      try {
        const sec2 = loadSec()
        const cur = sec2.sessions[sid]
        if (cur) { cur.lastErrorAt = Date.now(); saveSec(sec2) }
      } catch (error) { logWarn('secretary error mark: ' + String(error)) }
    }
  }

  // Manual wake from the session settings popup: ignore the cadence threshold,
  // the 60-second cooldown, and read every unread completed Q/A pair in batches.
  async function wakeSecretaryNow(sid) {
    if (secRunning.has(sid)) return { ok: false, reason: 'busy', error: 'Secretary is already running for this session' }
    const agent = ctx.agents.get(sid)
    if (!agent) return { ok: false, reason: 'no-agent', error: 'Session agent is not available' }
    const st = loadState(sid)
    const isFourRole = isMain(agent) || !!(st && st.schemaVersion === SCHEMA_VERSION && st.preset === MAIN_PRESET)
    if (!st || st.schemaVersion !== SCHEMA_VERSION || !isFourRole) {
      return { ok: false, reason: 'not-four-role', error: 'Not a Harness Tetralogy session' }
    }
    if (!roleEnabled(st, 'secretary')) {
      return { ok: false, reason: 'disabled', error: 'Secretary is disabled for this session' }
    }
    const sec0 = loadSec()
    const s0 = sec0.sessions[sid]
    const pending0 = s0 && Array.isArray(s0.pairs) ? s0.pairs.filter((p) => p && p.answer != null) : []
    const waiting0 = s0 && Array.isArray(s0.pairs) ? s0.pairs.filter((p) => p && p.answer == null).length : 0
    if (!pending0.length) {
      return { ok: true, woke: false, reason: 'no-pending', processedPairs: 0, batches: 0, draftsAdded: 0, draftsSkipped: 0, pendingPairs: 0, waitingForAnswer: waiting0 }
    }
    secRunning.add(sid)
    let batches = 0
    let processedPairs = 0
    let draftsAdded = 0
    let draftsSkipped = 0
    try {
      while (true) {
        const sec = loadSec()
        const s = sec.sessions[sid]
        const pending = s && Array.isArray(s.pairs) ? s.pairs.filter((p) => p && p.answer != null) : []
        if (!pending.length) break
        const result = await runSecretary(agent, sid, s, Infinity)
        if (!result || !result.ok) {
          return {
            ok: false,
            reason: 'run-failed',
            error: (result && result.error) || 'Secretary run failed',
            processedPairs, batches, draftsAdded, draftsSkipped,
            pendingPairs: pending.length,
            waitingForAnswer: waiting0,
          }
        }
        batches += 1
        processedPairs += Number(result.sent || 0)
        draftsAdded += Number(result.added || 0)
        draftsSkipped += Number(result.skipped || 0)
        if (!Number(result.sent || 0)) break
      }
    } catch (error) {
      return {
        ok: false,
        reason: 'run-failed',
        error: String((error && error.message) || error),
        processedPairs, batches, draftsAdded, draftsSkipped,
        waitingForAnswer: waiting0,
      }
    } finally {
      secRunning.delete(sid)
    }
    const secFinal = loadSec()
    const cur = secFinal.sessions[sid]
    if (cur) {
      cur.lastRunSummary = `manual wake: ${processedPairs} Q/A, drafts +${draftsAdded}, skipped ${draftsSkipped}`
      saveSec(secFinal)
    }
    const remaining = cur && Array.isArray(cur.pairs) ? cur.pairs.filter((p) => p && p.answer != null).length : 0
    const waiting = cur && Array.isArray(cur.pairs) ? cur.pairs.filter((p) => p && p.answer == null).length : 0
    return {
      ok: true,
      woke: true,
      processedPairs, batches, draftsAdded, draftsSkipped,
      pendingPairs: remaining,
      waitingForAnswer: waiting,
    }
  }

  function parseDraftItems(rawText) {
    let raw = String(rawText || '').trim()
    if (!raw || /^هیچ\s*$/u.test(raw) || raw === '[]') return { ok: true, items: [] }
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    const start = raw.indexOf('[')
    const end = raw.lastIndexOf(']')
    if (start < 0 || end <= start) return { ok: false, error: 'secretary output was not a JSON array' }
    try {
      const arr = JSON.parse(raw.slice(start, end + 1))
      if (!Array.isArray(arr)) return { ok: false, error: 'secretary output was not an array' }
      const items = []
      for (const item of arr) {
        const text = String((item && (item.text ?? item.fact)) || '').trim()
        if (!text) continue
        const topic = String((item && item.topic) || '').trim() || 'General'
        items.push({ topic, text })
      }
      return { ok: true, items }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  }

  async function runSecretary(agent, sid, s, threshold) {
    const completed = (s.pairs || []).filter((p) => p && p.answer != null)
    const selected = []
    let chars = 0
    const maxPairs = Number.isFinite(Number(threshold)) && Number(threshold) > 0 ? Number(threshold) : Infinity
    for (const p of completed) {
      const nextLen = String(p.user || '').length + String(p.answer || '').length + 120
      if (selected.length && chars + nextLen > secMaxChars) break
      selected.push(p)
      chars += nextLen
      if (selected.length >= maxPairs) break
    }
    if (!selected.length) return { ok: false, error: 'no completed pairs selected' }
    const st = loadState(sid)
    const sec = loadSec()
    const current = sec.sessions[sid]
    if (!current) return { ok: false, error: 'secretary state missing' }
    const blocks = selected.map((p, i) => `## ${i + 1}\n[پرسش کاربر]\n${p.user || ''}\n\n[پاسخ نهایی]\n${p.answer || ''}`).join('\n\n')
    const prompt = `[بستهٔ منشی]\n${blocks}\n\n[دستور منشی]\n${promptFor('secretaryExtract')}`
    let timer = null
    try {
      const ac = new AbortController()
      const parentCwd = (agent && agent.session && agent.session.header && agent.session.header.cwd) || process.cwd()
      const secretaryOptions = roleAgentOptions(agent, 'secretary', st)
      const secretaryTimeoutMsNow = roleTimeoutMs(st, 'secretary') || secTimeoutMs
      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        parent: agent,
        cwd: parentCwd,
        prompt: [{ type: 'text', text: prompt }],
        agentPreset: 'secretary',
        label: 'secretary',
        delivery: 'caller',
        signal: ac.signal,
        ...(secretaryOptions ? { agentOptions: secretaryOptions } : {}),
      })
      const child = ctx.agents.get(activation.childId)
      if (child) {
        try { ctx.approval.setPolicy(child, 'never') } catch (error) { logWarn('secretary approval: ' + String(error)) }
        try { child.session.append('sandbox/mode', { mode: 'workspace-write' }) } catch (error) { logWarn('secretary sandbox: ' + String(error)) }
      }
      const resultPromise = Promise.resolve(activation.result).catch((error) => ({ __error: error }))
      const timeoutPromise = new Promise((resolve) => { timer = setTimeout(() => resolve({ __timeout: true }), secretaryTimeoutMsNow) })
      const result = await Promise.race([resultPromise, timeoutPromise])
      if (!result || result.__timeout) {
        try { activation.dispose?.() } catch {}
        return { ok: false, error: 'secretary timeout' }
      }
      if (result.__error) throw result.__error
      const parsed = parseDraftItems(textOf(result.output))
      if (!parsed.ok) throw new Error(parsed.error)
      const header = (agent && agent.session && agent.session.header) || {}
      const added = memoryCore.addDrafts({
        sessionId: sid,
        sessionTitle: String(header.title || header.sessionTitle || ''),
        items: parsed.items,
      })
      const sec2 = loadSec()
      const cur = sec2.sessions[sid]
      if (!cur) return { ok: false, error: 'secretary state missing' }
      const sentIds = new Set(selected.map((p) => p.id))
      cur.pairs = (cur.pairs || []).filter((p) => !sentIds.has(p.id))
      cur.lastRunAt = Date.now()
      cur.lastRunSummary = `drafts +${added.added || 0}, skipped ${added.skipped || 0}`
      delete cur.lastErrorAt
      sec2.sessions[sid] = cur
      saveSec(sec2)
      return { ok: true, sent: selected.length, added: Number(added.added || 0), skipped: Number(added.skipped || 0) }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function tick() {
    for (const [sidKey, st0] of stateCache.entries()) {
      if (!st0 || st0.schemaVersion !== SCHEMA_VERSION) continue
      void maybeSecretary(sidKey)
      if (st0.phase !== 'engineer') continue
      const d = ensureDigest(st0)
      if (d.narratorInFlight || !roleEnabled(st0, 'narrator')) continue
      if (((d.logCount || 0) - (d.lastNarratorLogCount || 0)) < narratorLogBatch) continue
      void wakeNarrator(st0)
    }
  }
  const tickTimer = setInterval(() => {
    try { tick() } catch (error) { logWarn('tick: ' + String(error)) }
  }, 4000)
  try {
    ctx.effect?.(() => () => {
      try { clearInterval(tickTimer) } catch {}
      for (const rec of phaseByAgent.values()) {
        try { rec.promptDispose?.() } catch {}
        try { rec.restrictDispose?.() } catch {}
        try { rec.guardDispose?.() } catch {}
      }
      phaseByAgent.clear()
      for (const dispose of memoryWriterDisposers.values()) { try { dispose?.() } catch {} }
      memoryWriterDisposers.clear()
      for (const dispose of memoryToolDisposers) { try { dispose?.() } catch {} }
      memoryToolDisposers.length = 0
      for (const dispose of roleToolDisposers.values()) { try { dispose?.() } catch {} }
      roleToolDisposers.clear()
      for (const rec of narratorActive.values()) {
        try { rec.ac?.abort?.() } catch {}
        try { rec.activation?.dispose?.() } catch {}
      }
      narratorActive.clear()
      for (const timer of roleTimers.values()) { try { clearTimeout(timer) } catch {} }
      roleTimers.clear()
      reentry.clear()
    })
  } catch (error) { logWarn('cleanup effect failed: ' + String(error)) }

  ctx.on('agent/pre-step', async (payload, next) => {
    const agent = payload && payload.agent
    if (!isMain(agent)) return next()
    const sid = agent.id
    const st = loadState(sid)
    const messages = payload.messages || []

    // Our own shrink trigger: strip it, keep the notice so the step has a model call.
    if (st && st.schemaVersion === SCHEMA_VERSION && st.triggerId && messages.some((m) => m && m.id === st.triggerId)) {
      const base = await next()
      if (base.kind === 'enter') {
        return { ...base, messages: (base.messages || []).filter((m) => !m || m.id !== st.triggerId) }
      }
      return base
    }

    const userMessages = messages.filter((m) => m && m.role === 'user' && m.source && m.source.kind === 'user' && !isInternalUserText(messageText(m)))
    const userText = userMessages.map(messageText).join('\n\n').trim()

    if (!st || st.schemaVersion !== SCHEMA_VERSION || st.phase === 'idle') {
      if (!userText) return next()
      const fresh = freshState(sid)
      fresh.phase = 'engineer'
      fresh.taskId = randomUUID()
      fresh.startedAt = Date.now()
      fresh.originalPrompt = userText
      fresh.seenUserIds = userMessages.map((m) => m.id)
      if (st && st.schemaVersion === SCHEMA_VERSION) {
        fresh.narratorFeed = Array.isArray(st.narratorFeed) ? st.narratorFeed.slice(-50) : []
        if (st.roleSettings) fresh.roleSettings = st.roleSettings
        if (st.maxSteps !== undefined && st.maxSteps !== null && st.maxSteps !== '') fresh.maxSteps = st.maxSteps
      }
      saveState(sid, fresh)
      applyPhase(agent, 'engineer')
      clearRoleTimeout(sid, 'shrink')
      armRoleTimeout(agent, sid, 'engineer', roleTimeoutMs(fresh, 'engineer'))
      return next()
    }

    if (st.phase === 'engineer' && userMessages.length) {
      let changed = false
      for (const m of userMessages) {
        if (!m.id || st.seenUserIds.includes(m.id)) continue
        st.seenUserIds.push(m.id)
        st.steers.push({ text: messageText(m), at: Date.now() })
        changed = true
      }
      if (changed) saveState(sid, st)
    }
    return next()
  })

  function filterEngineerMessages(msgs, st) {
    const skip = new Set([...(st.internalNoticeIds || []), st.triggerId].filter(Boolean))
    return (msgs || []).filter((m) => !(m && m.id && skip.has(m.id)))
  }

  function mergeMessages(items) {
    const out = []
    for (const item of items) {
      if (!item || !item.text || !item.text.trim()) continue
      const role = item.role
      const last = out[out.length - 1]
      if (last && last.role === role) {
        last.text = last.text + '\n\n---\n\n' + item.text
      } else {
        out.push({ role, text: item.text })
      }
    }
    return out.map((x) => x.role === 'user' ? makeUserMessage(x.text) : makeAssistantMessage(x.text))
  }

  function buildShrinkMessages(msgs, st) {
    const keepShrink = new Set(st.shrinkMsgIds || [])
    const bundledUserTexts = new Set([
      String(st.originalPrompt || '').trim(),
      ...(Array.isArray(st.steers) ? st.steers.map((x) => String((x && x.text) || '').trim()) : []),
    ].filter(Boolean))
    const items = []
    for (const m of msgs || []) {
      if (!m || !m.role) continue
      if (m.role === 'system') {
        items.push(m)
        continue
      }
      if (m.role === 'developer') {
        // Tool updates are history for the main agent; the shrink phase gets no tools at all.
        if (m.source && m.source.kind === 'tool-registry') continue
        items.push(m)
        continue
      }
      if (m.role === 'user') {
        if (!m.source || m.source.kind !== 'user') continue
        const text = allText(m).trim()
        if (!text || isInternalUserText(text)) continue
        // The bundle already carries the original prompt and every steer;
        // keeping those same messages again in user history both wastes
        // tokens and breaks a stable cached prefix.
        if (bundledUserTexts.has(text)) continue
        items.push({ role: 'user', text })
      } else if (m.role === 'assistant') {
        if (!m.id || !keepShrink.has(m.id)) continue
        const text = allText(m).trim()
        if (!text) continue
        items.push({ role: 'assistant', text })
      }
    }
    items.push({ role: 'user', text: st.bundleText || '' })
    const merged = []
    for (const item of items) {
      if (!item) continue
      if (item.role === 'system' || item.role === 'developer') {
        merged.push(item)
        continue
      }
      if (!item.text || !item.text.trim()) continue
      const last = merged[merged.length - 1]
      if (last && (last.role === 'user' || last.role === 'assistant') && last.role === item.role && typeof last.text === 'string') {
        last.text = last.text + '\n\n---\n\n' + item.text
      } else {
        merged.push({ role: item.role, text: item.text })
      }
    }
    return merged.map((x) => {
      if (x && (x.role === 'system' || x.role === 'developer')) return x
      return x.role === 'user' ? makeUserMessage(x.text) : makeAssistantMessage(x.text)
    })
  }

  function childRolePreset(sid) {
    try {
      const ag = ctx.agents.get(sid)
      const preset = ag && ag.session && ag.session.header && ag.session.header.agentPreset
      return preset === 'narrator' || preset === 'secretary' ? preset : null
    } catch {
      return null
    }
  }

  // CUA (Computer Use) registers cua_run_code in its own agent scope, so
  // tools.restrict() in agent/created cannot hide it. Trim child-role
  // requests at the last moment instead: narrator sees no tools, secretary
  // sees only memory tools; engineer keeps everything, including CUA.
  function filterChildRoleRequest(options, preset) {
    const newOpts = { ...options }
    let changed = false
    if (preset === 'narrator') {
      if (Object.prototype.hasOwnProperty.call(newOpts, 'tools')) { delete newOpts.tools; changed = true }
      if (Object.prototype.hasOwnProperty.call(newOpts, 'toolHistory')) { delete newOpts.toolHistory; changed = true }
    } else if (preset === 'secretary') {
      if (Array.isArray(newOpts.tools)) {
        const allowed = new Set(SECRETARY_TOOLS)
        const kept = newOpts.tools.filter((tool) => tool && allowed.has(tool.name))
        if (kept.length !== newOpts.tools.length) { newOpts.tools = kept; changed = true }
      }
      if (Object.prototype.hasOwnProperty.call(newOpts, 'toolHistory')) { delete newOpts.toolHistory; changed = true }
    }
    if (!changed) return null
    if (Array.isArray(newOpts.messages)) {
      const msgs = newOpts.messages
      const filtered = msgs.filter((m) => !(m && m.role === 'developer' && m.source && m.source.kind === 'tool-registry'))
      if (filtered.length !== msgs.length) newOpts.messages = filtered
    }
    return newOpts
  }

  ctx.on('llm/stream', (options, next) => {
    if (!options || !options.sessionId || options.purpose) return next()
    const sid = options.sessionId
    if (reentry.has(sid)) return next()
    const childPreset = childRolePreset(sid)
    if (childPreset) {
      const filtered = filterChildRoleRequest(options, childPreset)
      if (!filtered) return next()
      reentry.add(sid)
      try {
        return ctx.llm.stream(filtered)
      } finally {
        reentry.delete(sid)
      }
    }
    const st = loadState(sid)
    if (!st || st.schemaVersion !== SCHEMA_VERSION || st.phase === 'idle') return next()

    const msgs = options.messages || []
    let finalMsgs = msgs
    if (st.phase === 'engineer') {
      finalMsgs = filterEngineerMessages(msgs, st)
      if (finalMsgs.length === msgs.length && finalMsgs.every((m, i) => m === msgs[i])) return next()
    } else if (st.phase === 'shrink') {
      finalMsgs = buildShrinkMessages(msgs, st)
    } else {
      return next()
    }
    const shrinkPhase = st.phase === 'shrink'
    if (finalMsgs === msgs && !shrinkPhase) return next()
    const newOpts = { ...options, messages: finalMsgs }
    if (shrinkPhase) {
      // Clearing the live list is not enough: DSH projects toolHistory (including
      // tools added by other plugins) back into the request when it is present.
      // The shrink model must receive neither tool schemas nor their history.
      delete newOpts.tools
      delete newOpts.toolHistory
      const cur = loadState(sid)
      if (cur && cur.schemaVersion === SCHEMA_VERSION) {
        if (!cur.latency) cur.latency = defaultLatency()
        if (!cur.latency.shrinkRequestAt) {
          cur.latency.shrinkRequestAt = Date.now()
          saveState(sid, cur)
        }
      }
      if (shrinkParallelSections) {
        const report = String((st && st.engineerReport) || '')
        const sections = splitEngineerReport(report, { minChars: shrinkParallelMinChars, maxSections: shrinkParallelMaxSections })
        if (sections.length >= 2) {
          const liveState = loadState(sid)
          const metaphor = chooseLockedMetaphor(liveState || st)
          if (liveState && liveState.schemaVersion === SCHEMA_VERSION) {
            const used = Array.isArray(liveState.usedMetaphors) ? liveState.usedMetaphors : []
            if (!used.includes(metaphor)) {
              liveState.usedMetaphors = [...used, metaphor].slice(-20)
            }
            if (!liveState.latency) liveState.latency = defaultLatency()
            liveState.latency.parallel = true
            liveState.latency.waves = sections.length
            saveState(sid, liveState)
          }
          return observeShrinkStream(createParallelShrinkStream(newOpts, finalMsgs, sid, sections, metaphor), sid)
        }
      }
    }
    reentry.add(sid)
    let stream
    try {
      stream = ctx.llm.stream(newOpts)
    } finally {
      reentry.delete(sid)
    }
    return shrinkPhase ? observeShrinkStream(stream, sid) : stream
  }, { global: true, prepend: true })

  function noteWave(sid, index, patch) {
    const cur = loadState(sid)
    if (!cur || cur.schemaVersion !== SCHEMA_VERSION || cur.phase !== 'shrink') return
    if (!cur.latency) cur.latency = defaultLatency()
    const l = cur.latency
    if (!Array.isArray(l.waveDetails)) l.waveDetails = []
    const prev = l.waveDetails[index] || { index }
    l.waveDetails[index] = { ...prev, ...patch, index }
    saveState(sid, cur)
  }

  function createParallelShrinkStream(baseOpts, finalMsgs, sid, sections, metaphor) {
    const maxConc = Math.max(1, Math.min(shrinkParallelMaxConcurrency, sections.length))
    const callBase = { ...baseOpts }
    delete callBase.tools
    delete callBase.toolHistory
    const channels = sections.map((sectionText, index) => ({
      index,
      sectionChars: sectionText.length,
      queue: [],
      waiters: [],
      started: false,
      done: false,
      text: '',
      reasoning: '',
      usage: null,
      error: null,
      finishKind: null,
      stats: {
        index,
        sectionChars: sectionText.length,
        startedAt: null,
        firstReasoningAt: null,
        firstTextAt: null,
        finishAt: null,
        finishKind: null,
        chars: 0,
        usage: null,
      },
    }))
    let active = 0
    let nextIndex = 0

    function wake(ch) {
      const waiters = ch.waiters.splice(0)
      for (const fn of waiters) fn()
    }
    function push(ch, ev) {
      ch.queue.push(ev)
      wake(ch)
    }
    async function startPump(k) {
      const ch = channels[k]
      ch.started = true
      ch.stats.startedAt = Date.now()
      noteWave(sid, k, { ...ch.stats })
      for (let attempt = 0; attempt < 2; attempt++) {
        let failure = null
        let sawOutput = false
        try {
          const tail = buildParallelSectionPrompt(k, sections.length, metaphor, sections[k])
          const callOpts = { ...callBase, messages: [...finalMsgs, makeUserMessage(tail)] }
          let raw
          reentry.add(sid)
          try {
            raw = ctx.llm.stream(callOpts)
          } finally {
            reentry.delete(sid)
          }
          for await (const chunk of raw) {
            if (!chunk || !chunk.type) continue
            if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
              if (chunk.text) {
                ch.reasoning += chunk.text
                sawOutput = true
                if (k === 0) push(ch, { kind: 'reasoning', text: chunk.text })
              }
              if (!ch.stats.firstReasoningAt) {
                ch.stats.firstReasoningAt = Date.now()
                noteWave(sid, k, { ...ch.stats })
              }
            } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
              if (chunk.text) {
                ch.text += chunk.text
                sawOutput = true
                push(ch, { kind: 'text', text: chunk.text })
                if (!ch.stats.firstTextAt) {
                  ch.stats.firstTextAt = Date.now()
                  noteWave(sid, k, { ...ch.stats })
                }
              }
            } else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text') {
              if (!ch.text && typeof chunk.block.text === 'string' && chunk.block.text) {
                ch.text += chunk.block.text
                sawOutput = true
                push(ch, { kind: 'text', text: chunk.block.text })
                if (!ch.stats.firstTextAt) {
                  ch.stats.firstTextAt = Date.now()
                  noteWave(sid, k, { ...ch.stats })
                }
              }
            } else if (chunk.type === 'usage' && chunk.usage) {
              ch.usage = mergeUsage(ch.usage, chunk.usage)
            } else if (chunk.type === 'finish') {
              ch.finishKind = chunk.reason && chunk.reason.kind ? chunk.reason.kind : null
              if (ch.finishKind === 'error' || ch.finishKind === 'aborted') {
                failure = chunk.reason || new Error('stream ' + ch.finishKind)
              }
            }
          }
        } catch (error) {
          failure = error
        }
        if (!failure) break
        if (attempt === 0 && !sawOutput && !(callBase.signal && callBase.signal.aborted)) {
          ch.reasoning = ''
          ch.text = ''
          ch.queue.length = 0
          await new Promise((resolve) => setTimeout(resolve, 1000))
          continue
        }
        ch.error = failure
        break
      }
      if (ch.error && !ch.text) {
        ch.text = '[این بخش به‌دلیل خطای سرویس کامل نشد و روان‌شناس آن را نپوشانده است.]'
        push(ch, { kind: 'text', text: ch.text })
      }
      ch.stats.finishAt = Date.now()
      ch.stats.finishKind = ch.finishKind
      ch.stats.chars = ch.text.length
      ch.stats.usage = ch.usage
      noteWave(sid, k, { ...ch.stats, ...(ch.error ? { error: String(ch.error) } : {}) })
      ch.done = true
      wake(ch)
    }
    function fillSlots() {
      while (active < maxConc && nextIndex < channels.length) {
        const k = nextIndex++
        active += 1
        startPump(k).finally(() => {
          active -= 1
          fillSlots()
        })
      }
    }

    return (async function* () {
      fillSlots()
      let reasoningOpen = false
      const reasoningIndex = 0
      let nextBlockIndex = 0
      let textIndex = 0
      let textStarted = false
      let reasoningText = ''
      let fullText = ''
      for (let k = 0; k < channels.length; k++) {
        const ch = channels[k]
        while (!ch.started) await new Promise((resolve) => setTimeout(resolve, 20))
        let firstTextInSection = true
        while (true) {
          if (ch.queue.length) {
            const ev = ch.queue.shift()
            if (ev.kind === 'reasoning') {
              if (k === 0 && !textStarted) {
                if (!reasoningOpen) {
                  reasoningOpen = true
                  nextBlockIndex = Math.max(nextBlockIndex, 1)
                  yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
                }
                reasoningText += ev.text
                yield { type: 'reasoning-delta', index: reasoningIndex, text: ev.text }
              }
            } else if (ev.kind === 'text') {
              if (reasoningOpen) {
                yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
                reasoningOpen = false
              }
              if (!textStarted) {
                textStarted = true
                textIndex = nextBlockIndex
                nextBlockIndex += 1
                yield { type: 'block-start', index: textIndex, blockType: 'text' }
              }
              if (k > 0 && firstTextInSection && fullText.length > 0) {
                fullText += '\n\n'
                yield { type: 'text-delta', index: textIndex, text: '\n\n' }
              }
              firstTextInSection = false
              fullText += ev.text
              yield { type: 'text-delta', index: textIndex, text: ev.text }
            }
          } else if (ch.done) {
            break
          } else {
            await new Promise((resolve) => ch.waiters.push(resolve))
          }
        }
      }
      if (reasoningOpen) {
        yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
        reasoningOpen = false
      }
      if (!textStarted) {
        textStarted = true
        textIndex = nextBlockIndex
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: fullText } }
      let totalUsage = null
      for (const ch of channels) totalUsage = mergeUsage(totalUsage, ch.usage)
      if (totalUsage && Object.keys(totalUsage).length) yield { type: 'usage', usage: totalUsage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !session.id || !event) return
    const agent = ctx.agents.get(session.id)
    if (!isMain(agent)) return
    const sid = session.id
    const st = loadState(sid)
    if (!st || st.schemaVersion !== SCHEMA_VERSION) return
    const data = event.data || {}

    if (event.type === 'user/message' && data.source && data.source.kind === 'user') {
      const t0 = messageText(data).trim()
      if (t0 && !isInternalUserText(t0)) recordSecEvent(sid, 'user', t0, event.time || Date.now())
    }

    if (event.type === 'assistant/message' && data.message) {
      const blocks = Array.isArray(data.message.content) ? data.message.content : []
      const txt = textOf(blocks).trim()
      if (st.phase === 'engineer') {
        const d = ensureDigest(st)
        const u = data.usage || {}
        const tok = u.totalTokens ?? ((u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0))
        d.tokens += tok || 0
        const reasoning = blocks.filter((b) => b && b.type === 'reasoning' && b.text).map((b) => b.text).join('\n')
        if (reasoning.trim()) {
          d.logCount = (d.logCount || 0) + 1
          d.logs = [...(d.logs || []), { n: d.logCount, kind: 'think', text: trunc(reasoning, 900), at: event.time || Date.now() }].slice(-200)
        }
        if (reasoning.trim()) recordSecEvent(sid, 'engineer-reasoning', reasoning, event.time || Date.now())
        if (txt) {
          st.engineerReport = txt
          if (!blocks.some((b) => b && b.type === 'tool-call')) {
            if (!st.latency) st.latency = defaultLatency()
            st.latency.engineerFinalAt = event.time || Date.now()
          }
          d.logCount = (d.logCount || 0) + 1
          d.logs = [...(d.logs || []), { n: d.logCount, kind: 'text', text: trunc(txt, 900), at: event.time || Date.now() }].slice(-200)
          recordSecEvent(sid, 'engineer-text', txt, event.time || Date.now())
        }
        saveState(sid, st)
        maybeCap(agent, st, d)
      } else if (st.phase === 'shrink') {
        if (data.message.id && !st.shrinkMsgIds.includes(data.message.id)) st.shrinkMsgIds.push(data.message.id)
        if (txt) { st.lastShrinkText = txt; recordSecEvent(sid, 'final-answer', txt, event.time || Date.now()) }
        saveState(sid, st)
      }
      return
    }

    if (event.type === 'tool/call' && st.phase === 'engineer') {
      const d = ensureDigest(st)
      st.toolCalls = (st.toolCalls || 0) + 1
      const at = event.time || Date.now()
      st.lastTool = { name: data.name || '?', args: trunc(String(data.arguments || ''), 300), at }
      pendingCall.set(data.callId, { name: data.name || '?', args: data.arguments || '', at })
      d.logCount = (d.logCount || 0) + 1
      d.logs = [...(d.logs || []), { n: d.logCount, kind: 'tool', callId: data.callId, tool: String(data.name || '?'), args: trunc(String(data.arguments || ''), 300), at, ok: null, out: '', ms: null }].slice(-200)
      recordSecEvent(sid, 'engineer-tool', String(data.name || '?') + '\n' + String(data.arguments || ''), at)
      saveState(sid, st)
      return
    }

    if (event.type === 'tool/result' && st.phase === 'engineer') {
      const d = ensureDigest(st)
      const callId = data.message?.toolCallId || data.callId
      const p = pendingCall.get(callId)
      if (callId) pendingCall.delete(callId)
      const ok = !(data.message?.isError || data.error)
      const outText = messageText(data.message)
      const e = {
        n: d.steps.length + 1,
        tool: p?.name || '?',
        args: trunc(p?.args || '', 160),
        ok,
        out: trunc(outText, 200),
        ms: p?.at != null ? Math.max(0, (event.time || Date.now()) - p.at) : null,
        tokens: null,
      }
      d.steps.push(e)
      if (d.steps.length > 200) d.steps = d.steps.slice(-200)
      const last3 = d.steps.slice(-3)
      if (last3.length === 3 && last3.every((x) => x.tool === e.tool && x.args === e.args)) d.loopFlag = true
      const logs = d.logs || []
      for (let li = logs.length - 1; li >= 0; li--) {
        const x = logs[li]
        if (x.kind !== 'tool') continue
        if (callId && x.callId && x.callId !== callId) continue
        x.ok = ok; x.out = trunc(outText, 6000); x.outChars = outText.length; x.ms = e.ms
        break
      }
      recordSecEvent(sid, 'engineer-result', String(p?.name || e.tool) + ' — ' + (ok ? 'موفق' : 'خطا') + '\n' + outText, event.time || Date.now())
      saveState(sid, st)
      return
    }

    if (event.type === 'step/end' && st.phase === 'engineer') {
      const d = ensureDigest(st)
      d.stepCount += 1
      saveState(sid, st)
      maybeCap(agent, st, d)
      return
    }

    if (event.type !== 'turn/end') return
    const reason = data.reason || {}

    if (st.phase === 'engineer') {
      clearRoleTimeout(sid, 'engineer')
      st.engineerTurnEndReason = reason
      if (reason.kind === 'aborted') st.stopped = reason.reason?.kind || 'user'
      if (!st.engineerReport) st.engineerReport = fallbackReport(st)
      saveState(sid, st)
      if (!roleEnabled(st, 'shrink')) {
        finishWithoutShrink(agent, st)
      } else {
        startShrink(agent, st)
      }
      return
    }

    if (st.phase === 'shrink') {
      clearRoleTimeout(sid, 'shrink')
      const warnings = checkNumericFidelity(st)
      if (warnings.length) {
        st.numericWarnings = warnings
        logWarn('numeric warning on ' + sid + ': ' + warnings.join(', '))
      }
      finalizeLatency(st)
      st.phase = 'idle'
      st.finishedAt = Date.now()
      st.triggerId = null
      saveState(sid, st)
      applyPhase(agent, 'engineer')
      const pending = st.pendingUserPrompts || []
      if (pending.length) {
        const next = pending.shift()
        saveState(sid, st)
        setTimeout(() => {
          const cur = loadState(sid)
          if (!cur || cur.phase !== 'idle') return
          const ag = ctx.agents.get(sid)
          if (!ag) return
          try { ag.followup(makeUserMessage(next.text || '')) } catch (error) { logWarn('pending prompt replay failed: ' + String(error)) }
        }, 80)
      }
    }
  })
}
