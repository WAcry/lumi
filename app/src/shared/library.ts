import type { Summary } from './messages'
import { type MachineIndex, mainThread } from './sidebar'

// The desktop owns placement, lumid owns the thread. Neither a new SSH alias,
// a display name change nor a decision to use another model changes these keys.
export interface Group { id: string, name: string }
export interface ProjectRef { id: string, host: string, machine: string, cwd: string, name: string }
export function projectRef({ id, name, cwd, index }: { id: string, name: string, cwd: string, index: Origin }): ProjectRef {
  return { id, name, cwd, host: index.host, machine: machineKey(index) }
}
export interface Library {
  groups: Group[]
  placements: Map<string, string>
  fold: Map<string, boolean>
  read: Map<string, string>
  pins: string[]
  projectNames: Map<string, string>
  drafts: Map<string, ProjectRef>
  threadDrafts: Set<string>
  projectPins: string[]
  project?: ProjectRef
  view: 'projects' | 'recent'
}
export const emptyLibrary = (): Library => ({
  groups: [], placements: new Map(), fold: new Map(), read: new Map(), pins: [],
  projectNames: new Map(), projectPins: [], drafts: new Map(), threadDrafts: new Set(), view: 'projects',
})

export type Origin = Pick<MachineIndex, 'host' | 'connection' | 'status'>
export const machineKey = (index: Origin) => index.connection.machine?.id || '@' + index.host
export const identity = (index: Origin, id: string) => machineKey(index) + '/' + id
export function projectKey(index: Origin, cwd: string) {
  return 'project:' + JSON.stringify([machineKey(index), cwd])
}

// A machine can be reached both locally and through multiple SSH aliases.
// Prefer a live route with a populated index. Never merge by directory name.
export function distinctMachines(machines: MachineIndex[]) {
  if (machines.length < 2) return machines
  const chosen = new Map<string, MachineIndex>()
  const rank = (m: MachineIndex) => Number(m.connection.state === 'online') * 2 + Number(m.threads.size > 0)
  for (const m of machines) {
    const key = machineKey(m), old = chosen.get(key)
    if (!old || rank(m) > rank(old)) chosen.set(key, m)
  }
  return [...chosen.values()]
}

// A reply that hasn't been on screen yet.
export const isUnread = (library: Library, key: string, { replyAt }: Summary) => !!replyAt && library.read.get(key) !== replyAt

export function working(t: Summary) {
  return t.state === 'running' || t.state === 'starting' || t.state === 'queued' ||
    t.status.startsWith('waiting for ') || t.status.startsWith('owes a reply to ')
}

// Placement follows the fork graph, including archived ancestors. Stop at an
// explicit choice. A split creates a fresh lineage for future branches.
export function placements(index: MachineIndex, library: Library) {
  const cache = new Map<string, string>()
  return (thread: Summary) => {
    const key = identity(index, thread.id)
    if (!thread.forkedFrom) return library.placements.get(key) ?? key
    let t: Summary | undefined = thread
    const path = new Set<string>()
    let value = key
    while (t && !path.has(t.id)) {
      const current = identity(index, t.id)
      const assigned = library.placements.get(current) ?? cache.get(t.id)
      value = assigned ?? current
      if (assigned || !t.forkedFrom) break
      path.add(t.id)
      t = index.threads.get(t.forkedFrom)
    }
    for (const id of path) cache.set(id, value)
    return value
  }
}

// Moving an item means exactly that item. Keep its existing forks where
// they are. Future forks (and replacement edits) inherit the new location.
export function arrange(library: Library, machines: MachineIndex[], selected: ReadonlySet<string>, target?: Group) {
  const next = new Map(library.placements)
  const fold = new Map(library.fold)
  if (target) fold.set(target.id, false)
  const groups = target && !library.groups.some(g => g.id === target.id) ? [target, ...library.groups] : library.groups
  for (const index of distinctMachines(machines)) {
    const resolve = placements(index, library)
    for (const t of index.threads.values()) {
      const key = identity(index, t.id)
      // A hidden side chat can itself be the source of independent forks.
      // Preserve its place when moving only its parent.
      if (selected.has(key) && mainThread(t)) {
        next.set(key, target?.id ?? 'split:' + crypto.randomUUID())
      } else if (t.forkedFrom && selected.has(identity(index, t.forkedFrom)) && !next.has(key)) {
        next.set(key, resolve(t))
      }
    }
  }
  return { ...library, groups, placements: next, fold }
}

export function dissolve(library: Library, group: string, machines: MachineIndex[]) {
  const next = new Map(library.placements)
  const released = new Set<string>()
  for (const [id, dest] of next) if (dest === group) {
    next.delete(id)
    released.add(id)
  }
  // Restore automatic fork families without attaching any released member
  // to a different manual group its source has since moved into.
  for (const index of distinctMachines(machines)) {
    const resolve = placements(index, { ...library, placements: next })
    for (const t of index.threads.values()) {
      const key = identity(index, t.id)
      if (released.delete(key) && resolve(t).startsWith('group:')) next.set(key, key)
    }
  }
  for (const key of released) next.set(key, key)
  const fold = new Map(library.fold)
  fold.delete(group)
  return { ...library, placements: next, groups: library.groups.filter(g => g.id !== group), fold }
}

export function before<T>(list: readonly T[], item: T, target?: T): T[] {
  const moved = list.filter(p => p !== item)
  const at = target === undefined ? -1 : moved.indexOf(target)
  moved.splice(at < 0 ? moved.length : at, 0, item)
  return moved
}
