import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMemoryCore } from '../lib/memory-core.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-memory-core-'))
const c = createMemoryCore(root)
const failures = []
const assert = (cond, msg) => { if (!cond) failures.push(msg) }

assert(c.tools.map((t) => t.name).sort().join(',') === 'memory_read_topic,memory_search', 'tools must be read-only search/read')
const first = c.addFact({ topic: 'Rules', text: 'User prefers short answers.' })
assert(first.ok, 'addFact failed')
assert(!c.addFact({ topic: 'Rules', text: 'user prefers short answers.' }).ok, 'duplicate fact was accepted')

const drafts = c.addDrafts({
  sessionId: 's1',
  sessionTitle: 'Demo',
  items: [
    { topic: 'Rules', text: 'User prefers short answers.' },
    { topic: 'Project', text: 'DSH plugin lives in Git-Projects.' },
  ],
})
assert(drafts.added === 1 && drafts.skipped === 1, 'draft dedupe failed')
assert(c.listDrafts().total === 1, 'draft list count wrong')
const draft = c.listDrafts().drafts[0]
assert(c.search('Git-Projects').total === 0, 'unsaved draft leaked into normal search')

const edited = c.updateDraft(draft.id, { text: 'DSH plugin lives in D:/Git-Projects.', topic: 'Project' })
assert(edited.ok, 'updateDraft failed')
const saved = c.saveDraft(draft.id, { text: edited.draft.text, topic: edited.draft.topic })
assert(saved.ok && saved.fact.id, 'saveDraft failed')
assert(c.listDrafts().total === 0, 'draft was not removed after save')
assert(c.search('Git-Projects').total === 1, 'saved fact not searchable')

const fact = c.listNotebook().topics.find((t) => t.topic === 'Project').facts[0]
const updated = c.updateFact(fact.id, { text: 'DSH plugin lives in D:/Git-Projects/harness-tetralogy.', topic: 'Paths' })
assert(updated.ok && updated.fact.topic === 'Paths', 'updateFact failed')
assert(c.readTopic('Paths').facts.length === 1, 'moved fact missing from new topic')
assert(c.deleteFact(fact.id).ok, 'deleteFact failed')
assert(c.listNotebook().total === 1, 'deleteFact left the notebook count wrong')

const root2 = path.join(root, 'moved-memory')
c.setRoot(root2)
assert(c.getRoot() === root2, 'setRoot did not update the memory root')
const moved = c.addFact({ topic: 'Paths', text: 'Memory files now live in the second folder.' })
assert(moved.ok && fs.existsSync(path.join(root2, 'notebook.json')), 'fact was not written under the new memory path')
assert(c.listNotebook().total === 1, 'new memory path did not start with its own notebook')

fs.rmSync(root, { recursive: true, force: true })
if (failures.length) {
  console.error(JSON.stringify({ failures }, null, 2))
  process.exit(1)
}
console.log('regression-memory-core: ok')
process.exit(0)
