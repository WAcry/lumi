import { attentionItems, snoozed } from '../../shared/reminders'
import { projectTitles } from '../../shared/projects'
import { distinctMachines, placements, type Library } from '../../shared/library'
import type { Summary } from '../../shared/messages'
import { instanceName, mainThread, type MachineIndex } from '../../shared/sidebar'
import { anchorKey, key, type Address } from '../strip/layout'
import { score } from '../fuzzy'
import { searchable } from './terms'

type Origin = Pick<MachineIndex, 'host' | 'connection' | 'status'>
export interface Entry {
  index: Origin
  thread: Summary
  machine: string
  name: string
  fields: string[] // what else names it, in lower case
  rank: number
  group?: string
  project?: string
  // A request that waits in this conversation, when it is what matched.
  title?: string
  request?: string
  asked?: string
}

export function machineName({ host, connection }: Origin) {
  return host ? connection.machine?.name || host : '本机'
}

function names(index: MachineIndex, library?: Library) {
  if (!library?.groups.length) return () => undefined
  const resolve = placements(index, library)
  const labels = new Map(library.groups.map(({ id, name }) => [id, name]))
  return (thread: Summary) => labels.get(resolve(thread))
}

const directory = (dir = '') => dir.replaceAll('\\', '/').toLowerCase()

function entryFor(index: Origin, thread: Summary, machine: string, rank: number, group?: string, project?: string): Entry {
  const fields = [directory(thread.cwd)]
  for (const name of [machine, index.host, index.connection.machine?.name, group, project]) if (name) fields.push(name.toLowerCase())
  return { index, thread, name: thread.name || thread.id, machine, fields, rank, group, project }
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
  let library: Library | undefined
  return (indexes: MachineIndex[], next?: Library) => {
    const machines = distinctMachines(indexes)
    if (next?.placements === library?.placements && next?.projectNames === library?.projectNames &&
      next?.groups === library?.groups && machines.length === sources.length && machines.every((m, i) =>
      m.connection === sources[i].connection && m.status === sources[i].status &&
      m.archiveRevision === sources[i].archiveRevision)) return items
    library = next
    sources = machines.map(({ connection, status, archiveRevision }) => ({ connection, status, archiveRevision }))
    items = []
    for (const origin of machines) {
      const { host, connection, status, threads } = origin
      const groupFor = names(origin, library)
      const titles = projectTitles(origin, library)
      const index = { host, connection, status }
      const machine = machineName(index)
      for (const thread of threads.values()) {
        if (!thread.archived) continue
        const owner = thread.sideOf || thread.parent || thread.forkedFrom
        const source = owner ? threads.get(owner)?.name || owner : ''
        const group = groupFor(thread)
        const project = titles.get(thread.cwd ?? '')?.short
        const saved = previous.get(thread)
        if (saved && saved.group === group && saved.project === project && saved.source === source && saved.index.host === host &&
          saved.index.connection === connection && saved.index.status === status) {
          items.push(saved)
          continue
        }
        const role = thread.nativeAgent ? '原生子代理' : thread.sideOf ? '侧聊' : thread.parent ? '子会话'
          : thread.forkMode === 'edit' ? '修订版本' : thread.forkedFrom ? '分支' : ''
        const instance = instanceName(thread.instance, status)
        const entry = { ...entryFor(index, thread, machine, 0, group, project), role, source, instance,
          when: thread.archivedAt || thread.activity }
        entry.fields.push(role, source.toLowerCase(), instance.toLowerCase())
        previous.set(thread, entry)
        items.push(entry)
      }
    }
    return items.sort((a, b) => newest(a.when, b.when) || newest(a.thread.activity, b.thread.activity))
  }
}

export function catalog(machines: MachineIndex[], recent: Address[], now = Date.now(), library?: Library) {
  const ranks = new Map(recent.map((a, i) => [anchorKey(a), 50 - i]))
  const threads: Entry[] = [], inbox: Entry[] = []
  for (const index of distinctMachines(machines)) {
    const groupFor = names(index, library)
    const titles = projectTitles(index, library)
    const { host, connection } = index
    const machine = machineName(index)
    for (const thread of index.threads.values()) {
      const address = { host, machine: connection.machine?.id, thread: thread.id }
      const rank = ranks.get(anchorKey(address)) ?? ranks.get(key(address)) ?? 0
      const project = titles.get(thread.cwd ?? '')?.short
      const entry = entryFor(index, thread, machine, rank, groupFor(thread), project)
      threads.push(entry)
      if (connection.state === 'online') for (const item of attentionItems(thread, now)) {
        const { request } = item
        inbox.push({ ...entry, title: request?.title ?? item.title, request: request?.id, asked: request?.at ?? thread.activity })
      }
    }
  }
  const latest = threads.filter(e => !e.thread.archived && !snoozed(e.thread, now) && (e.rank || mainThread(e.thread) || e.thread.pinned))
    .sort((a, b) => b.rank - a.rank || b.thread.activity.localeCompare(a.thread.activity)).slice(0, 8)
  // Whoever has waited longest comes first, as in the sidebar.
  inbox.sort((a, b) => Date.parse(a.asked!) - Date.parse(b.asked!))
  return { threads, latest, inbox }
}

// Messages score from 0 to 9, two to a level (see Conversations in
// internal/ledger). Names and requests come above all of them. A project or
// directory says less than a message with every term.
export const ranks = { name: 10, place: 5 }

// Ids match from their beginning, paths and machines only as written.
// Scattered letters would find something in all of them.
export function ranker(query: string) {
  const terms = query.split(/\s+/).map(text => ({ text, path: directory(text), id: text.startsWith('thr_') && text.length > 4,
    place: searchable(text) }))
  return ({ thread, title, fields }: Entry) => {
    const name = thread.name || ''
    const named = (q: string) => Math.max(score(name, q), title ? score(title, q) : 0)
    const whole = named(query)
    let worst = 0
    for (const { text, path, id, place } of terms) {
      const value = (terms.length > 1 ? named(text) : whole) || (id && thread.id.toLowerCase().startsWith(text) ? 5 : 0)
      if (value) worst = Math.min(worst || value, value)
      else if (!place || !fields.some(field => field.includes(path))) return whole && ranks.name + 2 * whole
    }
    return worst ? ranks.name + 2 * Math.max(worst, whole) : ranks.place
  }
}

export interface Ranked { entry: Entry, rank: number }

// Within a level, what is still open comes first, then the more telling
// message, then the most recent.
export function compare(a: Ranked, b: Ranked) {
  return (b.rank >> 1) - (a.rank >> 1) || Number(a.entry.thread.archived) - Number(b.entry.thread.archived) ||
    b.rank - a.rank || newest(a.entry.thread.activity, b.entry.thread.activity)
}

export function match<T extends Entry>(items: T[], query: string) {
  if (!query) return items
  const rank = ranker(query.toLowerCase())
  return items.map(entry => ({ entry, rank: rank(entry) })).filter(hit => hit.rank).sort(compare).map(hit => hit.entry)
}
