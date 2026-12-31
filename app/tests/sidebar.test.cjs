const assert = require('node:assert/strict')
const { test } = require('node:test')
const { applyUpdate, byActivity, color, flatten, related, status, visibleOwner } = require('../dist/shared/sidebar')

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

test('inbox, event replacement, group collapse, ordering, pins and archive across machines', () => {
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
    '等你处理', 'd', 'd', '置顶', 'r', 'a', '本机 · box', 'b', 'box', '归档',
  ])
  assert.equal(new Set(rows.map(r => r.key)).size, rows.length)
  assert.equal(rows.at(-1).count, 1)
  const collapsed = flatten([local], new Set(['machine:']))
  assert.deepEqual(collapsed.map(r => r.label), ['等你处理', 'd', 'd', '置顶', 'a', '本机 · box', '归档', 'e'])
  assert.equal(visibleOwner(local, 'd'), 'b')
  assert.deepEqual(related(local, 'c').map(t => t.id), ['d'])
  applyUpdate(local, { t: 'ev', topic: 'index', ev: d })
  assert.equal(flatten([local], new Set())[0].kind, 'pinned')
  applyUpdate(local, { t: 'reset', topic: 'index' })
  assert.equal(local.threads.size, 0)
})

test('children, native agents and side chats stay in the relationship panel unless explicitly pinned', () => {
  const local = index('')
  const items = [summary('root'), summary('fork', { forkedFrom: 'root', forkMode: 'branch' }),
    summary('side', { forkedFrom: 'root', sideOf: 'root', forkMode: 'side' }), summary('native', { parent: 'side', nativeAgent: true })]
  for (let i = 0; i < 200; i++) items.push(summary('child' + i, { parent: 'root' }))
  applyUpdate(local, snapshot(items))
  const names = () => flatten([local], new Set()).map(r => r.label)
  assert.deepEqual(names(), ['本机 · box', 'root', 'fork'])
  assert.equal(related(local, 'root').length, 202)
  assert.equal(visibleOwner(local, 'native'), 'root')
  applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...items[2], pinned: true } })
  assert.deepEqual(names(), ['置顶', 'side', '本机 · box', 'root', 'fork'])
  assert.equal(visibleOwner(local, 'native'), 'side')
  assert.equal(related(local, 'root')[1].pinned, true)
  applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...items[2], pinned: true, archived: true } })
  assert.equal(visibleOwner(local, 'native'), 'root')
  applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...items[2], sideOf: undefined } })
  assert.deepEqual(names(), ['本机 · box', 'root', 'fork', 'side'])
  assert.equal(related(local, 'root')[1].sideOf, undefined)
})

test('status priority and waiting labels use real index fields', () => {
  const now = Date.parse('2026-12-20T00:04:00Z')
  const t = summary('a', { activity: '2026-12-20T00:01:00Z', unread: true })
  assert.deepEqual(status(t, now), { text: '3 分钟', icon: 'unread' })
  assert.equal(status({ ...t, status: 'waiting for thr_ABCD (reviewer)' }, now).text, '在等 reviewer')
  assert.equal(status({ ...t, status: 'owes a reply to thr_ABCD (planner)' }, now).text, '待回复 planner')
  assert.equal(status({ ...t, state: 'starting' }, now).icon, 'starting')
  assert.equal(status({ ...t, status: 'interrupted by the user' }, now).icon, 'interrupted')
  assert.equal(status({ ...t, state: 'running' }, now).icon, 'running')
  assert.equal(status({ ...t, state: 'failed' }, now).icon, 'error')
  const inbox = [{ request: { kind: 'permission' } }]
  assert.deepEqual(status({ ...t, state: 'running', inbox }, now), { icon: 'attention', text: '等你批准' })
})

test('live activity updates preserve old snapshots and move rows through pin and archive groups', () => {
  const old = index('')
  const a = summary('a'), b = summary('b', { activity: '2026-12-20T00:00:00Z' })
  applyUpdate(old, snapshot([a, b]))
  const original = flatten([old], new Set())
  const fresh = { ...old, threads: new Map(old.threads), ordered: old.ordered.slice() }
  const update = ev => applyUpdate(fresh, { t: 'ev', topic: 'index', ev })
  const names = () => flatten([fresh], new Set()).map(r => r.label)
  update({ ...a, name: 'renamed' })
  assert.deepEqual(names(), ['本机 · box', 'b', 'renamed'])
  assert.strictEqual(flatten([fresh], new Set())[1], original[1])
  update({ ...a, activity: '2026-12-21T00:00:00Z' })
  update(summary('c', { activity: '2026-12-20T12:00:00Z' }))
  assert.deepEqual(byActivity(fresh).map(t => t.id), ['a', 'c', 'b'])
  update({ ...b, pinned: true })
  assert.deepEqual(names(), ['置顶', 'b', '本机 · box', 'a', 'c'])
  update({ ...b, archived: true })
  assert.deepEqual(names(), ['本机 · box', 'a', 'c', '归档', 'b'])
  assert.deepEqual(flatten([old], new Set()).map(r => r.label), ['本机 · box', 'b', 'a'])
  applyUpdate(fresh, { t: 'reset', topic: 'index' })
  assert.deepEqual(byActivity(fresh), [])
  applyUpdate(fresh, snapshot([summary('z')]))
  assert.deepEqual(names(), ['本机 · box', 'z'])
})
