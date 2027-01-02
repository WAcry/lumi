import { useRef, useState } from 'react'
import type { Entry, Row } from '../../shared/catalog'
import { mainThread, threadRef, type ThreadRef } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'

export const eligible = (item: Entry) => mainThread(item.thread) && !item.thread.pinned && !item.thread.snoozedUntil
export function canFinish({ index, thread: t }: Entry) {
  return index.connection.state === 'online' && t.state === 'idle' && t.canRevise && !t.inbox?.length && !t.archived
}

type Selection = Map<string, ThreadRef>
const target = ({ index, thread }: Entry) => threadRef(index, thread)
export function useSelection() {
  const [selected, setSelected] = useState<Selection>()
  const last = useRef<string>(undefined)
  function end() { last.current = undefined; setSelected(undefined) }
  function begin(list: Entry[] = []) {
    last.current = undefined
    setSelected(new Map(list.filter(eligible).map(t => [t.key, target(t)])))
  }
  function include(list: Entry[]) {
    last.current = undefined
    const next = new Map(selected)
    for (const item of list) if (eligible(item) && !next.has(item.key)) next.set(item.key, target(item))
    setSelected(next)
  }
  function toggle(item: Entry, rows: Row[], range: boolean) {
    if (!eligible(item)) return
    const next = new Map(selected)
    const start = range && last.current ? rows.findIndex(r => r.key === last.current) : -1
    if (start >= 0) {
      const finish = rows.findIndex(r => r.key === item.key)
      for (const row of rows.slice(Math.min(start, finish), Math.max(start, finish) + 1)) {
        if (row.kind === 'thread' && row.item && eligible(row.item)) next.set(row.key, target(row.item))
      }
    } else if (next.has(item.key)) next.delete(item.key)
    else next.set(item.key, target(item))
    last.current = item.key
    setSelected(next)
  }
  return { selected, begin, include, toggle, end }
}
export type MultiSelect = ReturnType<typeof useSelection>

export function useBatch(store: IndexStore) {
  const [busy, setBusy] = useState(false)
  async function finish(refs: ThreadRef[]) {
    setBusy(true)
    await store.finish(refs)
    setBusy(false)
  }
  return { busy, finish }
}
