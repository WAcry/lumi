import type { MainMessage, ToMain, Update } from '../shared/messages'

type Listener = (update: Update) => void

// The renderer's only channel to lumid: commands with replies, and topic
// subscriptions shared by reference count. Connection updates go to every
// listener of that host.
export function bridge(port: MessagePort) {
  let next = 1
  const replies = new Map<number, { resolve(v: unknown): void, reject(e: Error): void }>()
  const topics = new Map<string, Set<Listener>>()
  const key = (host: string, topic: string) => host + '\n' + topic
  const post = (message: ToMain) => port.postMessage(message)

  port.onmessage = ({ data }: MessageEvent<MainMessage>) => {
    if (data.t === 'res') {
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

  return {
    command<T = unknown>(host: string, op: string, args: object = {}): Promise<T> {
      const id = next++
      return new Promise<T>((resolve, reject) => {
        replies.set(id, { resolve: resolve as (v: unknown) => void, reject })
        post({ t: 'cmd', id, host, op, args })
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
