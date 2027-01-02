import type { AppInfo, ForkMode, PreferenceChange, Preferences, Status, Summary } from '../shared/messages'
import { applyUpdate, type MachineIndex, type ThreadRef } from '../shared/sidebar'
import type { Bridge } from './bridge'
import type { Library } from '../shared/library'
import type { LibraryStore } from './library/store'
import { draftStore } from './composer/drafts'
import type { DraftJournal } from './composer/journal'

export type Action = { host: string, machine?: string } & (
  | { op: 'request.resolve', request: string, allow: boolean }
  | { op: 'thread.snooze', thread: string, until: string, expected: number }
  | { op: 'thread.rename', thread: string, name: string }
  | { op: 'thread.stop', thread: string }
  | { op: 'thread.retry', thread: string, message: string, expected: number }
  | { op: 'thread.promote', thread: string, expected: number }
)

interface Undo { label: string, valid(): boolean, undo(): void | Promise<void>, moves?: Move[] }

// A conversation that the user has put somewhere else, with the state and the
// version it had before and the version it has now.
export interface Move { target: ThreadRef, before: Triage, version: number }
interface Triage { archived: boolean, pinned: boolean, order: number, snoozedUntil: string }
export function triage(t?: Summary): Triage {
  return { archived: !!t?.archived, pinned: !!t?.pinned, order: t?.order ?? 0, snoozedUntil: t?.snoozedUntil ?? '' }
}

export function indexStore(bridge: Bridge, preferences: Preferences, info: AppInfo, onError: (message: string) => void,
  library: LibraryStore, journal?: DraftJournal) {
  const drafts = draftStore(bridge, onError, journal, library.draft)
  let snapshot: MachineIndex[] = []
  const subscriptions = new Map<string, () => void>()
  const listeners = new Set<() => void>()
  const dirty = new Map<string, MachineIndex>()
  // What the user did to the list, and how to take it back. The notice about
  // the last one goes away by itself, but the key keeps working.
  const undos: Undo[] = []
  let notice: Undo | undefined
  // Taking back waits for changes that are on their way, and for the last undo.
  const moving = new Set<Promise<void>>()
  let undoing = Promise.resolve()
  let noticeTimer: number | undefined
  function announce(next?: Undo) {
    clearTimeout(noticeTimer)
    notice = next
    if (next) noticeTimer = window.setTimeout(announce, 6000)
    listeners.forEach(notify => notify())
  }
  // A small change that is plain to see only needs the key.
  function offer(undo: Undo, quiet = false) {
    undos.push(undo)
    if (undos.length > 30) undos.shift()
    announce(quiet ? undefined : undo)
  }
  function lookup({ host, machine, thread }: ThreadRef) {
    const index = snapshot.find(m => m.host === host)
    return index?.connection.machine?.id === machine ? index?.threads.get(thread) : undefined
  }
  // Where a conversation belongs has a version. It can be put back until
  // someone else moves it. The index may not show this change yet.
  function moved(label: string, moves: Move[]) {
    offer({ label, moves, undo: () => restore(moves),
      valid: () => moves.some(({ target, version }) => (lookup(target)?.triageVersion ?? Infinity) <= version) })
  }
  function move(target: ThreadRef, op: string, args: object, label: string) {
    const change = commit(target, op, args, label)
    moving.add(change)
    void change.finally(() => moving.delete(change))
  }
  async function commit(target: ThreadRef, op: string, args: object, label: string) {
    const before = lookup(target)
    const version = await put(target, op, args)
    // Choosing what was already chosen leaves nothing to take back.
    if (version !== undefined && version !== target.expected) {
      moved(label + ' ' + (before?.name || target.thread), [{ target, before: triage(before), version }])
    }
  }
  function put({ host, machine, thread, expected }: ThreadRef, op: string, args: object) {
    return bridge.command<number>(host, op, { thread, expected, ...args }, machine ? { machine } : undefined).catch(report)
  }
  async function restore(moves: Move[]) {
    let missed = 0
    for (const list of batches(moves, move => move.target)) {
      const { host, machine } = list[0].target
      const items = list.map(({ target, before, version }) => ({ thread: target.thread, expected: version, ...before }))
      const versions = await bridge.command<Record<string, number>>(host, 'thread.restoreTriage', { items },
        machine ? { machine } : undefined).catch(() => ({}) as Record<string, number>)
      for (const { target } of list) {
        const now = versions[target.thread]
        if (now === undefined) missed++
        // The change before this one can be taken back next. It led to the
        // state that is here again, under a new version.
        else for (const undo of undos) for (const earlier of undo.moves ?? []) {
          const { target: t } = earlier
          if (t.thread === target.thread && t.machine === target.machine && earlier.version === target.expected) earlier.version = now
        }
      }
    }
    if (missed) onError(moves.length > 1 ? missed + ' 个会话未能撤销，状态已更新或机器离线' : '未能撤销，会话状态已更新或机器离线')
  }
  function report(error: Error) {
    onError(error.message === 'thread triage changed' ? '会话状态已更新，请重新选择' : error.message)
  }
  function writable(host: string) {
    if (!dirty.size) requestAnimationFrame(() => {
      snapshot = snapshot.map(index => dirty.get(index.host) ?? index)
      dirty.clear()
      listeners.forEach(notify => notify())
    })
    if (!dirty.has(host)) {
      const index = snapshot.find(x => x.host === host)!
      dirty.set(host, { ...index, threads: new Map(index.threads), ordered: index.ordered?.slice() })
    }
    return dirty.get(host)!
  }
  function sync() {
    document.documentElement.dataset.density = preferences.density
    const hosts = ['', ...preferences.machines]
    if (hosts.length === snapshot.length && snapshot.every((m, i) => m.host === hosts[i])) {
      listeners.forEach(notify => notify())
      return
    }
    for (const [host, unsubscribe] of subscriptions) {
      if (hosts.includes(host)) continue
      unsubscribe()
      subscriptions.delete(host)
      drafts.offline(host)
      dirty.delete(host)
    }
    snapshot = hosts.map(host => {
      const existing = snapshot.find(index => index.host === host)
      if (existing) return existing
      subscriptions.set(host, bridge.subscribe(host, 'index', update => {
        const index = writable(host)
        applyUpdate(index, update)
        if (update.t === 'connection' && update.state !== 'online') drafts.offline(host)
        if (update.t === 'connection' && update.state === 'online') {
          drafts.online(host, update.machine?.id)
          const previous = index.status
          bridge.command<Status>(host, 'status').then(status => {
            if (!subscriptions.has(host)) return
            const current = writable(host)
            if (current.connection === update && current.status === previous) current.status = status
          }, () => { if (subscriptions.has(host)) onError('无法读取实例列表') })
        }
      }))
      return { host, connection: { t: 'connection', state: 'connecting' }, threads: new Map() }
    })
    listeners.forEach(notify => notify())
  }
  sync()
  return {
    bridge, info, drafts, library,
    getPreferences: () => preferences,
    async change(change: PreferenceChange) {
      preferences = await bridge.preferences(change)
      sync()
    },
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    pin(target: ThreadRef, pinned = true) {
      let order = 0
      if (pinned) {
        for (const index of snapshot) {
          for (const other of index.threads.values()) {
            if (other.pinned) order = Math.max(order, other.order + 1)
          }
        }
      }
      move(target, 'thread.pin', { pinned, order }, pinned ? '已置顶' : '已取消置顶')
    },
    snooze(target: ThreadRef, until: string) {
      move(target, 'thread.snooze', { until }, until ? '稍后处理' : '已取消稍后处理')
    },
    moved,
    getUndo: () => notice,
    undo() {
      undoing = undoing.then(async () => {
        await Promise.all(moving)
        let last: Undo | undefined
        do last = undos.pop()
        while (last && !last.valid())
        announce()
        await last?.undo()
      })
    },
    // Groups and their order live on this device and have no versions.
    organize(label: string, change: (current: Library) => Library, quiet = false) {
      const before = library.getSnapshot()
      library.update(change)
      const after = library.getSnapshot()
      const changed = (['groups', 'placements', 'pins'] as const).filter(key => after[key] !== before[key])
      if (!changed.length) return
      const back = Object.fromEntries([...changed, 'fold' as const].map(key => [key, before[key]]))
      if (quiet) delete back.fold
      offer({
        label,
        valid: () => changed.every(key => library.getSnapshot()[key] === after[key]),
        undo: () => library.update(now => ({ ...now, ...back })),
      }, quiet)
    },
    async fork({ host, machine, thread, expected }: ThreadRef, seq?: number, mode: ForkMode = 'branch') {
      try {
        const revise = mode === 'edit'
        const branch = await bridge.command<string>(host, 'thread.fork', {
          thread, seq, mode, expected: revise ? expected : undefined,
        }, machine ? { machine } : undefined)
        window.dispatchEvent(new CustomEvent('lumi-open', {
          detail: { host, thread: branch, newPane: !revise, replace: revise ? thread : undefined },
        }))
      } catch (error) { report(error as Error) }
    },
    archive(target: ThreadRef, archived: boolean, restored?: () => void) {
      // Only undo brings back the deadline. Restoring from the archive later
      // always returns an ordinary conversation.
      if (archived) move(target, 'thread.archive', { archived }, '已搞定')
      else void put(target, 'thread.archive', { archived }).then(version => { if (version !== undefined) restored?.() })
    },
    send({ host, machine, op, ...args }: Action) {
      const body = op === 'request.resolve' && 'allow' in args
        ? { request: args.request, resolution: { allow: args.allow } } : args
      bridge.command(host, op, body, machine ? { machine } : undefined).catch(report)
    },
  }
}

export type IndexStore = ReturnType<typeof indexStore>

// What one machine can answer in a single command.
export function batches<T>(list: T[], ref: (item: T) => ThreadRef) {
  const out: T[][] = []
  for (const group of Map.groupBy(list, item => ref(item).host + '/' + ref(item).machine).values()) {
    for (let i = 0; i < group.length; i += 512) out.push(group.slice(i, i + 512))
  }
  return out
}
