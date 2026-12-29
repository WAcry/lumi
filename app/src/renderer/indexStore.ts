import type { Action, MainMessage } from '../shared/messages'
import { applyUpdate, type MachineIndex } from '../shared/sidebar'

export function indexStore(port: MessagePort, hosts: string[], onError: (message: string) => void) {
  let snapshot: MachineIndex[] = hosts.map(host => ({
    host, connection: { t: 'connection', state: 'connecting' }, threads: new Map(),
  }))
  const listeners = new Set<() => void>()
  const dirty = new Map<string, MachineIndex>()
  port.onmessage = ({ data }: MessageEvent<MainMessage>) => {
    if (data.t === 'error') onError(data.message)
    if (data.t !== 'update') return
    const { host, update } = data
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
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    send(action: Action) { port.postMessage(action) },
  }
}

export type IndexStore = ReturnType<typeof indexStore>
