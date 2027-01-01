import { useCallback, useEffectEvent, useLayoutEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { commandKey } from '../../shared/shortcuts'
import type { IndexStore } from '../indexStore'
import { key as paneKey, type Layout } from '../strip/layout'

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
export function useMap(store: IndexStore, layout: Layout, mac: boolean) {
  const [target, setTarget] = useState<Target>()
  const [seen, setSeen] = useState(layout)
  if (seen !== layout) {
    setSeen(layout)
    if (target && entered(seen, layout)) setTarget(undefined)
  }
  const close = useCallback(() => setTarget(undefined), [])

  const command = useEffectEvent((e: KeyboardEvent) => {
    if (!target || e.isComposing || (e.target as Element).closest?.('.float, dialog')) return
    const shortcut = commandKey(e, mac)
    const digit = (mac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)
    if (!digit && (!shortcut || ['N', 'B', ',', '\\', 'Shift+H'].includes(shortcut))) return
    flushSync(close)
    // The other shortcuts go on to the column they are meant for. Never
    // close or interrupt one the user couldn't see.
    if (shortcut !== 'W' && shortcut !== '.') return
    e.preventDefault()
    e.stopImmediatePropagation()
  })
  // A layout effect, to be ahead of the command bar's own window listener.
  useLayoutEffect(() => {
    function show(event: Event) {
      const { detail } = event as CustomEvent<Target | undefined>
      if (!detail) return close()
      const { host, machine, thread } = detail
      const index = store.getSnapshot().find(m => m.host === host)
      const id = index?.connection.machine?.id
      if (index?.threads.has(thread) && (!machine || machine === id)) setTarget({ host, machine: id, thread })
    }
    window.addEventListener('lumi-map', show)
    window.addEventListener('keydown', command, true)
    return () => {
      window.removeEventListener('lumi-map', show)
      window.removeEventListener('keydown', command, true)
    }
  }, [store])
  return { target, close }
}
