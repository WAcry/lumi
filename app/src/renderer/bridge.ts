import type { MainMessage, PreferenceChange, Preferences, TerminalFrame, ToMain, Update } from '../shared/messages'

type Listener = (update: Update) => void

// The renderer's only channel to lumid: commands with replies, and topic
// subscriptions shared by reference count. Connection updates go to every
// listener of that host.
export function bridge(port: MessagePort) {
  let next = 1
  const replies = new Map<number, { resolve(v: unknown): void, reject(e: Error): void }>()
  const terminals = new Map<string, (frame: TerminalFrame) => void>()
  const topics = new Map<string, Set<Listener>>()
  const key = (host: string, topic: string) => host + '\n' + topic
  const post = (message: ToMain) => port.postMessage(message)

  port.onmessage = ({ data }: MessageEvent<MainMessage>) => {
    if (data.t === 'terminal') {
      terminals.get(key(data.host, String(data.frame.channel)))?.(data.frame)
    } else if (data.t === 'res') {
      const reply = replies.get(data.id)
      replies.delete(data.id)
      if (data.ok) reply?.resolve(data.result)
      else reply?.reject(new Error(data.error ?? '命令失败'))
    } else if (data.t === 'update') {
      const { host, update } = data
      if ('topic' in update) {
        topics.get(key(host, update.topic))?.forEach(listener => listener(update))
      } else {
        for (const [k, listeners] of topics) {
          if (k.startsWith(host + '\n')) listeners.forEach(listener => listener(update))
        }
      }
    }
  }

  function request<T>(message: Extract<ToMain, { id: number }>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      replies.set(message.id, { resolve: resolve as (v: unknown) => void, reject })
      // Electron 45 MessagePortMain receives an empty event.data for transferred
      // ArrayBuffers. Keep the bytes in the structured clone on this boundary.
      post(message)
    })
  }

  return {
    preferences(change: PreferenceChange) {
      return request<Preferences>({ t: 'preferences', id: next++, change })
    },
    install(host: string) { return request<void>({ t: 'install', id: next++, host }) },
    openHome() { return request<void>({ t: 'open-home', id: next++ }) },
    command<T = unknown>(host: string, op: string, args: object = {}) {
      return request<T>({ t: 'cmd', id: next++, host, op, args })
    },
    listen(host: string, channel: number, listener: (frame: TerminalFrame) => void) {
      const k = key(host, String(channel))
      terminals.set(k, listener)
      return () => { if (terminals.get(k) === listener) terminals.delete(k) }
    },
    input(host: string, channel: number, bytes: Uint8Array) {
      post({ t: 'terminal', host, channel, bytes })
    },
    async upload(host: string, file: File) {
      if (file.size > 20 << 20) throw new Error('图片不能超过 20 MiB')
      return request<{ id: string, path: string }>({
        t: 'upload', id: next++, host, name: file.name, data: await file.arrayBuffer(),
      })
    },
    open(url: string) { post({ t: 'open', url }) },
    subscribe(host: string, topic: string, listener: Listener, tail?: number) {
      const k = key(host, topic)
      let listeners = topics.get(k)
      if (!listeners) {
        topics.set(k, listeners = new Set())
        post({ t: 'sub', host, topic, tail })
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size || topics.get(k) !== listeners) return
        topics.delete(k)
        post({ t: 'unsub', host, topic })
      }
    },
  }
}

export type Bridge = ReturnType<typeof bridge>
