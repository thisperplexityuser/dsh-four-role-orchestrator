import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const MEMORY_TOOL_HINT = [
  '[Long-term memory]',
  'A small project notebook is available through read-only tools.',
  'Use memory_search(query, topic?, limit?) when you need a past decision, rule, or fact.',
  'Use memory_read_topic(topic) to read one topic.',
  'Do not dump the notebook into every answer; search only when it helps the current task.',
  'Facts are saved only by the user from the Memory Tetralogy page.',
].join('\n')

function readJson(file, fallback) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw : fallback
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

function normText(s) {
  return String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

function shortTopic(topic) {
  const t = String(topic ?? '').trim()
  return t ? t.slice(0, 80) : 'General'
}

export function createMemoryCore(rootDir) {
  let root = rootDir || path.join(process.cwd(), 'tetralogy-memory')
  let notebookFile = path.join(root, 'notebook.json')
  let draftsFile = path.join(root, 'drafts.json')
  function setRoot(nextRoot) {
    const next = String(nextRoot || '').trim()
    if (!next) return root
    root = path.resolve(next)
    notebookFile = path.join(root, 'notebook.json')
    draftsFile = path.join(root, 'drafts.json')
    return root
  }
  function getRoot() { return root }

  function emptyNotebook() { return { version: 1, topics: {}, updatedAt: Date.now() } }
  function emptyDrafts() { return { version: 1, drafts: [], updatedAt: Date.now() } }
  function loadNotebook() {
    const n = readJson(notebookFile, emptyNotebook())
    if (!n.topics || typeof n.topics !== 'object') n.topics = {}
    return n
  }
  function saveNotebook(n) {
    n.updatedAt = Date.now()
    writeJsonAtomic(notebookFile, n)
  }
  function loadDrafts() {
    const d = readJson(draftsFile, emptyDrafts())
    if (!Array.isArray(d.drafts)) d.drafts = []
    return d
  }
  function saveDrafts(d) {
    d.updatedAt = Date.now()
    writeJsonAtomic(draftsFile, d)
  }

  function allFacts() {
    const n = loadNotebook()
    const out = []
    for (const [topic, list] of Object.entries(n.topics)) {
      for (const fact of Array.isArray(list) ? list : []) {
        out.push({ ...fact, topic })
      }
    }
    return out
  }

  function listNotebook() {
    const n = loadNotebook()
    const topics = Object.entries(n.topics)
      .map(([topic, facts]) => ({
        topic,
        facts: (Array.isArray(facts) ? facts : []).slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
      }))
      .sort((a, b) => a.topic.localeCompare(b.topic, 'fa'))
    return { ok: true, topics, total: topics.reduce((n, x) => n + x.facts.length, 0), updatedAt: n.updatedAt || 0 }
  }

  function listDrafts() {
    const d = loadDrafts()
    const drafts = d.drafts.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    return { ok: true, drafts, total: drafts.length, updatedAt: d.updatedAt || 0 }
  }

  function addFact({ topic, text, source } = {}) {
    const t = String(text ?? '').trim()
    if (!t) return { ok: false, error: 'text required' }
    const topicName = shortTopic(topic)
    const n = loadNotebook()
    const list = Array.isArray(n.topics[topicName]) ? n.topics[topicName] : []
    if (list.some((x) => normText(x.text) === normText(t))) return { ok: false, error: 'duplicate fact' }
    const now = Date.now()
    const fact = {
      id: randomUUID(),
      text: t.slice(0, 12000),
      createdAt: now,
      updatedAt: now,
      source: source && typeof source === 'object' ? {
        sessionId: String(source.sessionId || ''),
        sessionTitle: String(source.sessionTitle || ''),
      } : undefined,
    }
    list.push(fact)
    n.topics[topicName] = list
    saveNotebook(n)
    return { ok: true, fact: { ...fact, topic: topicName } }
  }

  function updateFact(id, patch = {}) {
    const n = loadNotebook()
    for (const [topic, list] of Object.entries(n.topics)) {
      const arr = Array.isArray(list) ? list : []
      const idx = arr.findIndex((x) => x && x.id === id)
      if (idx < 0) continue
      const nextText = patch.text !== undefined ? String(patch.text).trim() : arr[idx].text
      if (!nextText) return { ok: false, error: 'text required' }
      const nextTopic = patch.topic !== undefined ? shortTopic(patch.topic) : topic
      const updated = { ...arr[idx], text: nextText.slice(0, 12000), updatedAt: Date.now() }
      arr.splice(idx, 1)
      n.topics[topic] = arr
      if (!Array.isArray(n.topics[nextTopic])) n.topics[nextTopic] = []
      n.topics[nextTopic].push(updated)
      saveNotebook(n)
      return { ok: true, fact: { ...updated, topic: nextTopic } }
    }
    return { ok: false, error: 'fact not found' }
  }

  function deleteFact(id) {
    const n = loadNotebook()
    for (const [topic, list] of Object.entries(n.topics)) {
      const arr = Array.isArray(list) ? list : []
      const idx = arr.findIndex((x) => x && x.id === id)
      if (idx < 0) continue
      arr.splice(idx, 1)
      if (!arr.length) delete n.topics[topic]
      else n.topics[topic] = arr
      saveNotebook(n)
      return { ok: true }
    }
    return { ok: false, error: 'fact not found' }
  }

  function search(query, options = {}) {
    const q = normText(query)
    const topicFilter = options.topic ? shortTopic(options.topic) : ''
    const limit = Math.max(1, Math.min(50, Number(options.limit) || 10))
    const tokens = q.split(' ').filter(Boolean)
    const rows = []
    for (const fact of allFacts()) {
      if (topicFilter && fact.topic !== topicFilter) continue
      const topicNorm = normText(fact.topic)
      const textNorm = normText(fact.text)
      const hay = topicNorm + ' ' + textNorm
      let score = 0
      if (q && hay.includes(q)) score += 20
      for (const tok of tokens) if (hay.includes(tok)) score += 4
      if (tokens.length && tokens.every((tok) => hay.includes(tok))) score += 8
      if (!q) score = 1
      if (q && score === 0) continue
      rows.push({ fact, score })
    }
    rows.sort((a, b) => b.score - a.score || (b.fact.updatedAt || 0) - (a.fact.updatedAt || 0))
    const found = rows.slice(0, limit).map((r) => ({ ...r.fact, topic: r.fact.topic }))
    const lines = found.map((f, i) => `[${i + 1}] topic: ${f.topic}\n${f.text}`)
    return {
      ok: true,
      query: String(query ?? ''),
      total: rows.length,
      facts: found,
      text: lines.length ? lines.join('\n\n') : 'No matching memory facts.',
    }
  }

  function readTopic(topic) {
    const topicName = shortTopic(topic)
    const n = loadNotebook()
    const list = Array.isArray(n.topics[topicName]) ? n.topics[topicName] : []
    return {
      ok: true,
      topic: topicName,
      facts: list.map((x) => ({ ...x, topic: topicName })),
      text: list.length ? list.map((f, i) => `[${i + 1}] ${f.text}`).join('\n') : 'Topic not found or empty.',
    }
  }

  function addDrafts({ sessionId, sessionTitle, items } = {}) {
    const list = Array.isArray(items) ? items : []
    if (!list.length) return { ok: true, added: 0, skipped: 0 }
    const d = loadDrafts()
    const known = new Set(d.drafts.map((x) => normText(x.text)))
    const existingFacts = new Set(allFacts().map((x) => normText(x.text)))
    let added = 0
    let skipped = 0
    for (const item of list) {
      const text = String((item && item.text) ?? '').trim()
      if (!text) { skipped++; continue }
      const key = normText(text)
      if (known.has(key) || existingFacts.has(key)) { skipped++; continue }
      known.add(key)
      d.drafts.push({
        id: randomUUID(),
        topic: shortTopic(item.topic),
        text: text.slice(0, 4000),
        sessionId: String(sessionId || ''),
        sessionTitle: String(sessionTitle || ''),
        createdAt: Date.now(),
        sourceAt: Number(item.at) || Date.now(),
      })
      added++
    }
    if (added) saveDrafts(d)
    return { ok: true, added, skipped }
  }

  function saveDraft(id, patch = {}) {
    const d = loadDrafts()
    const idx = d.drafts.findIndex((x) => x && x.id === id)
    if (idx < 0) return { ok: false, error: 'draft not found' }
    const draft = d.drafts[idx]
    const text = patch.text !== undefined ? String(patch.text).trim() : draft.text
    const topic = patch.topic !== undefined ? shortTopic(patch.topic) : draft.topic
    if (!text) return { ok: false, error: 'text required' }
    const saved = addFact({ topic, text, source: { sessionId: draft.sessionId, sessionTitle: draft.sessionTitle } })
    if (!saved.ok) return saved
    d.drafts.splice(idx, 1)
    saveDrafts(d)
    return { ok: true, fact: saved.fact }
  }

  function updateDraft(id, patch = {}) {
    const d = loadDrafts()
    const idx = d.drafts.findIndex((x) => x && x.id === id)
    if (idx < 0) return { ok: false, error: 'draft not found' }
    const draft = d.drafts[idx]
    const text = patch.text !== undefined ? String(patch.text).trim() : draft.text
    if (!text) return { ok: false, error: 'text required' }
    draft.text = text.slice(0, 4000)
    if (patch.topic !== undefined) draft.topic = shortTopic(patch.topic)
    draft.updatedAt = Date.now()
    saveDrafts(d)
    return { ok: true, draft }
  }

  function deleteDraft(id) {
    const d = loadDrafts()
    const idx = d.drafts.findIndex((x) => x && x.id === id)
    if (idx < 0) return { ok: false, error: 'draft not found' }
    d.drafts.splice(idx, 1)
    saveDrafts(d)
    return { ok: true }
  }

  const tools = [
    {
      name: 'memory_search',
      description: 'Search the user-approved long-term memory notebook (read-only). Use short keywords; results include topic and text. Never write memory with a tool.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords or a short question.' },
          topic: { type: 'string', description: 'Optional exact topic filter.' },
          limit: { type: 'number', description: 'Maximum results, default 10, max 50.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: String(value && value.text || '') }],
      },
      execute: async (args) => search(args && args.query, { topic: args && args.topic, limit: args && args.limit }),
    },
    {
      name: 'memory_read_topic',
      description: 'Read all user-approved memory facts in one topic (read-only).',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'Exact topic name.' },
        },
        required: ['topic'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: String(value && value.text || '') }],
      },
      execute: async (args) => readTopic(args && args.topic),
    },
  ]

  return {
    get root() { return root },
    get notebookFile() { return notebookFile },
    get draftsFile() { return draftsFile },
    setRoot,
    getRoot,
    memoryHint: MEMORY_TOOL_HINT,
    tools,
    listNotebook,
    listDrafts,
    addFact,
    updateFact,
    deleteFact,
    search,
    readTopic,
    addDrafts,
    saveDraft,
    updateDraft,
    deleteDraft,
    allFacts,
  }
}
