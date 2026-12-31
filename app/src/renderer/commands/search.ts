import { attentionItems, snoozed } from '../../shared/reminders'
import type { Summary } from '../../shared/messages'
import { instanceName, mainThread, type MachineIndex } from '../../shared/sidebar'
import { key, type Address } from '../strip/layout'
import { score } from '../fuzzy'

type Origin = Pick<MachineIndex, 'host' | 'connection' | 'status'>
export interface Entry {
  index: Origin
  thread: Summary
  machine: string
  name: string
  fields: string[]
  rank: number
  title?: string
  request?: string
}

export function machineName({ host, connection }: Origin) {
  return host ? connection.machine?.name || host : '本机'
}

function entryFor(index: Origin, thread: Summary, machine: string, rank: number): Entry {
  const name = thread.name || thread.id
  const fields = [name.toLowerCase(), thread.id.toLowerCase(), thread.cwd?.toLowerCase() ?? '',
    machine.toLowerCase(), index.host.toLowerCase(), index.connection.machine?.name?.toLowerCase() ?? '']
  return { index, thread, name, machine, fields, rank }
}

export interface ArchivedEntry extends Entry {
  role: string
  source: string
  instance: string
  when: string
}

// Lumi sends UTC timestamps. Compare the digits, ignoring the trailing Z
// so a whole second sorts before its fractions.
function newest(a: string, b: string) {
  if (a === b) return 0
  const later = a.length === b.length ? a > b : a.slice(0, -1) > b.slice(0, -1)
  return later ? -1 : 1
}

// Keep an open archive independent of activity in unrelated threads.
// Cache only the origin and archived records, not old copies of every index.
export function archiveCatalog() {
  let sources: Pick<MachineIndex, 'connection' | 'status' | 'archiveRevision'>[] = []
  let items: ArchivedEntry[] = []
  const previous = new WeakMap<Summary, ArchivedEntry>()
  return (machines: MachineIndex[]) => {
    if (machines.length === sources.length && machines.every((m, i) =>
      m.connection === sources[i].connection && m.status === sources[i].status &&
      m.archiveRevision === sources[i].archiveRevision)) return items
    sources = machines.map(({ connection, status, archiveRevision }) => ({ connection, status, archiveRevision }))
    items = []
    for (const { host, connection, status, threads } of machines) {
      const index = { host, connection, status }
      const machine = machineName(index)
      for (const thread of threads.values()) {
        if (!thread.archived) continue
        const owner = thread.sideOf || thread.parent || thread.forkedFrom
        const source = owner ? threads.get(owner)?.name || owner : ''
        const saved = previous.get(thread)
        if (saved && saved.source === source && saved.index.host === host &&
          saved.index.connection === connection && saved.index.status === status) {
          items.push(saved)
          continue
        }
        const role = thread.nativeAgent ? '原生子代理' : thread.sideOf ? '侧聊' : thread.parent ? '子线程'
          : thread.forkMode === 'edit' ? '修订版本' : thread.forkedFrom ? '分支' : ''
        const instance = instanceName(thread.instance, status)
        const entry = { ...entryFor(index, thread, machine, 0), role, source, instance,
          when: thread.archivedAt || thread.activity }
        entry.fields.push(role, source.toLowerCase(), instance.toLowerCase())
        previous.set(thread, entry)
        items.push(entry)
      }
    }
    return items.sort((a, b) => newest(a.when, b.when) || newest(a.thread.activity, b.thread.activity))
  }
}

export function catalog(machines: MachineIndex[], recent: Address[], now = Date.now()) {
  const ranks = new Map(recent.map((a, i) => [key(a), 50 - i]))
  const threads: Entry[] = [], inbox: Entry[] = []
  for (const index of machines) {
    const { host, connection } = index
    const machine = machineName(index)
    for (const thread of index.threads.values()) {
      const rank = ranks.get(key({ host, thread: thread.id })) ?? 0
      const entry = entryFor(index, thread, machine, rank)
      threads.push(entry)
      if (connection.state === 'online') for (const item of attentionItems(thread, now)) {
        const title = item.request?.title ?? item.title
        inbox.push({ ...entry, title, request: item.request?.id, fields: [...entry.fields, title.toLowerCase()] })
      }
    }
  }
  const latest = threads.filter(e => !e.thread.archived && !snoozed(e.thread, now) && (e.rank || mainThread(e.thread) || e.thread.pinned))
    .sort((a, b) => b.rank - a.rank || b.thread.activity.localeCompare(a.thread.activity)).slice(0, 8)
  return { threads, latest, inbox }
}

// Prefer the visible title. Only an exact field can beat a title prefix.
function relevance(fields: string[], query: string) {
  let best = score(fields[0], query)
  if (best) best += 15
  if (best >= 135) return best < 150 && fields.includes(query, 1) ? 150 : best
  for (let i = 1; i < fields.length; i++) best = Math.max(best, score(fields[i], query))
  return best
}

export function match<T extends Entry>(items: T[], query: string) {
  if (!query) return items
  const terms = query.split(/\s+/)
  const hits: { item: T, score: number }[] = []
  for (const item of items) {
    // Terms can match different fields in any order, e.g. parent and child.
    let total = 0
    for (const term of terms) {
      const value = relevance(item.fields, term)
      if (!value) { total = 0; break }
      total += value
    }
    if (!total) continue
    if (terms.length > 1 && item.fields[0].includes(query)) total += 30
    hits.push({ item, score: total + item.rank / 5 })
  }
  return hits.sort((a, b) => b.score - a.score).map(hit => hit.item)
}
