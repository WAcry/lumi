import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'

export type Opening = 'here' | 'beside' | 'float'

// Wheel and scrollbar movement can leave a previously hovered option
// outside the window, even unmounted. Never open that invisible target.
function visibleSelection(dialog: HTMLDialogElement, active: number) {
  const list = dialog.querySelector('.command-results')!
  const bounds = list.getBoundingClientRect()
  let first: number | undefined
  for (const el of list.querySelectorAll('[role=option]')) {
    const rect = el.getBoundingClientRect()
    if (rect.top + 1 < bounds.top || rect.bottom - 1 > bounds.bottom) continue
    const index = Number(el.id.slice('command-'.length))
    if (index === active) return active
    first ??= index
  }
  return first
}

interface SelectionOptions {
  count: number
  key(i: number): string
  first: number
  // Rows from here on are about to be replaced.
  settled: number
  pending: boolean
  choose(index: number, how: Opening): void
}

// Results can arrive above or below the chosen row. Stay on what the user
// chose, and on the best match until they choose.
export function useResultSelection({ count, key, first, settled, pending, choose }: SelectionOptions) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [cursor, setCursor] = useState<{ index: number, key?: string }>()
  const [waiting, setWaiting] = useState<Opening>()
  const arrowTarget = useRef<number>(undefined)
  const at = useMemo(() => {
    if (cursor?.key === undefined) return -1
    if (cursor.index < count && key(cursor.index) === cursor.key) return cursor.index
    for (let i = 0; i < count; i++) if (key(i) === cursor.key) return i
    return -1
  }, [cursor, count, key])
  const active = at >= 0 ? at : Math.min(cursor?.index ?? first, count - 1)
  const missing = pending && (active < 0 || active >= settled)

  function cancel() {
    arrowTarget.current = undefined
    setWaiting(undefined)
  }
  function reset(index?: number) {
    cancel()
    setCursor(index === undefined ? undefined : { index, key: index < count ? key(index) : undefined })
  }
  function step(direction: 1 | -1) {
    cancel()
    // Arrow keys can arrive before the first results do.
    if (!count) return pending ? setCursor({ index: Math.max(0, (cursor?.index ?? -1) + direction) }) : undefined
    const next = active < 0 ? direction > 0 ? 0 : count - 1 : (active + direction + count) % count
    arrowTarget.current = next
    setCursor({ index: next, key: key(next) })
  }
  function confirm(how: Opening) {
    if (missing) return setWaiting(how)
    if (active < 0) return
    // Arrow navigation has an explicit target even before the virtualizer
    // mounts the row. Wheel and pointer input revoke it.
    if (active !== arrowTarget.current && dialog.current) {
      const visible = visibleSelection(dialog.current, active)
      if (visible !== active) {
        if (visible !== undefined) reset(visible)
        return
      }
    }
    choose(active, how)
  }

  const resume = useEffectEvent((how: Opening) => {
    if (active >= 0 && document.activeElement === input.current) choose(active, how)
  })
  useEffect(() => {
    if (!waiting || missing) return
    setWaiting(undefined)
    resume(waiting)
  }, [waiting, missing])

  return { dialog, input, active, reset, step, confirm, cancel }
}
