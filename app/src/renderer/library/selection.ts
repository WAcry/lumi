import { useEffect, useRef, useState } from 'react'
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

// One atomic receipt per machine and chunk. Keep the original versions until
// the daemon confirms. An undo must not undo a second user's newer decision.
async function write(store: IndexStore, refs: ThreadRef[], archived: boolean) {
  const batches = new Map<string, ThreadRef[]>()
  for (const ref of refs) {
    const batch = batches.get(ref.host)
    if (batch) batch.push(ref)
    else batches.set(ref.host, [ref])
  }
  const receipts: ThreadRef[] = []
  for (const [host, list] of batches) {
    for (let offset = 0; offset < list.length; offset += 512) {
      const batch = list.slice(offset, offset + 512)
      const items = batch.map(({ thread, expected }) => ({ thread, expected }))
      const machine = batch[0].machine
      if (!machine || batch.some(ref => ref.machine !== machine)) continue
      try {
        await store.bridge.command(host, 'thread.archiveMany', { items, archived }, { machine })
        for (const target of batch) receipts.push({ ...target, expected: target.expected + 1 })
      } catch {
        // A failure on one host must not conceal a success on another.
      }
    }
  }
  return receipts
}

export function useBatch(store: IndexStore) {
  const [busy, setBusy] = useState(false)
  const [receipt, setReceipt] = useState<ThreadRef[]>()
  useEffect(() => {
    if (!receipt) return
    const timer = setTimeout(() => setReceipt(undefined), 6500)
    return () => clearTimeout(timer)
  }, [receipt])
  async function apply(refs: ThreadRef[], archived: boolean) {
    setBusy(true)
    setReceipt(undefined)
    const changed = await write(store, refs, archived)
    setBusy(false)
    if (archived && changed.length) setReceipt(changed)
    const missed = refs.length - changed.length
    if (missed) window.dispatchEvent(new CustomEvent('lumi-error', {
      detail: missed + ' 个会话的状态已变化或机器离线，请核对后重试',
    }))
  }
  return { busy, receipt, apply }
}
