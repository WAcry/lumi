import { attentionItems, reminderTime, snoozed } from './reminders'
import type { Attention, Status, Summary, Update } from './messages'

type Connection = Extract<Update, { t: 'connection' }>

export interface MachineIndex {
  host: string
  connection: Connection
  threads: Map<string, Summary>
  ordered?: Summary[]
  archiveRevision?: number
  status?: Status
}

// Carry the version the user saw all the way from opening a menu or
// starting a drag to the committing daemon.
export function threadRef(index: Pick<MachineIndex, 'host' | 'connection'>, t: Summary) {
  return { host: index.host, machine: index.connection.machine?.id, thread: t.id, expected: t.triageVersion ?? 0 }
}

export type ThreadRef = ReturnType<typeof threadRef>

export const folderName = (dir = '') => dir.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || dir

export const harnessNames = { claude: 'Claude Code', codex: 'Codex' }

export function harnessName(id: string) {
  return id === 'claude' || id === 'codex' ? harnessNames[id] : id
}

export function instanceName(id: string, status?: Status) {
  return status?.instances.find(i => i.id === id)?.name || harnessName(id)
}

export function color(thread?: { color?: string, instance?: string, harness?: string }, status?: Status,
  accent = 'var(--default-accent)') {
  const id = thread ? thread.instance : status?.default
  const instance = status?.instances.find(i => i.id === id)
  const harness = thread?.harness ?? instance?.harness
  return thread?.color || instance?.color ||
    (harness === 'codex' ? '#4a7fd9' : harness === 'claude' ? '#d97a4a' : accent)
}

// Called on a private, mutable copy for each animation frame.
export function applyUpdate(index: MachineIndex, update: Update) {
  if (update.t === 'connection') {
    index.connection = update
    return
  }
  if (update.topic !== 'index') return
  links.delete(index)
  if (update.t === 'reset' || update.t === 'snapshot') index.archiveRevision = (index.archiveRevision ?? 0) + 1
  switch (update.t) {
    case 'status': index.status = update.data; break
    case 'reset':
      index.ordered = undefined
      index.threads.clear()
      break
    case 'snapshot': {
      if (Array.isArray(update.data)) return
      index.ordered = undefined
      const inbox = new Map<string, Attention[]>()
      for (const item of update.data.inbox) {
        if (!inbox.has(item.thread)) inbox.set(item.thread, [])
        inbox.get(item.thread)!.push(item)
      }
      index.threads.clear()
      for (const t of update.data.threads) {
        index.threads.set(t.id, { ...t, inbox: inbox.get(t.id) ?? t.inbox })
      }
      break
    }
    case 'ev':
      // An event replaces this thread including its entire inbox.
      if (typeof update.ev.id === 'string') {
        const t = update.ev as Summary
        const previous = index.threads.get(t.id)
        // Source titles are searchable even when the parent is active.
        if (t.archived || previous?.archived || previous?.name !== t.name) {
          index.archiveRevision = (index.archiveRevision ?? 0) + 1
        }
        if (index.ordered) updateOrder(index.ordered, previous, t)
        index.threads.set(t.id, t)
      }
  }
}

export interface Row {
  key: string
  parent?: string
  expanded?: boolean
  count?: number
  kind: 'attention' | 'pinned' | 'machine' | 'snoozed' | 'thread' | 'request'
  label: string
  index?: Pick<MachineIndex, 'connection' | 'status' | 'host'>
  thread?: Summary
  attention?: Attention
}

function activity(t: Pick<Summary, 'activity'>) {
  return Date.parse(t.activity) || 0
}

export function byActivity(index: MachineIndex): readonly Summary[] {
  return index.ordered ??= [...index.threads.values()].sort((a, b) => activity(b) - activity(a))
}

function updateOrder(order: Summary[], previous: Summary | undefined, next: Summary) {
  const at = previous ? order.indexOf(previous) : -1
  if (at >= 0 && previous?.activity === next.activity) {
    order[at] = next
    return
  }
  if (at >= 0) order.splice(at, 1)
  const time = activity(next)
  let lo = 0, hi = order.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (activity(order[mid]) > time) lo = mid + 1
    else hi = mid
  }
  order.splice(lo, 0, next)
}

// Keep only the machine's display metadata. Retaining its entire snapshot
// on a row would also retain past versions of the whole conversation list.
const rowsByThread = new WeakMap<Summary, Row>()
function threadRow(index: MachineIndex, thread: Summary, parent: string): Row {
  const { host, connection, status } = index
  const cached = rowsByThread.get(thread)
  if (cached?.index?.connection === connection && cached.index.status === status &&
    cached.index.host === host && cached.parent === parent) return cached
  const key = JSON.stringify(['thread', host, thread.id])
  const row: Row = { key, kind: 'thread', label: thread.name || thread.id, thread, parent, index: { host, connection, status } }
  rowsByThread.set(thread, row)
  return row
}

// An immutable machine snapshot is shared by the sidebar and every open pane.
const links = new WeakMap<MachineIndex, Map<string, Summary[]>>()

export function related(index: MachineIndex, thread: string): readonly Summary[] {
  let linked = links.get(index)
  if (!linked) {
    linked = new Map()
    const add = (owner: string, t: Summary) => {
      const group = linked!.get(owner)
      if (group) group.push(t)
      else linked!.set(owner, [t])
    }
    for (const t of index.threads.values()) {
      const owner = t.parent || t.sideOf
      if (owner) add(owner, t)
      if (t.forkedFrom && t.forkedFrom !== owner) add(t.forkedFrom, t)
    }
    links.set(index, linked)
  }
  return linked.get(thread) ?? []
}

export function mainThread(t: Summary) {
  return !t.parent && !t.sideOf
}

export function visibleOwner(index: MachineIndex, id: string, now = Date.now()) {
  let current = index.threads.get(id)
  while (current && !snoozed(current, now) && (!current.pinned || current.archived) && !mainThread(current)) {
    current = index.threads.get(current.parent || current.sideOf || '')
  }
  return current?.id
}

export function flatten(machines: MachineIndex[], closed: Set<string>, now = Date.now()) {
  const pending: Row[] = [], pinned: Row[] = [], main: Row[] = []
  const later: Row[] = []
  let archiveCount = 0, snoozeCount = 0
  for (const index of machines) {
    const { host, connection } = index
    const group = 'machine:' + host
    const machine = connection.machine?.name
    const expanded = !closed.has(group)
    main.push({
      kind: 'machine', key: group, index, expanded,
      label: host ? machine || host : machine ? '本机 · ' + machine : '本机',
    })
    for (const thread of byActivity(index)) {
      const { id, name } = thread
      if (snoozed(thread, now)) {
        snoozeCount++
        if (!closed.has('snoozed')) later.push(threadRow(index, thread, 'snoozed'))
        continue
      }
      if ((thread.inbox?.length || thread.snoozedUntil) && connection.state === 'online') {
        attentionItems(thread, now).forEach((attention, i) => pending.push({
          thread, index, label: name || id, kind: 'request', attention, parent: 'attention',
          key: JSON.stringify(['request', host, id, attention.request?.id ?? i]),
        }))
      }
      if (thread.archived) archiveCount++
      else if (thread.pinned) pinned.push(threadRow(index, thread, 'pinned'))
      else if (mainThread(thread) && expanded) main.push(threadRow(index, thread, group))
    }
  }
  const rows: Row[] = []
  function section(kind: 'attention' | 'pinned' | 'snoozed', label: string, items: Row[], count?: number) {
    if (!(count ?? items.length)) return
    const expanded = !closed.has(kind)
    rows.push({ key: kind, kind, label, count, expanded })
    if (expanded) for (const row of items) rows.push(row)
  }
  section('attention', '等你处理', pending, pending.length)
  pinned.sort((a, b) => a.thread!.order - b.thread!.order)
  later.sort((a, b) => reminderTime(a.thread!.snoozedUntil) - reminderTime(b.thread!.snoozedUntil))
  section('snoozed', '稍后处理', later, snoozeCount)
  section('pinned', '置顶', pinned)
  for (const row of main) rows.push(row)
  return { rows, archiveCount }
}

export function age(t: Pick<Summary, 'activity'>, now: number) {
  const time = activity(t)
  if (!time) return ''
  const minutes = Math.floor((now - time) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return minutes + ' 分钟'
  if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时'
  if (minutes < 2880) return '昨天'
  return Math.floor(minutes / 1440) + ' 天'
}

export function attentionText(item: Attention) {
  const q = item.request
  if (q?.kind === 'question') return q.questions?.length ? '问了 ' + q.questions.length + ' 个问题' : '等你回答'
  if (q) return '等你批准'
  if (item.title.startsWith('failed:')) return '出错'
  if (item.title.startsWith('paused:')) return '已暂停'
  if (item.title.includes('waiting on each other')) return '线程互相等待'
  return '等你处理'
}

export function status(t: Summary, now: number) {
  const { state, inbox, unread } = t
  if (inbox?.length) return { icon: 'attention', text: attentionText(inbox.find(i => i.request) ?? inbox[0]) }
  if (state === 'failed') return { icon: 'error', text: '出错' }
  if (state === 'running') return { icon: 'running', text: '运行中' }
  if (t.status.startsWith('interrupted')) return { icon: 'interrupted', text: '被打断' }
  if (state === 'starting') return { icon: 'starting', text: '启动中' }
  let text = age(t, now)
  if (state === 'stopped') text = '已停止'
  else if (state === 'queued') text = '排队中'
  else if (t.status.startsWith('paused:')) text = '已暂停'
  else if (t.status.startsWith('owes a reply to ')) {
    text = '待回复 ' + t.status.slice(16).replace(/thr_\w+ \(([^)]+)\)/g, '$1')
  } else if (t.status.startsWith('waiting for ')) {
    text = '在等 ' + t.status.slice(12).replace(/thr_\w+ \(([^)]+)\)/g, '$1')
  }
  return { icon: unread ? 'unread' : '', text }
}
