import { useEffect, useState } from 'react'
import type { Summary } from '../../shared/messages'
import { identity } from '../../shared/library'
import type { MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'

export interface Preview {
  user?: string
  assistant?: string
  activity?: string
  loading?: boolean
  error?: string
}

// The sidebar, map and search show the same conversations. Keep the last
// digest of each, so going back to one draws at once and then refreshes.
type Cached = { stamp: string, data: Preview }
const cache = new Map<string, Cached>()
function remember(key: string, value: Cached) {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > 400) cache.delete(cache.keys().next().value!)
}

// A map can reveal dozens of cards in one scroll. Read a few at a time and
// drop the ones that left the screen before their turn came.
const waiting = new Set<() => Promise<void>>()
let reading = 0
function pump() {
  while (reading < 6 && waiting.size) {
    const job = waiting.values().next().value!
    waiting.delete(job)
    reading++
    void job().finally(() => { reading--; pump() })
  }
}

// A glance never subscribes to the transcript or keeps its session open.
// Read once per burst of changes to the thread's summary.
export function usePreview(store: IndexStore, index?: MachineIndex, thread?: Summary): Preview {
  const host = index?.host
  const machine = index?.connection.machine?.id
  const online = index?.connection.state === 'online'
  const id = thread?.id
  const key = index && id ? identity(index, id) : ''
  const stamp = [thread?.activity, thread?.turn, thread?.state].join()
  const [read, setRead] = useState<{ key: string, failed: boolean }>()

  useEffect(() => {
    if (host === undefined || !machine || !id || !online || cache.get(key)?.stamp === stamp) return
    let active = true
    const job = async () => {
      let failed = false
      try {
        remember(key, { stamp, data: await store.bridge.command<Preview>(host, 'thread.preview', { thread: id }, { machine }) })
      } catch { failed = true }
      if (active) setRead({ key, failed })
    }
    const timer = window.setTimeout(() => { waiting.add(job); pump() }, cache.has(key) ? 360 : 0)
    return () => { active = false; clearTimeout(timer); waiting.delete(job) }
  }, [store, host, machine, id, online, key, stamp])

  if (!thread) return {}
  const data = cache.get(key)?.data
  if (data) return data
  if (!online) return { error: '机器离线' }
  // Opening the card again makes another attempt.
  return read?.failed && read.key === key ? { error: '暂时无法读取' } : { loading: true }
}
