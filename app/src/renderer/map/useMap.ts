import { useCallback, useEffect, useState } from 'react'
import type { IndexStore } from '../indexStore'
import { key as paneKey, type Layout } from '../strip/layout'
import { surface } from '../windows'

export interface Target { host: string, machine?: string, thread: string }

// A conversation was opened in the columns or picked there. Lifting one out
// leaves the map alone, even when that leaves a blank column behind.
function entered(before: Layout, after: Layout) {
  const open = new Set(before.panes.map(paneKey)), current = after.panes[after.focused]
  return after.panes.some(p => p.thread && !open.has(paneKey(p))) || !!current.thread &&
    before.panes.length === after.panes.length && paneKey(before.panes[before.focused]) !== paneKey(current)
}

// The map covers the columns without touching them. Anything that leads back
// to a column, from wherever it is invoked, uncovers them in the same commit.
export function useMap(store: IndexStore, layout: Layout) {
  const [target, setTarget] = useState<Target>()
  const [seen, setSeen] = useState(layout)
  if (seen !== layout) {
    setSeen(layout)
    if (target && entered(seen, layout)) setTarget(undefined)
  }
  const close = useCallback(() => setTarget(undefined), [])

  useEffect(() => {
    function show(event: Event) {
      const { detail } = event as CustomEvent<Target | undefined>
      if (!detail) return close()
      const { host, machine, thread } = detail
      const index = store.getSnapshot().find(m => m.host === host)
      const id = index?.connection.machine?.id
      if (!index?.threads.has(thread) || machine && machine !== id) return
      surface()
      setTarget({ host, machine: id, thread })
    }
    window.addEventListener('lumi-map', show)
    return () => window.removeEventListener('lumi-map', show)
  }, [store])
  return { target, close }
}
