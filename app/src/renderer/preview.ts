import { useEffect, useRef, useState } from 'react'
import type { Summary } from '../shared/messages'
import type { MachineIndex } from '../shared/sidebar'
import type { IndexStore } from './indexStore'

interface Preview {
  user?: string
  assistant?: string
  activity?: string
  loading?: boolean
  error?: string
}

// A glance never subscribes to the transcript or adds a session to views.
// Read only the selected thread, once per burst of changes to its summary.
export function usePreview(store: IndexStore, index?: MachineIndex, thread?: Summary): Preview {
  const [result, setResult] = useState<{ key: string, data: Preview }>()
  const host = index?.host
  const machine = index?.connection.machine?.id
  const id = thread?.id
  const online = index?.connection.state === 'online'
  const key = JSON.stringify([machine, host, id])
  const refresh = useRef<() => void>(undefined)

  useEffect(() => {
    if (host === undefined || !machine || !id || !online) return
    let active = true, pending = false
    let timer: number | undefined
    const read = async () => {
      pending = false
      try {
        const data = await store.bridge.command<Preview>(host, 'thread.preview', { thread: id }, { machine })
        if (active) setResult({ key, data })
      } catch {
        if (active) setResult({ key, data: { error: '暂时无法读取进展' } })
      } finally {
        timer = active && pending ? window.setTimeout(read, 360) : undefined
      }
    }
    refresh.current = () => {
      if (timer === undefined) timer = window.setTimeout(read, 100)
      else pending = true
    }
    return () => {
      active = false
      clearTimeout(timer)
      refresh.current = undefined
    }
  }, [store, host, machine, id, online, key])
  useEffect(() => {
    refresh.current?.()
  }, [key, online, thread?.activity, thread?.turn, thread?.state, thread?.status])

  if (!thread) return {}
  if (!online) return { error: '机器离线' }
  return result?.key === key ? result.data : { loading: true }
}
