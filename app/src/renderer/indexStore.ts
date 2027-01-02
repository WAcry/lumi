import type { AppInfo, ForkMode, PreferenceChange, Preferences, Status } from '../shared/messages'
import { applyUpdate, type MachineIndex, type ThreadRef } from '../shared/sidebar'
import type { Bridge } from './bridge'
import type { Library } from '../shared/library'
import { reminderTime } from '../shared/reminders'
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

interface Undo { label: string, valid(): boolean, undo(): void }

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
  let noticeTimer: number | undefined
  function announce(next?: Undo) {
    clearTimeout(noticeTimer)
    notice = next
    if (next) noticeTimer = window.setTimeout(announce, 6000)
    listeners.forEach(notify => notify())
  }
  function offer(label: string, valid: () => boolean, undo: () => void) {
    undos.push({ label, valid, undo })
    if (undos.length > 30) undos.shift()
    announce(undos.at(-1))
  }
  function lookup({ host, machine, thread }: ThreadRef) {
    const index = snapshot.find(m => m.host === host)
    return index?.connection.machine?.id === machine ? index?.threads.get(thread) : undefined
  }
  // Where a conversation belongs has a version. It can be put back until
  // someone else moves it. The index may not show this change yet.
  async function move(target: ThreadRef, op: string, args: object, label: string, back: (now: ThreadRef) => void) {
    const { host, machine, thread, expected } = target
    const name = lookup(target)?.name || thread
    try {
      await bridge.command(host, op, { thread, expected, ...args }, machine ? { machine } : undefined)
      const now = { ...target, expected: expected + 1 }
      offer(label + ' ' + name, () => (lookup(now)?.triageVersion ?? Infinity) <= now.expected, () => back(now))
    } catch (error) { report(error as Error) }
  }
  function put({ host, machine, thread, expected }: ThreadRef, op: string, args: object) {
    return bridge.command(host, op, { thread, expected, ...args }, machine ? { machine } : undefined).then(() => true, error => {
      report(error)
      return false
    })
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
      const before = lookup(target)
      void move(target, 'thread.pin', { pinned, order }, pinned ? '已置顶' : '已取消置顶', now =>
        put(now, 'thread.pin', { pinned: !!before?.pinned, order: before?.order ?? 0 }))
    },
    snooze(target: ThreadRef, until: string) {
      const before = lookup(target)?.snoozedUntil
      void move(target, 'thread.snooze', { until }, until ? '稍后处理' : '已取消稍后处理', now =>
        put(now, 'thread.snooze', { until: before && reminderTime(before) > Date.now() ? before : '' }))
    },
    offer,
    getUndo: () => notice,
    undo() {
      let last: Undo | undefined
      do last = undos.pop()
      while (last && !last.valid())
      announce()
      last?.undo()
    },
    // Groups live on this device and have no versions.
    organize(label: string, change: (current: Library) => Library) {
      const before = library.getSnapshot()
      library.update(change)
      const { groups, placements } = library.getSnapshot()
      if (groups === before.groups && placements === before.placements) return
      offer(label, () => {
        const now = library.getSnapshot()
        return now.groups === groups && now.placements === placements
      }, () => library.update(now => ({ ...now, groups: before.groups, placements: before.placements, fold: before.fold })))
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
      if (archived) {
        const restoreReminder = lookup(target)?.snoozedUntil
        void move(target, 'thread.archive', { archived }, '已搞定', now => put(now, 'thread.archive', { archived: false, restoreReminder }))
      } else void put(target, 'thread.archive', { archived }).then(done => { if (done) restored?.() })
    },
    send({ host, machine, op, ...args }: Action) {
      const body = op === 'request.resolve' && 'allow' in args
        ? { request: args.request, resolution: { allow: args.allow } } : args
      bridge.command(host, op, body, machine ? { machine } : undefined).catch(report)
    },
  }
}

export type IndexStore = ReturnType<typeof indexStore>
