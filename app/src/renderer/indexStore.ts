import type { Status, Update } from '../shared/messages'
import { applyUpdate, type MachineIndex } from '../shared/sidebar'
import type { Bridge } from './bridge'

export type Action = { host: string } & (
  | { op: 'request.resolve', request: string, allow: boolean }
  | { op: 'thread.archive', thread: string, archived: boolean }
  | { op: 'thread.pin', thread: string, pinned: boolean, order: number }
  | { op: 'thread.rename', thread: string, name: string }
  | { op: 'thread.stop', thread: string }
)

export function indexStore(bridge: Bridge, hosts: string[], onError: (message: string) => void) {
  let snapshot: MachineIndex[] = hosts.map(host => ({
    host, connection: { t: 'connection', state: 'connecting' }, threads: new Map(),
  }))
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
      dirty.set(host, { ...index, threads: new Map(index.threads) })
    }
    return dirty.get(host)!
  }
  for (const host of hosts) bridge.subscribe(host, 'index', update => {
    const index = writable(host)
    applyUpdate(index, update)
    if (update.t === 'connection' && update.state === 'online') {
      bridge.command<Status>(host, 'status').then(status => {
        const current = writable(host)
        if (current.connection === update) current.status = status
      }, () => onError('无法读取实例列表'))
    }
  })
  return {
    bridge,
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
            if (other.pinned) order = Math.max(order, (other.order ?? 0) + 1)
          }
        }
      }
      this.send({ host, thread, op: 'thread.pin', pinned, order })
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
