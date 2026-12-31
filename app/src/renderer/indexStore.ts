import type { AppInfo, ForkMode, PreferenceChange, Preferences, Status } from '../shared/messages'
import { applyUpdate, type MachineIndex, type ThreadRef } from '../shared/sidebar'
import type { Bridge } from './bridge'
import type { LibraryStore } from './library/store'
import { draftStore } from './composer/drafts'
import type { DraftJournal } from './composer/journal'

export type Action = { host: string, machine?: string } & (
  | { op: 'request.resolve', request: string, allow: boolean }
  | { op: 'thread.snooze', thread: string, until: string, expected: number }
  | { op: 'thread.pin', thread: string, pinned: boolean, order: number, expected: number }
  | { op: 'thread.rename', thread: string, name: string }
  | { op: 'thread.stop', thread: string }
  | { op: 'thread.retry', thread: string, message: string, expected: number }
  | { op: 'thread.promote', thread: string, expected: number }
)

type ArchiveNotice = ThreadRef & { restoreReminder?: string }

export function indexStore(bridge: Bridge, preferences: Preferences, info: AppInfo, onError: (message: string) => void,
  library: LibraryStore, journal?: DraftJournal) {
  const drafts = draftStore(bridge, onError, journal, library.draft)
  let snapshot: MachineIndex[] = []
  const subscriptions = new Map<string, () => void>()
  const listeners = new Set<() => void>()
  const dirty = new Map<string, MachineIndex>()
  let lastArchive: ArchiveNotice | undefined
  let archiveOrder = 0, lastShown = 0
  let noticeTimer: number | undefined
  function clearArchive() {
    if (!lastArchive) return
    clearTimeout(noticeTimer)
    lastArchive = undefined
    listeners.forEach(notify => notify())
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
      this.send({ ...target, op: 'thread.pin', pinned, order })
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
    getLastArchive: () => lastArchive,
    archive({ host, machine, thread, expected, restoreReminder }: ArchiveNotice, archived: boolean, restored?: () => void) {
      const order = ++archiveOrder
      // Only the short-lived Undo action carries the previous deadline.
      // Restoring from the archive later always returns an ordinary thread.
      const previous = archived ? snapshot.find(m => m.host === host)?.threads.get(thread)?.snoozedUntil : undefined
      bridge.command(host, 'thread.archive', { thread, archived, expected, restoreReminder }, machine ? { machine } : undefined).then(() => {
        if (!archived) {
          if (lastArchive?.thread === thread && lastArchive.machine === machine) clearArchive()
          restored?.()
          return
        }
        // The transition bumps the version once. Offer undo only on a
        // successful receipt and only as long as that exact state is visible.
        if (order < lastShown) return
        lastShown = order
        clearTimeout(noticeTimer)
        lastArchive = { host, machine, thread, expected: expected + 1, restoreReminder: previous }
        noticeTimer = window.setTimeout(clearArchive, 6000)
        listeners.forEach(notify => notify())
      }, report)
    },
    send({ host, machine, op, ...args }: Action) {
      const body = op === 'request.resolve' && 'allow' in args
        ? { request: args.request, resolution: { allow: args.allow } } : args
      bridge.command(host, op, body, machine ? { machine } : undefined).catch(report)
    },
  }
}

export type IndexStore = ReturnType<typeof indexStore>
