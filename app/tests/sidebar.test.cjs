const assert = require('node:assert/strict')
const { test } = require('node:test')
const { localDateTime, reminderOptions, reminderLabel } = require('../dist/shared/reminders')
const { applyUpdate, byActivity, color, related, status, visibleOwner } = require('../dist/shared/sidebar')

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

const { emptyLibrary, identity, arrange, dissolve, projectKey, placements } = require('../dist/shared/library')
const { catalog, holding, sidebarRows } = require('../dist/shared/catalog')

function flatten(machines, closed, now = Date.now()) {
  const library = emptyLibrary()
  library.view = 'recent'
  library.fold.set('attention', false)
  library.fold.set('snoozed', false)
  for (const key of closed) library.fold.set(key, true)
  const data = catalog(machines, library, now)
  return { rows: sidebarRows(data, library), archiveCount: data.archiveCount }
}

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
  const { rows, archiveCount } = flatten([local, remote], new Set())
  assert.deepEqual(rows.map(r => r.label), [
    '等你处理', 'd', 'd', '置顶', 'r', 'a', '最近', 'b',
  ])
  assert.equal(new Set(rows.map(r => r.key)).size, rows.length)
  assert.equal(archiveCount, 2)
  const collapsed = flatten([local], new Set(['recent'])).rows
  assert.deepEqual(collapsed.map(r => r.label), ['等你处理', 'd', 'd', '置顶', 'a', '最近'])
  assert.equal(visibleOwner(local, 'd'), 'b')
  assert.deepEqual(related(local, 'c').map(t => t.id), ['d'])
  applyUpdate(local, { t: 'ev', topic: 'index', ev: d })
  assert.equal(flatten([local], new Set()).rows[0].kind, 'pinned')
  applyUpdate(local, { t: 'reset', topic: 'index' })
  assert.equal(local.threads.size, 0)
})

test('children, native agents and side chats stay in the relationship panel unless explicitly pinned', () => {
  const local = index('')
  const items = [summary('root'), summary('fork', { forkedFrom: 'root', forkMode: 'branch' }),
    summary('side', { forkedFrom: 'root', sideOf: 'root', forkMode: 'side' }), summary('native', { parent: 'side', nativeAgent: true })]
  for (let i = 0; i < 200; i++) items.push(summary('child' + i, { parent: 'root' }))
  applyUpdate(local, snapshot(items))
  const names = () => flatten([local], new Set()).rows.map(r => r.label)
  assert.deepEqual(names(), ['最近', 'root', 'fork'])
  assert.equal(related(local, 'root').length, 202)
  assert.equal(visibleOwner(local, 'native'), 'root')
  applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...items[2], pinned: true } })
  assert.deepEqual(names(), ['置顶', 'side', '最近', 'root', 'fork'])
  assert.equal(visibleOwner(local, 'native'), 'side')
  assert.equal(related(local, 'root')[1].pinned, true)
  applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...items[2], pinned: true, archived: true } })
  assert.equal(visibleOwner(local, 'native'), 'root')
  applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...items[2], sideOf: undefined } })
  assert.deepEqual(names(), ['最近', 'root', 'fork', 'side'])
  assert.equal(related(local, 'root')[1].sideOf, undefined)
})

test('status priority and waiting labels use real index fields', () => {
  const now = Date.parse('2026-12-20T00:04:00Z')
  const t = summary('a', { activity: '2026-12-20T00:01:00Z' })
  assert.deepEqual(status(t, now, true), { text: '3 分钟', icon: 'unread' })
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
  const original = flatten([old], new Set()).rows
  const fresh = { ...old, threads: new Map(old.threads), ordered: old.ordered.slice() }
  const update = ev => applyUpdate(fresh, { t: 'ev', topic: 'index', ev })
  const names = () => flatten([fresh], new Set()).rows.map(r => r.label)
  update({ ...a, name: 'renamed' })
  assert.deepEqual(names(), ['最近', 'b', 'renamed'])
  assert.strictEqual(flatten([fresh], new Set()).rows[1], original[1])
  // Steps inside one turn leave the order alone. A new turn moves it up.
  const step = { ...a, activity: '2026-12-21T00:00:00Z', turnAt: a.activity }
  update(step)
  assert.deepEqual(names(), ['最近', 'b', 'a'])
  const again = index('')
  applyUpdate(again, snapshot([step, b]))
  assert.deepEqual(byActivity(again).map(t => t.id), ['b', 'a'], 'a fresh snapshot agrees')
  update({ ...step, turnAt: step.activity })
  update(summary('c', { activity: '2026-12-20T12:00:00Z' }))
  assert.deepEqual(byActivity(fresh).map(t => t.id), ['a', 'c', 'b'])
  update({ ...b, pinned: true })
  assert.deepEqual(names(), ['置顶', 'b', '最近', 'a', 'c'])
  update({ ...b, archived: true })
  assert.deepEqual(names(), ['最近', 'a', 'c'])
  assert.deepEqual(flatten([old], new Set()).rows.map(r => r.label), ['最近', 'b', 'a'])
  applyUpdate(fresh, { t: 'reset', topic: 'index' })
  assert.deepEqual(byActivity(fresh), [])
  applyUpdate(fresh, snapshot([summary('z')]))
  assert.deepEqual(names(), ['最近', 'z'])
})

test('reminders preserve pin order, keep approvals visible, and avoid double-counting a due question', () => {
  const local = index('')
  const now = Date.parse('2027-01-02T00:00Z')
  const due = new Date(now + 2000).toISOString()
  const question = { title: '确认版本', request: { id: 'q1', kind: 'question' } }
  const permission = { title: '执行命令', request: { id: 'p1', kind: 'permission' } }
  applyUpdate(local, snapshot([
    summary('root', { pinned: true, order: 9, snoozedUntil: due }),
    summary('other', { pinned: true, order: 10 }),
    summary('work', { snoozedUntil: 'forever' }),
    summary('help', { parent: 'root', inbox: [question], snoozedUntil: due }),
    summary('urgent', { inbox: [permission], snoozedUntil: 'forever' }),
  ]))
  const rows = flatten([local], new Set(), now).rows
  assert.deepEqual(rows.filter(r => r.parent === 'attention').map(r => r.label), ['urgent'])
  assert.deepEqual(rows.filter(r => r.parent === 'pinned').map(r => r.label), ['other'])
  assert.deepEqual(rows.filter(r => r.parent === 'snoozed').map(r => r.label), ['root', 'help', 'work'])
  assert.equal(visibleOwner(local, 'help', now), 'help')
  const elapsed = flatten([local], new Set(['snoozed']), now + 2000).rows
  assert.deepEqual(elapsed.filter(r => r.parent === 'attention').map(r => r.label), ['root', 'help', 'urgent'])
  assert.equal(elapsed.find(r => r.key === 'snoozed').count, 1)
  assert.deepEqual(elapsed.filter(r => r.parent === 'pinned').map(r => r.label), ['root', 'other'])
  assert.equal(visibleOwner(local, 'help', now + 2000), 'root')
})

test('projects and conversations of the same age keep their places while the list is held', () => {
  const local = index(''), library = emptyLibrary(), now = Date.parse('2026-12-21T00:00:00Z')
  library.view = 'projects'
  applyUpdate(local, snapshot([summary('a', { cwd: '/one' }), summary('b', { cwd: '/one' }), summary('c', { cwd: '/two', turnAt: '2026-12-18T00:00:00Z' })]))
  const list = hold => sidebarRows(catalog([local], library, now, hold), library).map(r => r.label)
  const before = list(), hold = holding(catalog([local], library, now))
  assert.deepEqual(list(hold), before)
  for (const id of ['b', 'c']) applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...local.threads.get(id), turnAt: '2026-12-20T00:00:00Z' } })
  assert.deepEqual(list(hold), before)
  assert.notDeepEqual(list(), before)
})

test('requests wait in the order they were made, and everything keeps its place while the list is held', () => {
  const request = hour => [{ title: '执行命令', request: { id: 'p', kind: 'permission', at: '2026-12-20T' + hour + ':00:00Z' } }]
  const a = summary('a', { inbox: request('01'), turnAt: '2026-12-20T02:00:00Z' }), b = summary('b', { inbox: request('02'), turnAt: '2026-12-20T01:00:00Z' })
  const local = index('')
  applyUpdate(local, snapshot([a, b]))
  const library = emptyLibrary(), now = Date.parse('2026-12-21T00:00:00Z')
  const hold = holding(catalog([local], library, now))
  applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...b, turnAt: '2026-12-20T03:00:00Z' } })
  const names = hold => catalog([local], library, now, hold).threads.map(r => r.label)
  assert.deepEqual(names(hold), ['a', 'b'])
  assert.deepEqual(names(), ['b', 'a'])
  const change = (id, change) => applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...local.threads.get(id) ?? summary(id), ...change } })
  const shown = hold => sidebarRows(catalog([local], library, now, hold), library)
    .filter(r => r.parent === 'attention').map(r => (r.gone ? '✓' : '') + r.label)
  change('c', { inbox: request('04'), turnAt: '2026-12-20T05:00:00Z' })
  change('d', { inbox: request('03'), turnAt: '2026-12-20T04:00:00Z' })
  assert.deepEqual(shown(), ['a', 'b', 'd', 'c'])
  // What has been answered stays until the pointer leaves, even if it only
  // arrived while the pointer was there. The next one can't slide under it.
  assert.deepEqual(shown(hold), ['a', 'b', 'd', 'c'])
  for (const id of ['a', 'd']) change(id, { inbox: [] })
  assert.deepEqual(shown(hold), ['✓a', 'b', '✓d', 'c'])
  assert.equal(sidebarRows(catalog([local], library, now, hold), library)[0].count, 2)
  assert.deepEqual(shown(), ['b', 'c'])
  // A long list folds its newest, but never to hide a single row.
  for (const [id, hour] of [['e', '05'], ['f', '06'], ['g', '07'], ['h', '08']]) change(id, { inbox: request(hour) })
  assert.deepEqual(shown(), ['b', 'c', 'e', 'f', 'g', 'h'])
  change('i', { inbox: request('09') })
  assert.deepEqual(shown(), ['b', 'c', 'e', 'f', 'g', '再显示 2 个'])
  library.fold.set('attention', false)
  assert.equal(shown().length, 7)
})

test('a conversation that is done or put aside keeps its place while the list is held', () => {
  const local = index(''), library = emptyLibrary(), now = Date.parse('2026-12-21T00:00:00Z')
  applyUpdate(local, snapshot(['a', 'b', 'c'].map((id, i) => summary(id, { cwd: '/one', turnAt: '2026-12-20T0' + (9 - i) + ':00:00Z' }))))
  applyUpdate(local, { t: 'ev', topic: 'index', ev: summary('z', { cwd: '/two', turnAt: '2026-12-20T01:00:00Z' }) })
  const rows = hold => sidebarRows(catalog([local], library, now, hold), library)
  const list = hold => rows(hold).map(r => (r.gone ? '✓' : '') + r.label)
  const before = list(), hold = holding(catalog([local], library, now))
  assert.deepEqual(list(hold), before)
  const change = (id, change) => applyUpdate(local, { t: 'ev', topic: 'index', ev: { ...local.threads.get(id), ...change } })
  change('a', { archived: true })
  change('b', { snoozedUntil: 'forever' })
  change('z', { archived: true })
  assert.deepEqual(list(hold).filter(name => name !== '稍后处理'), before.map(name => ['a', 'b', 'z'].includes(name) ? '✓' + name : name))
  assert.deepEqual(rows(hold).filter(r => r.kind === 'project').map(r => r.count), [1, 0])
  assert.equal(new Set(rows(hold).map(r => r.key)).size, rows(hold).length)
  change('a', { archived: false })
  assert.ok(list(hold).includes('a'))
  assert.deepEqual(list().filter(name => ['b', 'z', 'two'].includes(name)), [])
})

test('a lead shows what its children are doing, and their requests name it', () => {
  const local = index(''), library = emptyLibrary(), now = Date.parse('2026-12-21T00:00:00Z')
  const inbox = [{ title: '执行命令', request: { id: 'p', kind: 'permission' } }]
  applyUpdate(local, snapshot([summary('lead'), summary('child', { parent: 'lead', state: 'running' }), summary('deep', { parent: 'child', inbox }),
    summary('side', { sideOf: 'lead', state: 'running' }), summary('old', { parent: 'lead' }), summary('alone')]))
  const data = catalog([local], library, now)
  const lead = data.threads.find(t => t.label === 'lead')
  assert.deepEqual(lead.children, { running: 2, waiting: 1 })
  assert.equal(data.threads.find(t => t.label === 'alone').children, undefined)
  assert.deepEqual(data.pending.map(r => [r.label, r.lead]), [['deep', 'lead']])
  assert.deepEqual(sidebarRows(data, library, 'working').filter(r => r.parent !== 'attention' && r.item).map(r => r.label), ['lead'])
})

test('projects in use today keep their order, and older ones follow by day', () => {
  const local = index(''), library = emptyLibrary()
  const day = (n, hour) => new Date(2026, 11, n, hour).toISOString()
  const use = (dir, turnAt) => applyUpdate(local, { t: 'ev', topic: 'index', ev: summary(dir, { cwd: '/' + dir, turnAt }) })
  applyUpdate(local, snapshot([]))
  use('beta', day(20, 9)); use('alpha', day(20, 8)); use('old', day(18, 8)); use('gamma', day(20, 7))
  const names = () => sidebarRows(catalog([local], library, Date.parse(day(20, 12))), library).filter(r => r.kind === 'project').map(r => r.label)
  assert.deepEqual(names(), ['alpha', 'beta', 'gamma', 'old'])
  use('gamma', day(20, 10))
  assert.deepEqual(names(), ['alpha', 'beta', 'gamma', 'old'])
  use('old', day(20, 11))
  assert.deepEqual(names(), ['alpha', 'beta', 'gamma', 'old'])
})

test('calendar reminders cross midnight, weekends, year boundaries and DST in local time', () => {
  const get = date => Object.fromEntries(reminderOptions(date.getTime()).map(option => [option.label, option.until]))
  const late = new Date(2026, 11, 31, 23, 59)
  const future = get(late)
  assert.ok(!('今天晚上' in future))
  assert.equal(localDateTime(new Date(future['明天'])), '2027-01-01T09:00')
  assert.equal(localDateTime(new Date(future['下周'])), '2027-01-04T09:00')
  assert.equal(reminderLabel(future['1 小时后'], late.getTime()), '明天 0:59')
  const monday = new Date(2027, 0, 4, 10)
  assert.equal(localDateTime(new Date(get(monday)['下周'])), '2027-01-11T09:00')
  const sunday = new Date(2027, 2, 14, 1, 55)
  const choices = get(sunday)
  assert.equal(Date.parse(choices['3 小时后']) - sunday.getTime(), 3 * 3600_000)
  assert.equal(localDateTime(new Date(choices['明天'])), '2027-03-15T09:00')
  assert.ok(!('下周' in choices))
  assert.equal(localDateTime(new Date(choices['今天晚上'])), '2027-03-14T18:00')
})

function machine(id, host, items) {
  const m = index(host)
  m.connection = { ...online, machine: { id, name: host || '本机' } }
  applyUpdate(m, snapshot(items))
  return m
}

test('projects use full machine and directory, groups cross both, and offline aliases have a single identity', () => {
  const threads = [
    summary('a', { cwd: '/src/frontend' }),
    summary('b', { cwd: '/client/frontend' }),
    summary('c', { cwd: '/src/frontend', pinned: true }),
  ]
  const local = machine('one', '', threads)
  const mirror = machine('one', 'alt', threads)
  const remote = machine('two', 'ssh', [summary('a', { cwd: '/src/frontend' }), summary('z', { archived: true })])
  const all = [local, mirror, remote]
  const group = { id: 'group:r', name: '上架准备' }
  const library = arrange(emptyLibrary(), all, new Set([identity(local, 'a'), identity(remote, 'a')]), group)
  assert.equal(library.placements.get(identity(mirror, 'a')), group.id)
  const data = catalog(all, library, 0)
  assert.equal(data.items.size, 4)
  assert.equal(data.projects.size, 3)
  assert.equal(data.projects.get(projectKey(local, '/src/frontend')).total, 2)
  assert.equal(data.archiveCount, 1)
  assert.deepEqual(sidebarRows(data, library).filter(r => r.parent === group.id).map(r => r.item.index.host), ['', 'ssh'])
  const focus = { ...library, project: { id: projectKey(remote, '/src/frontend') } }
  assert.deepEqual(sidebarRows(data, focus).map(r => r.label), ['上架准备', 'a'])
  assert.deepEqual(sidebarRows(catalog(all, dissolve(library, group.id, all), 0), dissolve(library, group.id, all))
    .filter(r => r.kind === 'project').map(r => r.project.id).sort(), [...data.projects.keys()].sort())
  mirror.connection = { t: 'connection', state: 'reconnecting', machine: mirror.connection.machine }
  assert.equal(catalog([mirror, local], library, 0).items.get(identity(mirror, 'a')).index.host, '')
  const other = machine('different', 'ssh', [summary('a', { cwd: '/src/frontend' })])
  assert.equal(catalog([other], library, 0).items.get(identity(other, 'a')).family, identity(other, 'a'))
})

test('moving a source leaves side chat forks and later promotions in their original place', () => {
  const source = summary('main')
  const side = summary('side', { sideOf: source.id, forkedFrom: source.id, forkMode: 'side' })
  const fork = summary('fork', { forkedFrom: side.id, forkMode: 'branch' })
  const m = machine('desktop', '', [source, side, fork])
  const group = { id: 'group:first', name: '准备发布' }
  const l = arrange(emptyLibrary(), [m], new Set([identity(m, source.id)]), group)
  const members = () => sidebarRows(catalog([m], l, 0), l).filter(r => r.parent === group.id).map(r => r.label)
  assert.deepEqual(members(), [source.id])
  applyUpdate(m, { t: 'ev', topic: 'index', ev: { ...side, sideOf: undefined } })
  assert.deepEqual(members(), [source.id])
  assert.equal(placements(m, l)(fork), identity(m, source.id))
})

test('moving a source keeps existing forks in place; future forks and edits inherit the new task group', () => {
  const branch = (id, from, opts) => summary(id, { forkMode: 'branch', forkedFrom: from, ...opts })
  const source = summary('a')
  const index = machine('desktop', '', [source, branch('previous', 'a'), branch('b', 'previous')])
  const group = { id: 'group:first', name: '同一任务' }
  const rename = { id: 'group:next', name: '另一个任务' }
  const select = (...ids) => new Set(ids.map(id => identity(index, id)))
  const patch = ev => applyUpdate(index, { t: 'ev', topic: 'index', ev })
  let l = arrange(emptyLibrary(), [index], select('a', 'previous', 'b'), group)
  patch(branch('b-2', 'b'))
  patch(branch('b-3', 'b-2', { forkMode: 'edit' }))
  assert.equal(placements(index, l)(index.threads.get('b-3')), group.id)
  l = arrange(l, [index], select('b'), rename)
  patch(branch('future', 'b'))
  patch(branch('edited', 'b', { forkMode: 'edit' }))
  patch({ ...index.threads.get('b'), archived: true })
  const members = group => sidebarRows(catalog([index], l, 0), l).filter(r => r.parent === group.id).map(r => r.label)
  assert.deepEqual(members(group), ['a', 'previous', 'b-2', 'b-3'])
  assert.deepEqual(members(rename), ['future', 'edited'])
  l = arrange(l, [index], select('edited'))
  assert.deepEqual(members(rename), ['future'])
  patch({ ...index.threads.get('future'), pinned: true })
  assert.deepEqual(members(rename), [])
  patch({ ...index.threads.get('future'), pinned: false })
  assert.deepEqual(members(rename), ['future'])
  l = dissolve(l, group.id, [index])
  assert.deepEqual(members(group), [])
  assert.deepEqual(members(rename), ['future'])
  assert.deepEqual(new Set(sidebarRows(catalog([index], l, 0), l).filter(r => r.item).map(r => r.label)),
    new Set(['a', 'previous', 'b-2', 'b-3', 'future', 'edited']))
})

test('the default shows live work across projects, carries family disclosure, and the inbox crosses every filter', () => {
  const dir = '/work/app'
  const list = Array.from({ length: 16 }, (_, i) => summary(String(i), { cwd: dir }))
  list[12].state = 'running'
  list[5].forkedFrom = '3'
  list[13].replyAt = '2026-12-19T00:00:00Z'
  const m = machine('host', '', [...list, summary('other', { cwd: '/demo', inbox: [{ title: 'ask' }] })])
  const l = emptyLibrary()
  const data = catalog([m], l, 0)
  const project = projectKey(m, dir)
  const names = () => sidebarRows(data, l).filter(r => r.item).map(r => r.label)
  assert.deepEqual(names(), ['other', '0', '1', '2', '3', '5', '12', 'other'])
  l.fold.set(project, true)
  assert.deepEqual(names(), ['other', 'other'])
  const closed = sidebarRows(data, l).find(r => r.key === project)
  assert.equal(closed.latest.label, '0')
  assert.equal(closed.working, 1)
  assert.equal(closed.unread, true)
  l.fold.set(project, false)
  assert.equal(names().length, 18)
  assert.deepEqual(names().slice(4, 7), ['3', '5', '4'])
  l.fold.set('family:' + identity(m, '3'), true)
  assert.ok(!names().includes('5'))
  assert.deepEqual(sidebarRows(data, l, 'unread').filter(r => r.item).map(r => r.label), ['other', '13'])
  assert.deepEqual(sidebarRows(data, l, 'working').filter(r => r.item).map(r => r.label), ['other', '12'])
})

test('thousands of nested or historical forks have bounded depth and no repeated rows', () => {
  const list = Array.from({ length: 14000 }, (_, i) => summary(String(i), {
    ...(i ? { forkedFrom: String(i - 1), forkMode: 'branch' } : {}),
    archived: i < 11000,
  })).reverse()
  const m = machine('local', '', list)
  const l = emptyLibrary()
  const data = catalog([m], l, 0)
  const compact = sidebarRows(data, l)
  assert.equal(compact.length, 2)
  assert.equal(compact[1].count, 2999)
  l.fold.set('family:' + identity(m, '0'), false)
  const rows = sidebarRows(data, l)
  assert.equal(new Set(rows.map(r => r.key)).size, 3001)
  assert.equal(Math.max(...rows.map(r => r.level)), 3)
})

test('a renamed or edited pin keeps its manual rank through several revisions', () => {
  const pin = (id, order, opts) => summary(id, { order, pinned: true, ...opts })
  const m = machine('desktop', '', [pin('a', 1), pin('b', 2), pin('c', 3, { archived: true, pinned: false }),
    pin('edit', 3, { archived: true, pinned: false, forkedFrom: 'c', forkMode: 'edit' }),
    pin('now', 3, { forkedFrom: 'edit', forkMode: 'edit' }),
    pin('fork', 4, { forkedFrom: 'c', forkMode: 'branch' })])
  const l = { ...emptyLibrary(), pins: ['c', 'a', 'b'].map(id => identity(m, id)) }
  assert.deepEqual(catalog([m], l, 0).pinned.map(t => t.thread.id), ['now', 'a', 'b', 'fork'])
})

test('a project pin survives the last archive, snooze and task group move on its original machine only', () => {
  const l = emptyLibrary()
  const m = items => machine('one', '', items)
  const cwd = '/workspace/ui'
  const key = projectKey(m([]), cwd)
  l.projectPins = [key]
  l.projectNames.set(key, '界面')
  const now = Date.now()
  for (const flags of [{ archived: true }, { snoozedUntil: 'forever' }, { pinned: true }, {}]) {
    const local = m([summary('a', { cwd, ...flags })])
    const grouped = arrange(l, [local], new Set([identity(local, 'a')]), { id: 'g', name: '发布' })
    const data = catalog([local], grouped, now)
    const rows = sidebarRows(data, grouped)
    const shortcut = rows.find(row => row.key === key)
    assert.equal(shortcut.label, '界面')
    assert.equal(shortcut.count, 0)
    assert.equal(shortcut.expanded, undefined)
    assert.equal(rows.filter(r => r.item?.thread.id === 'a').length, flags.archived || flags.snoozedUntil ? 0 : 1)
    assert.ok(!sidebarRows(data, grouped, 'unread').some(r => r.key === key))
  }
  const moved = machine('two', '', [summary('a', { cwd, archived: true })])
  assert.equal(catalog([moved], l, now).projects.size, 0)
})
