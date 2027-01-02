import type { Attention, Summary } from './messages'
import { attentionItems, reminderTime, snoozed } from './reminders'
import { projectTitles } from './projects'
import { byActivity, mainThread, rank, visibleOwner, type MachineIndex } from './sidebar'
import { distinctMachines, identity, isUnread, placements, projectKey, working, type Group, type Library, type Origin } from './library'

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
  // What its child conversations and side chats are up to.
  children?: Children
}
export interface Children { running: number, waiting: number }

const busy = (item: Entry) => working(item.thread) || !!item.children?.running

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
  // The conversation that started the one asking.
  lead?: string
  // Handled while the pointer was over the list. What became of it.
  gone?: string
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
function entry(index: Origin, thread: Summary, family: string, project: string, library: Library, children?: Children): Entry {
  const key = identity(index, thread.id)
  const unread = isUnread(library, key, thread)
  const cached = entries.get(thread)
  if (cached && cached.index.connection === index.connection && cached.index.status === index.status &&
      cached.index.host === index.host && cached.family === family && cached.unread === unread &&
      cached.children?.running === children?.running && cached.children?.waiting === children?.waiting) return cached
  const item = {
    key, index, thread, project, family, unread, children,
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
// order until it leaves, and the ones that have been dealt with keep their
// place, so that a second click never reaches the next one.
export interface Hold { rank: ReadonlyMap<string, number>, pinned: Map<string, boolean>, pending: Map<string, Row> }
export function holding({ items }: Catalog): Hold {
  const order = [...items.values()].sort((a, b) => b.time - a.time)
  return { rank: new Map(order.map((item, i) => [item.key, -i])), pinned: new Map(), pending: new Map() }
}
// Requests shown before the list is expanded.
const few = 5

// Child conversations stay out of the list. Count the ones at work or
// waiting for the user with the conversation that stands for them.
function delegated(index: MachineIndex, now: number) {
  const counts = new Map<string, Children>()
  for (const t of index.threads.values()) {
    if (t.archived || !(t.parent || t.sideOf) || !(t.inbox?.length || working(t))) continue
    const owner = visibleOwner(index, t.id, now)
    if (!owner || owner === t.id) continue
    let count = counts.get(owner)
    if (!count) counts.set(owner, count = { running: 0, waiting: 0 })
    count[t.inbox?.length ? 'waiting' : 'running']++
  }
  return counts
}

export function catalog(machines: MachineIndex[], library: Library, now: number, hold?: Hold) {
  const pending: Row[] = [], pinned: Entry[] = [], later: Entry[] = [], threads: Entry[] = []
  const projects = new Map<string, Project>()
  const projectPins = new Set(library.projectPins)
  const items = new Map<string, Entry>()
  const gone = new Map<string, string>()
  const origins = distinctMachines(machines)
  const order = new Map(library.pins.map((id, i) => [id, i]))
  const time = (item: Entry) => hold?.rank.get(item.key) ?? item.time
  let archiveCount = 0
  for (const index of origins) {
    const { host, connection, status } = index
    const origin = { host, connection, status }
    const resolve = placements(index, library)
    const titles = projectTitles(index, library)
    const children = delegated(index, now)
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
      const before = hold?.pinned.get(identity(index, t.id))
      if (!list && !hidden && !attention.length && before === undefined) continue
      const project = directory(t.cwd ?? '')
      const item = entry(origin, t, resolve(t), project.id, library, children.get(t.id))
      items.set(item.key, item)
      const owner = attention.length && (t.parent || t.sideOf) ? index.threads.get(visibleOwner(index, t.id, now) ?? '') : undefined
      attention.forEach((a, i) => pending.push({
        kind: 'request', key: 'request:' + item.key + ':' + (a.request?.id ?? i), parent: 'attention',
        label: item.label, item, attention: a, level: 2, lead: owner && owner !== t ? owner.name || owner.id : undefined,
      }))
      if (before !== undefined && (hidden || t.archived)) {
        gone.set(item.key, hidden ? '稍后处理' : '已搞定')
        projects.set(project.id, project)
        project.latest = Math.max(project.latest, item.time)
        if (before) pinned.push(item)
        else threads.push(item)
      }
      if (hidden) later.push(item)
      else if (list) {
        if (!project.total++) projects.set(project.id, project)
        project.latest = Math.max(project.latest, item.time)
        if (busy(item)) project.active++
        hold?.pinned.set(item.key, t.pinned)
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
  if (hold || origins.length > 1) threads.sort((a, b) => time(b) - time(a))
  const waiting = pending.length
  if (hold) {
    const now = new Set(pending.map(row => row.key))
    for (const row of pending) hold.pending.set(row.key, row)
    for (const [key, row] of hold.pending) if (!now.has(key)) pending.push({ ...row, gone: '已处理' })
  }
  // Whoever has waited longest comes first, and new ones join at the end.
  const asked = ({ attention, item }: Row) => Date.parse(attention!.request?.at ?? item!.thread.activity) || 0
  pending.sort((a, b) => asked(a) - asked(b))
  pinned.sort((a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity) || a.thread.order - b.thread.order)
  later.sort((a, b) => reminderTime(a.thread.snoozedUntil) - reminderTime(b.thread.snoozedUntil))
  return { items, pending, waiting, gone, pinned, later, threads, archiveCount, projects, origins }
}
export type Catalog = ReturnType<typeof catalog>

// Following every turn would reshuffle the projects all day long. The ones
// in use today come first, by name. Older ones follow by day.
export function orderedProjects(projects: Map<string, Project>, library: Library) {
  const pinned = new Map(library.projectPins.map((id, i) => [id, i]))
  const day = new Map([...projects.values()].map(p => [p, new Date(p.latest).setHours(0, 0, 0, 0) || 0]))
  return [...projects.values()].sort((a, b) => (pinned.get(a.id) ?? 1e9) - (pinned.get(b.id) ?? 1e9) ||
    day.get(b)! - day.get(a)! || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) || (a.id < b.id ? -1 : 1))
}

export function matches(item: Entry, library: Library, filter: Filter) {
  if (library.project && item.project !== library.project.id) return false
  switch (filter) {
    case 'all': return true
    case 'working': return busy(item)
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
    if (compact && rows.length - start >= 5 && !family.some(t => t.key === current || busy(t))) {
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
    const shown = (t: Entry) => t === head || expanded || !folded && (t.key === current || busy(t))
    rows.push({ ...row(head, parent), expanded, count: family.length - 1, unread: family.some(t => t.unread && !shown(t)) })
    for (const child of family) if (child !== head && shown(child)) rows.push(row(child, head.key, 3))
  }
  if (hidden === 1) rows.push(row(last!, parent))
  else if (hidden) rows.push(more(parent, hidden))
}

export function sidebarRows(data: Catalog, library: Library, filter: Filter = 'all', current?: string) {
  const rows: Row[] = []
  const { fold, project } = library
  const { pending, waiting, gone, pinned, later, threads, projects } = data
  const match = (item: Entry) => matches(item, library, filter)
  const open = (key: string) => !fold.get(key)
  if (pending.length) {
    rows.push({ key: 'attention', kind: 'attention', label: '等你处理', count: waiting, expanded: open('attention'), level: 1 })
    if (open('attention')) {
      const hidden = fold.has('attention') || pending.length <= few + 1 ? 0 : pending.length - few
      rows.push(...pending.slice(0, pending.length - hidden))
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
    const count = list.filter(item => !gone.has(item.key)).length
    if (folded) {
      rows.push({ ...heading, expanded: false, count,
        latest: list[0], working: list.filter(busy).length, unread: list.some(item => item.unread) })
      return
    }
    rows.push({ ...heading, expanded: true, count })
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
  // Pin a project independently of its threads.
  if (perProject) for (const key of library.projectPins) {
    const list = other.get(key), project = projects.get(key)
    if (!project) continue
    const heading: Row = { key, kind: 'project', label: project.name, project, level: 1 }
    if (list) {
      section(heading, list)
      other.delete(key)
    } else if (filter === 'all') rows.push({ ...heading, count: 0 })
  }
  if (!perProject) {
    const list = other.get('recent')
    if (list) section({ key: 'recent', kind: 'recent', label: '最近', level: 1 }, list)
  } else for (const p of orderedProjects(projects, library)) {
    const list = other.get(p.id)
    if (list) section({ key: p.id, kind: 'project', label: p.name, project: p, level: 1 }, list)
  }
  // A conversation can be in its old place and under 稍后处理 at once.
  return gone.size ? rows.map(row => gone.has(row.key) && row.parent !== 'snoozed'
    ? { ...row, key: 'gone:' + row.key, gone: gone.get(row.key) } : row) : rows
}
