import type { Attention, Status, Summary, Update } from './messages'

type Connection = Extract<Update, { t: 'connection' }>

export interface MachineIndex {
  host: string
  connection: Connection
  threads: Map<string, Summary>
  status?: Status
}

export const harnessNames = { claude: 'Claude Code', codex: 'Codex' }

export function harnessName(id: string) {
  return id === 'claude' || id === 'codex' ? harnessNames[id] : id
}

export function instanceName(id: string, status?: Status) {
  return status?.instances.find(i => i.id === id)?.name || harnessName(id)
}

export function hasTerminal(thread: Summary, status?: Status) {
  return status?.instances.some(i => i.id === thread.instance && i.terminal) ?? false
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
  switch (update.t) {
    case 'status': index.status = update.data; break
    case 'reset':
      index.threads.clear()
      break
    case 'snapshot': {
      if (Array.isArray(update.data)) return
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
      if (typeof update.ev.id === 'string') index.threads.set(update.ev.id, update.ev as Summary)
  }
}

export interface Row {
  key: string
  parent?: string
  depth: number
  expanded?: boolean
  count?: number
  kind: 'attention' | 'pinned' | 'machine' | 'archive' | 'thread' | 'request'
  label: string
  index?: MachineIndex
  thread?: Summary
  attention?: Attention
}

function activity(t: Pick<Summary, 'activity'>) {
  return Date.parse(t.activity) || 0
}

export function flatten(machines: MachineIndex[], closed: Set<string>) {
  const pending: Row[] = [], pinned: Row[] = [], tree: Row[] = [], archived: Row[] = []
  let archiveCount = 0
  for (const index of machines) {
    const { host, connection, threads } = index
    const group = 'machine:' + host
    const machine = connection.machine?.name
    const expanded = !closed.has(group)
    tree.push({
      kind: 'machine', key: group, depth: 0, index, expanded,
      label: host ? machine || host : machine ? '本机 · ' + machine : '本机',
    })
    const children = new Map<string, Summary[]>()
    const roots: Summary[] = []
    const sorted = [...threads.values()].sort((a, b) => activity(b) - activity(a))
    for (const thread of sorted) {
      const { id, name, inbox, parent } = thread
      const base = { thread, index, label: name || id, depth: 1 }
      if (connection.state === 'online') {
        inbox?.forEach((attention, i) => pending.push({
          ...base, kind: 'request', attention, parent: 'attention',
          key: JSON.stringify(['request', host, id, attention.request?.id ?? i]),
        }))
      }
      if (thread.pinned && !thread.archived) {
        pinned.push({ ...base, kind: 'thread', parent: 'pinned', key: JSON.stringify(['pin', host, id]) })
      }
      if (parent && threads.has(parent) && (!thread.archived || threads.get(parent)?.archived)) {
        if (!children.has(parent)) children.set(parent, [])
        children.get(parent)!.push(thread)
      } else roots.push(thread)
    }

    function waiting(t: Summary): number {
      return (children.get(t.id) ?? []).reduce((sum, child) =>
        sum + Number(!!child.inbox?.length) + waiting(child), 0)
    }
    function append(out: Row[], thread: Summary, depth: number, parent: string) {
      const key = JSON.stringify(['thread', host, thread.id])
      const kids = children.get(thread.id)
      const expanded = kids && !closed.has(key)
      out.push({
        kind: 'thread', key, depth, parent, thread, index, label: thread.name || thread.id, expanded,
        count: expanded === false && connection.state === 'online' ? waiting(thread) : undefined,
      })
      if (expanded) for (const child of kids!) append(out, child, depth + 1, key)
    }
    for (const thread of roots) {
      if (thread.archived) {
        archiveCount++
        if (!closed.has('archive')) append(archived, thread, 1, 'archive')
      } else if (expanded) append(tree, thread, 1, group)
    }
  }
  const rows: Row[] = []
  function section(kind: 'attention' | 'pinned' | 'archive', label: string, items: Row[], count?: number) {
    if (!(count ?? items.length)) return
    const expanded = !closed.has(kind)
    rows.push({ key: kind, kind, depth: 0, label, count, expanded })
    if (expanded) rows.push(...items)
  }
  section('attention', '等你处理', pending, pending.length)
  pinned.sort((a, b) => a.thread!.order - b.thread!.order)
  section('pinned', '置顶', pinned)
  rows.push(...tree)
  section('archive', '归档', archived, archiveCount)
  return rows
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

// Our adapters' fixed startup prompts; any other title is the harness's own words.
export function requestLabels({ title, kind }: NonNullable<Attention['request']>) {
  switch (title) {
    case 'Trust this folder?':
      return { text: '信任此文件夹？', allow: '信任', done: '已信任' }
    case 'Allow Claude Code to run without asking for permission?':
      return { text: '允许不经询问直接运行？', allow: '允许', done: '已允许' }
    default:
      return kind === 'trust' ? { text: title, allow: '信任', done: '已信任' }
        : { text: title, allow: '允许', done: '已允许' }
  }
}

export function attentionText(item: Attention) {
  const q = item.request
  if (q?.kind === 'question') return q.questions?.length ? '问了 ' + q.questions.length + ' 个问题' : '等你回答'
  if (q) return q.kind === 'trust' ? requestLabels(q).text : '等你批准'
  if (item.title.startsWith('failed:')) return '出错'
  if (item.title.startsWith('paused:')) return '已暂停'
  if (item.title.includes('terminal')) return '等待终端操作'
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
  else if (t.status.startsWith('waiting for ')) {
    text = '在等 ' + t.status.slice(12).replace(/thr_\w+ \(([^)]+)\)/g, '$1')
  }
  return { icon: unread ? 'unread' : '', text }
}
