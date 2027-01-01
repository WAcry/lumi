import { snoozed } from './reminders'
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
        // A thread moves when a turn starts or ends. Following every step
        // of every running turn would reshuffle the list under the pointer.
        if (previous?.turn === t.turn && previous.state === t.state) t.rank = previous.rank ?? previous.activity
        // Source titles are searchable even when the parent is active.
        if (t.archived || previous?.archived || previous?.name !== t.name) {
          index.archiveRevision = (index.archiveRevision ?? 0) + 1
        }
        if (index.ordered) updateOrder(index.ordered, previous, t)
        index.threads.set(t.id, t)
      }
  }
}

function activity(t: Pick<Summary, 'activity'>) {
  return Date.parse(t.activity) || 0
}

export function rank(t: Pick<Summary, 'activity' | 'rank'>) {
  return Date.parse(t.rank ?? t.activity) || 0
}

export function byActivity(index: MachineIndex): readonly Summary[] {
  return index.ordered ??= [...index.threads.values()].sort((a, b) => rank(b) - rank(a))
}

function updateOrder(order: Summary[], previous: Summary | undefined, next: Summary) {
  const at = previous ? order.indexOf(previous) : -1
  if (at >= 0 && rank(previous!) === rank(next)) {
    order[at] = next
    return
  }
  if (at >= 0) order.splice(at, 1)
  const time = rank(next)
  let lo = 0, hi = order.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rank(order[mid]) > time) lo = mid + 1
    else hi = mid
  }
  order.splice(lo, 0, next)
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
  let remaining = index.threads.size
  while (current && remaining-- > 0 && !snoozed(current, now) && (!current.pinned || current.archived) && !mainThread(current)) {
    current = index.threads.get(current.parent || current.sideOf || '')
  }
  return current?.id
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

export function status(t: Summary, now: number, unread = false) {
  const { state, inbox } = t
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
