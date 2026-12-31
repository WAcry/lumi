import type { Summary } from '../../shared/messages'
import { mainThread, type MachineIndex } from '../../shared/sidebar'
import { key, type Address } from '../strip/layout'
import { score } from '../fuzzy'

export interface Entry {
  index: MachineIndex
  thread: Summary
  machine: string
  name: string
  fields: string[]
  rank: number
  title?: string
  request?: string
}

export function machineName({ host, connection }: MachineIndex) {
  return host ? connection.machine?.name || host : '本机'
}

export function catalog(machines: MachineIndex[], recent: Address[]) {
  const ranks = new Map(recent.map((a, i) => [key(a), 50 - i]))
  const threads: Entry[] = [], inbox: Entry[] = []
  for (const index of machines) {
    const { host, connection } = index
    const machine = machineName(index)
    for (const thread of index.threads.values()) {
      const name = thread.name || thread.id
      const fields = [name, thread.id, thread.cwd ?? '', machine, host, connection.machine?.name ?? '']
        .map(s => s.toLowerCase())
      const rank = ranks.get(key({ host, thread: thread.id })) ?? 0
      const entry = { index, thread, name, machine, fields, rank }
      threads.push(entry)
      if (connection.state === 'online') for (const item of thread.inbox ?? []) {
        const title = item.request?.title ?? item.title
        inbox.push({ ...entry, title, request: item.request?.id, fields: [...fields, title.toLowerCase()] })
      }
    }
  }
  const latest = threads.filter(e => e.rank || !e.thread.archived && (mainThread(e.thread) || e.thread.pinned))
    .sort((a, b) => b.rank - a.rank || b.thread.activity.localeCompare(a.thread.activity)).slice(0, 8)
  return { threads, latest, inbox }
}

export function match(items: Entry[], query: string) {
  if (!query) return items
  const hits: { item: Entry, score: number }[] = []
  for (const item of items) {
    let best = 0
    for (const field of item.fields) best = Math.max(best, score(field, query))
    if (best) hits.push({ item, score: best + item.rank / 5 })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, 50).map(hit => hit.item)
}
