import type { Update } from '../shared/messages'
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
  const receive = (host: string, update: Update) => {
    if (!dirty.size) requestAnimationFrame(() => {
      snapshot = snapshot.map(index => dirty.get(index.host) ?? index)
      dirty.clear()
      listeners.forEach(notify => notify())
    })
    if (!dirty.has(host)) {
      const index = snapshot.find(x => x.host === host)!
      dirty.set(host, { ...index, threads: new Map(index.threads) })
    }
    applyUpdate(dirty.get(host)!, update)
  }
  for (const host of hosts) bridge.subscribe(host, 'index', update => receive(host, update))
  return {
    bridge,
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => listeners.delete(notify)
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
