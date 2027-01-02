import type { PointerEvent } from 'react'

export interface Spot { host: string, machine?: string, thread: string }
export type Side = 'right' | 'top'
interface State { spot: Spot, anchor: Element, side: Side, pinned: boolean }

// One card for the whole window. It waits for the pointer to rest, then
// follows it from row to row without another wait, like a menu bar.
function controller() {
  let state: State | undefined
  let timer: number | undefined
  let waiting: Element | undefined
  let ignored: Element | undefined
  let warmUntil = 0
  const listeners = new Set<() => void>()
  function disarm() {
    clearTimeout(timer)
    waiting = undefined
  }
  function set(next?: State) {
    disarm()
    if (state && !next) warmUntil = performance.now() + 350
    if (state === next) return
    state = next
    listeners.forEach(fn => fn())
  }
  const busy = () => 'draggingThread' in document.documentElement.dataset || !!document.querySelector('dialog[open], :popover-open')
  const self = {
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    getSnapshot: () => state,
    hide() { set() },
    // The keyboard opens the card at once and keeps it while moving.
    pin(spot: Spot, anchor: Element, side: Side = 'right') { set({ spot, anchor, side, pinned: true }) },
    // Leave time to cross the gap between the row and the card.
    leave() {
      disarm()
      if (state && !state.pinned) timer = window.setTimeout(() => set(), 160)
    },
    stay: disarm,
    on(spot: Spot, side: Side = 'right') {
      return {
        // Scrolling brings a new row under a resting pointer, so a move
        // counts as well as an enter.
        onPointerMove(e: PointerEvent) {
          const anchor = e.currentTarget
          // There is no room for a card in a window on the desktop.
          if (anchor.ownerDocument !== document) return
          if (e.pointerType === 'touch' || e.buttons || anchor === ignored || anchor === waiting) return
          if (state?.anchor === anchor) return disarm()
          disarm()
          waiting = anchor
          const warm = !!state || performance.now() < warmUntil
          timer = window.setTimeout(() => {
            waiting = undefined
            if (anchor.isConnected && !busy()) set({ spot, anchor, side, pinned: false })
          }, warm ? 60 : 420)
        },
        onPointerLeave() {
          ignored = undefined
          self.leave()
        },
        // A press means the user has decided. Don't cover what comes next.
        onPointerDownCapture(e: PointerEvent) {
          ignored = e.currentTarget
          warmUntil = 0
          set()
        },
      }
    },
  }
  return self
}

export const glance = controller()
