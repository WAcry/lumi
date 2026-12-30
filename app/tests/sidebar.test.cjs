const assert = require('node:assert/strict')
const { test } = require('node:test')
const { applyUpdate, color, flatten, status } = require('../dist/shared/sidebar')

test('instance colours are scoped to the host, with thread and harness fallbacks', () => {
  const local = { default: 'dev', instances: [{ id: 'dev', color: '#abcdef', harness: 'claude' }] }
  const remote = { ...local, instances: [{ ...local.instances[0], color: '#badbee' }] }
  const thread = { instance: 'dev', harness: 'claude' }
  assert.equal(color(thread, local), '#abcdef')
  assert.equal(color(thread, remote), '#badbee')
  assert.equal(color({ ...thread, color: '#abc123' }, remote), '#abc123')
  assert.equal(color(thread), '#d97a4a')
  assert.equal(color({ harness: 'codex' }, remote), '#4a7fd9')
})

const online = { t: 'connection', state: 'online', machine: { name: 'box' } }
const index = host => ({ host, connection: online, threads: new Map() })
const summary = (id, opts) => ({
  id, name: id, harness: 'fake', instance: 'fake', status: 'idle', state: 'idle', loaded: false, turn: 0,
  cwd: '', model: '', settings: {}, effective: {}, activity: '2026-12-19T00:00:00Z',
  pinned: false, order: 0, archived: false, ...opts,
})
const snapshot = (threads, inbox = []) => ({ t: 'snapshot', topic: 'index', data: { threads, inbox } })

test('split inbox, event replacement, collapse badges, ordering, pins and archive across machines', () => {
  const local = index(''), remote = index('remote')
  const a = summary('a', { activity: '2026-12-20T00:01:00Z', pinned: true, order: 3 })
  const b = summary('b', { activity: '2026-12-21T10:00:00Z' })
  const c = summary('c', { parent: 'b' })
  const d = summary('d', { parent: 'c' })
  const e = summary('e', { archived: true })
  const f = summary('f', { archived: true, parent: 'e' })
  applyUpdate(local, snapshot([a, b, c, d, e, f], [
    { thread: 'd', title: 'pending' }, { thread: 'd', title: 'second' },
  ]))
  applyUpdate(remote, snapshot([summary('r', { pinned: true, order: 1 })]))
  const rows = flatten([local, remote], new Set(['archive']))
  assert.deepEqual(rows.map(r => r.label), [
    '等你处理', 'd', 'd', '置顶', 'r', 'a', '本机 · box', 'b', 'c', 'd', 'a', 'box', 'r', '归档',
  ])
  assert.equal(new Set(rows.map(r => r.key)).size, rows.length)
  assert.equal(rows.at(-1).count, 1)
  const collapsed = flatten([local], new Set([rows[7].key]))
  assert.equal(collapsed.find(r => r.label === 'b').count, 1)
  assert.equal(collapsed.at(-1).depth, 2)
  applyUpdate(local, { t: 'ev', topic: 'index', ev: d })
  assert.equal(flatten([local], new Set())[0].kind, 'pinned')
  applyUpdate(local, { t: 'reset', topic: 'index' })
  assert.equal(local.threads.size, 0)
})

test('status priority and waiting labels use real index fields', () => {
  const now = Date.parse('2026-12-20T00:04:00Z')
  const t = summary('a', { activity: '2026-12-20T00:01:00Z', unread: true })
  assert.deepEqual(status(t, now), { text: '3 分钟', icon: 'unread' })
  assert.equal(status({ ...t, status: 'waiting for thr_ABCD (reviewer)' }, now).text, '在等 reviewer')
  assert.equal(status({ ...t, state: 'starting' }, now).icon, 'starting')
  assert.equal(status({ ...t, status: 'interrupted by the user' }, now).icon, 'interrupted')
  assert.equal(status({ ...t, state: 'running' }, now).icon, 'running')
  assert.equal(status({ ...t, state: 'failed' }, now).icon, 'error')
  const inbox = [{ request: { kind: 'permission' } }]
  assert.deepEqual(status({ ...t, state: 'running', inbox }, now), { icon: 'attention', text: '等你批准' })
})
