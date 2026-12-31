import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react'
import { useSizes } from '../density'

function subscribe(resize: () => void) {
  window.addEventListener('resize', resize)
  return () => window.removeEventListener('resize', resize)
}

// Reserve the field, footer, section headings and at least two message
// rows. Derive this before the first paint so incoming hits don't move
// a selection that the user has already made.
function available() {
  const dialog = innerHeight <= 460 ? innerHeight - 32 : innerHeight * .74
  const controls = (innerHeight <= 460 ? 40 : 48) + (innerWidth <= 480 ? 64 : 44)
  return Math.min(462, dialog - controls) - 76
}

export function usePreviewLimit() {
  const space = useSyncExternalStore(subscribe, available)
  const { row } = useSizes()
  return Math.max(1, Math.min(6, Math.floor(space / row) - 3))
}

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
  first: number
  pending: boolean
  more: boolean
  choose(index: number, beside: boolean): void
}

// The cursor is where the user asked to go. The highlight can only move
// as far as the last loaded row until the next page arrives.
export function useResultSelection({ count, first, pending, more, choose }: SelectionOptions) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [cursor, setCursor] = useState<number>()
  const [waiting, setWaiting] = useState<{ beside: boolean }>()
  const arrowTarget = useRef<number>(undefined)
  const active = Math.min(cursor ?? first, count - 1)
  const catchingUp = more && cursor !== undefined && cursor >= count

  function cancel() {
    arrowTarget.current = undefined
    setWaiting(undefined)
  }
  function reset(index?: number) {
    cancel()
    setCursor(index)
  }
  function step(direction: 1 | -1) {
    cancel()
    let next: number
    if (!count) {
      if (!pending) return
      // Arrow keys can arrive even before the debounced request starts.
      next = Math.max(0, (cursor ?? -1) + direction)
    } else if (catchingUp) next = cursor + direction
    else if (more && direction > 0 && active === count - 1) next = count
    else if (active < 0) next = direction > 0 ? 0 : count - 1
    else next = (active + direction + count) % count
    arrowTarget.current = next
    setCursor(next)
  }
  function confirm(beside: boolean) {
    if (catchingUp || active < 0 && pending) return setWaiting({ beside })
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
    choose(active, beside)
  }

  const resume = useEffectEvent((beside: boolean) => {
    if (active >= 0 && document.activeElement === input.current) choose(active, beside)
  })
  useEffect(() => {
    if (!waiting || pending || catchingUp) return
    setWaiting(undefined)
    resume(waiting.beside)
  }, [waiting, pending, catchingUp])

  return { dialog, input, active, reset, step, confirm, cancel }
}
