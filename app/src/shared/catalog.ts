import type { Attention, Summary } from './messages'
import { attentionItems, reminderTime, snoozed } from './reminders'
import { projectTitles } from './projects'
import { byActivity, mainThread, rank, type MachineIndex } from './sidebar'
import { distinctMachines, identity, placements, projectKey, working, type Group, type Library, type Origin } from './library'

export interface Project {
  id: string
  name: string
  detail?: string
  pinned: boolean
  cwd: string
  index: Origin
  total: number
  active: number
  latest: number
}

export interface Entry {
  key: string
  label: string
  time: number
  thread: Summary
  index: Origin
  project: string
  family: string
  unread: boolean
}

export interface Row {
  kind: 'attention' | 'snoozed' | 'pinned' | 'project' | 'recent' | 'group' | 'thread' | 'request' | 'more'
  key: string
  label: string
  parent?: string
  expanded?: boolean
  count?: number
  latest?: Entry
  working?: number
  unread?: boolean
  level: number
  group?: Group
  project?: Project
  item?: Entry
  attention?: Attention
}

export const filters = {
  all: { label: '全部会话', scope: '', empty: '这里还没有会话' },
  working: { label: '进行中', scope: '只看进行中', empty: '暂无进行中的会话' },
  unread: { label: '未读', scope: '只看未读', empty: '已全部读完' },
  drafts: { label: '有草稿', scope: '只看有草稿的会话', empty: '这里还没有会话草稿' },
}
export type Filter = keyof typeof filters

// These all share a virtual list. Entries retain just enough machine metadata
// to render and act, never the Map containing a whole version of the index.
const entries = new WeakMap<Summary, Entry>()
function entry(index: Origin, thread: Summary, family: string, project: string, library: Library): Entry {
  const key = identity(index, thread.id)
  const unread = !!thread.replyAt && library.read.get(key) !== thread.replyAt
  const cached = entries.get(thread)
  if (cached && cached.index.connection === index.connection && cached.index.status === index.status &&
      cached.index.host === index.host && cached.family === family && cached.unread === unread) return cached
  const item = {
    key, index, thread, project, family, unread,
    label: thread.name || thread.id, time: rank(thread),
  }
  entries.set(thread, item)
  return item
}

// A replacement edit inherits the manually sorted slot. A normal fork
// only inherits its group and can be pinned separately.
function inheritPin(order: Map<string, number>, index: MachineIndex, { thread, key }: Entry) {
  if (!order.size || order.has(key) || thread.forkMode !== 'edit') return
  const visited = new Set<string>()
  let prior: Summary | undefined = thread
  while (prior?.forkMode === 'edit' && prior.forkedFrom && !visited.has(prior.id)) {
    visited.add(prior.id)
    const slot = order.get(identity(index, prior.forkedFrom))
    if (slot !== undefined) {
      order.set(key, slot)
      return
    }
    prior = index.threads.get(prior.forkedFrom)
  }
}

// Where everything was when the pointer came over the list. Rows stay in that
// order until it leaves, so that none trade places under it. New
// conversations still go to the top. New requests join the end of the list,
// in the order they arrive.
export interface Hold { rank: ReadonlyMap<string, number>, requests: string[], before: number }
export function holding({ items, pending }: Catalog): Hold {
  const order = [...items.values()].sort((a, b) => b.time - a.time)
  return { rank: new Map(order.map((item, i) => [item.key, -i])), requests: pending.map(row => row.key), before: pending.length }
}
// Requests shown before the list is expanded.
const few = 2

export function catalog(machines: MachineIndex[], library: Library, now: number, hold?: Hold) {
  let fresh = 0
  const pending: Row[] = [], pinned: Entry[] = [], later: Entry[] = [], threads: Entry[] = []
  const projects = new Map<string, Project>()
  const projectPins = new Set(library.projectPins)
  const items = new Map<string, Entry>()
  const origins = distinctMachines(machines)
  const order = new Map(library.pins.map((id, i) => [id, i]))
  const time = (item: Entry) => hold?.rank.get(item.key) ?? item.time
  let archiveCount = 0
  for (const index of origins) {
    const { host, connection, status } = index
    const origin = { host, connection, status }
    const resolve = placements(index, library)
    const titles = projectTitles(index, library)
    const directories = new Map<string, Project>()
    function directory(cwd: string) {
      let project = directories.get(cwd)
      if (!project) {
        const title = titles.get(cwd)
        const id = projectKey(index, cwd)
        project = { id, name: title?.name || (host ? connection.machine?.name || host : '本机'), detail: title?.detail,
          cwd, index: origin, pinned: projectPins.has(id), total: 0, active: 0, latest: -Infinity }
        directories.set(cwd, project)
      }
      return project
    }
    for (const t of byActivity(index)) {
      const hidden = snoozed(t, now)
      const list = !t.archived && (t.pinned || mainThread(t))
      if (t.archived) archiveCount++
      const attention = connection.state === 'online' && (t.inbox?.length || t.snoozedUntil) ? attentionItems(t, now) : []
      if (!list && !hidden && !attention.length) continue
      const project = directory(t.cwd ?? '')
      const item = entry(origin, t, resolve(t), project.id, library)
      items.set(item.key, item)
      attention.forEach((a, i) => pending.push({
        kind: 'request', key: 'request:' + item.key + ':' + (a.request?.id ?? i), parent: 'attention',
        label: item.label, item, attention: a, level: 2,
      }))
      if (hidden) later.push(item)
      else if (list) {
        if (!project.total++) projects.set(project.id, project)
        project.latest = Math.max(project.latest, time(item))
        if (working(t)) project.active++
        if (t.pinned) {
          pinned.push(item)
          inheritPin(order, index, item)
        } else threads.push(item)
      }
    }
    // A pinned directory is a shortcut even after its last conversation
    // has been archived or put aside. Use the same machine-bound identity.
    if (library.projectPins.some(id => !projects.has(id))) {
      for (const cwd of titles.keys()) {
        const id = projectKey(index, cwd)
        if (projectPins.has(id) && !projects.has(id)) projects.set(id, directory(cwd))
      }
    }
  }
  if (hold || origins.length > 1) {
    threads.sort((a, b) => time(b) - time(a))
    pending.sort((a, b) => time(b.item!) - time(a.item!))
  }
  if (hold) {
    const { requests, before } = hold
    requests.push(...pending.flatMap(row => requests.includes(row.key) ? [] : [row.key]).reverse())
    pending.sort((a, b) => requests.indexOf(a.key) - requests.indexOf(b.key))
    fresh = pending.filter(row => requests.indexOf(row.key) >= before).length
  }
  pinned.sort((a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity) || a.thread.order - b.thread.order)
  later.sort((a, b) => reminderTime(a.thread.snoozedUntil) - reminderTime(b.thread.snoozedUntil))
  return { items, pending, fresh, pinned, later, threads, archiveCount, projects, origins }
}
export type Catalog = ReturnType<typeof catalog>

export function orderedProjects(projects: Map<string, Project>, library: Library) {
  const pinned = new Map(library.projectPins.map((id, i) => [id, i]))
  return [...projects.values()].sort((a, b) =>
    (pinned.get(a.id) ?? Infinity) - (pinned.get(b.id) ?? Infinity) || b.latest - a.latest)
}

export function matches(item: Entry, library: Library, filter: Filter) {
  if (library.project && item.project !== library.project.id) return false
  switch (filter) {
    case 'all': return true
    case 'working': return working(item.thread)
    case 'unread': return item.unread
    case 'drafts': return library.threadDrafts.has(item.key)
  }
}

const cachedRows = new WeakMap<Entry, Row>()
function row(item: Entry, parent: string, level = 2): Row {
  const existing = cachedRows.get(item)
  if (existing?.parent === parent && existing.level === level) return existing
  const value: Row = { kind: 'thread', key: item.key, item, label: item.label, parent, level }
  cachedRows.set(item, value)
  return value
}

function add<T>(map: Map<string, T[]>, key: string, item: T) {
  const previous = map.get(key)
  if (previous) previous.push(item)
  else map.set(key, [item])
}

function more(key: string, n: number): Row {
  return { kind: 'more', key: 'more:' + key, parent: key, label: '再显示 ' + n + ' 个', level: 2 }
}

// One stable title and one level of disclosure for a whole family of forks.
// Its position follows the latest activity anywhere in the family.
function appendFamilies(rows: Row[], items: Entry[], parent: string, library: Library, current: string | undefined, compact: boolean) {
  // Common case: a long chronological list without branches.
  if (!compact && items.every(item => item.key === item.family)) {
    for (const item of items) rows.push(row(item, parent))
    return
  }
  const families = new Map<string, Entry[]>()
  for (const item of items) add(families, item.family, item)
  const start = rows.length
  let hidden = 0
  let last: Entry | undefined
  for (const [id, family] of families) {
    if (compact && rows.length - start >= 5 && !family.some(t => t.key === current || working(t.thread))) {
      hidden += family.length
      last = family[0]
      continue
    }
    if (family.length === 1) {
      rows.push(row(family[0], parent))
      continue
    }
    const head = family.find(t => t.key === id) ?? family[0]
    const folded = library.fold.get('family:' + id)
    const expanded = !(folded ?? family.length > 3)
    rows.push({ ...row(head, parent), expanded, count: family.length - 1 })
    if (folded) continue
    for (const child of family) {
      if (child === head) continue
      if (expanded || child.key === current || working(child.thread)) rows.push(row(child, head.key, 3))
    }
  }
  if (hidden === 1) rows.push(row(last!, parent))
  else if (hidden) rows.push(more(parent, hidden))
}

export function sidebarRows(data: Catalog, library: Library, filter: Filter = 'all', current?: string) {
  const rows: Row[] = []
  const { fold, project } = library
  const { pending, fresh, pinned, later, threads, projects } = data
  const match = (item: Entry) => matches(item, library, filter)
  const open = (key: string) => !fold.get(key)
  if (pending.length) {
    rows.push({ key: 'attention', kind: 'attention', label: '等你处理', count: pending.length, expanded: open('attention'), level: 1 })
    if (open('attention')) {
      // New ones show right away, past the ones that are not listed yet.
      const hidden = fold.has('attention') ? 0 : Math.max(0, pending.length - fresh - few)
      rows.push(...pending.slice(0, pending.length - fresh - hidden), ...pending.slice(pending.length - fresh))
      if (hidden) rows.push(more('attention', hidden))
    }
  }
  if (later.length) {
    const expanded = fold.get('snoozed') === false
    rows.push({ key: 'snoozed', kind: 'snoozed', label: '稍后处理', count: later.length, expanded, level: 1 })
    if (expanded) for (const t of later) rows.push(row(t, 'snoozed'))
  }
  const favorites = pinned.filter(match)
  if (favorites.length) {
    rows.push({ key: 'pinned', kind: 'pinned', label: '置顶', count: favorites.length, expanded: open('pinned'), level: 1 })
    if (open('pinned')) for (const t of favorites) rows.push(row(t, 'pinned'))
  }
  const perProject = !project && library.view === 'projects' && (projects.size > 1 || !!projects.values().next().value?.pinned)
  const manual = new Map(library.groups.map(g => [g.id, g]))
  const assigned = new Map<string, Entry[]>(), other = new Map<string, Entry[]>()
  for (const t of threads) {
    if (!match(t)) continue
    if (manual.has(t.family)) add(assigned, t.family, t)
    else add(other, perProject ? t.project : 'recent', t)
  }

  function section(heading: Row, list: Entry[]) {
    const { key } = heading
    const folded = fold.get(key)
    // Automatic previews keep live work visible. An explicit fold always
    // means one row, with a summary of anything that still needs attention.
    if (folded) {
      rows.push({ ...heading, expanded: false, count: list.length,
        latest: list[0], working: list.filter(item => working(item.thread)).length, unread: list.some(item => item.unread) })
      return
    }
    rows.push({ ...heading, expanded: true, count: list.length })
    if (heading.kind === 'group') {
      for (const item of list) rows.push(row(item, key))
      return
    }
    const compact = folded === undefined && perProject && list.length > 6 && filter === 'all'
    appendFamilies(rows, list, key, library, current, compact)
  }

  for (const group of library.groups) {
    const list = assigned.get(group.id)
    if (list || !project && filter === 'all') {
      section({ key: group.id, kind: 'group', label: group.name, group, level: 1 }, list ?? [])
    }
  }
  // Pin a project independently of its threads. A filtered view still follows
  // the latest matching activity, even when other projects are busier.
  if (perProject) for (const key of library.projectPins) {
    const list = other.get(key), project = projects.get(key)
    if (!project) continue
    const heading: Row = { key, kind: 'project', label: project.name, project, level: 1 }
    if (list) {
      section(heading, list)
      other.delete(key)
    } else if (filter === 'all') rows.push({ ...heading, count: 0 })
  }
  for (const [key, list] of other) {
    const p = projects.get(key)
    section(p
      ? { key, kind: 'project', label: p.name, project: p, level: 1 }
      : { key, kind: 'recent', label: '最近', level: 1 }, list)
  }
  return rows
}
