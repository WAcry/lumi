import type { AppInfo, ForkMode, PreferenceChange, Preferences, Status } from '../shared/messages'
import { applyUpdate, type MachineIndex } from '../shared/sidebar'
import type { Bridge } from './bridge'
import { draftStore } from './composer/drafts'
import type { DraftJournal } from './composer/journal'

export type Action = { host: string } & (
  | { op: 'request.resolve', request: string, allow: boolean }
  | { op: 'thread.archive', thread: string, archived: boolean }
  | { op: 'thread.pin', thread: string, pinned: boolean, order: number }
  | { op: 'thread.rename', thread: string, name: string }
  | { op: 'thread.stop' | 'thread.promote', thread: string }
)

export function indexStore(bridge: Bridge, preferences: Preferences, info: AppInfo, onError: (message: string) => void, journal?: DraftJournal) {
  const drafts = draftStore(bridge, onError, journal)
  let snapshot: MachineIndex[] = []
  const subscriptions = new Map<string, () => void>()
  const listeners = new Set<() => void>()
  const dirty = new Map<string, MachineIndex>()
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
    bridge, info, drafts,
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
    pin(host: string, thread: string, pinned = true) {
      let order = 0
      if (pinned) {
        for (const index of snapshot) {
          for (const other of index.threads.values()) {
            if (other.pinned) order = Math.max(order, other.order + 1)
          }
        }
      }
      this.send({ host, thread, op: 'thread.pin', pinned, order })
    },
    async fork(host: string, thread: string, seq?: number, mode: ForkMode = 'branch') {
      try {
        const branch = await bridge.command<string>(host, 'thread.fork', { thread, seq, mode })
        const revise = mode === 'edit' || mode === 'rollback'
        window.dispatchEvent(new CustomEvent('lumi-open', {
          detail: { host, thread: branch, newPane: !revise, replace: revise ? thread : undefined },
        }))
      } catch (error) { onError((error as Error).message) }
    },
    // Fire-and-forget sidebar actions; failures surface as a toast.
    send({ host, op, ...args }: Action) {
      const body = op === 'request.resolve' && 'allow' in args
        ? { request: args.request, resolution: { allow: args.allow } } : args
      bridge.command(host, op, body).catch((error: Error) => onError(error.message))
    },
  }
}

export type IndexStore = ReturnType<typeof indexStore>
