import { useSyncExternalStore } from 'react'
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
export function visibleSelection(dialog: HTMLDialogElement, active: number) {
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
