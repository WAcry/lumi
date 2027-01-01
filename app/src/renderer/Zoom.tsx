import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ZoomStep } from '../shared/appearance'
import type { IndexStore } from './indexStore'

// Leave the normal scroll path passive. Chromium also emits ctrl+wheel for
// a trackpad pinch, so listen for the mouse gesture while the key is down.
export function Zoom({ store, mac }: { store: IndexStore, mac: boolean }) {
  const { zoom } = useSyncExternalStore(store.subscribe, store.getPreferences)
  const [visible, show] = useState(false)
  const timer = useRef<number>(undefined)

  useEffect(() => {
    let distance = 0
    let last = 0
    let smoothStep = 0
    function change(zoomBy: ZoomStep) {
      void store.change({ zoomBy }).catch((error: Error) => {
        window.dispatchEvent(new CustomEvent('lumi-error', { detail: error.message }))
      })
      clearTimeout(timer.current)
      show(true)
      timer.current = window.setTimeout(() => show(false), 1250)
    }
    function wheel(e: WheelEvent) {
      if (e.defaultPrevented || e.shiftKey || e.altKey || !e.deltaY || !(mac ? e.metaKey : e.ctrlKey)) return
      // The map has a zoom of its own.
      if ((e.target as Element).closest?.('.map-viewport')) return
      e.preventDefault()
      e.stopPropagation()
      const delta = e.deltaY * store.getPreferences().zoom / 100
      // A wheel gives discrete notches. Accumulate small trackpad deltas
      // and limit the steps from a single swipe.
      if (e.deltaMode === 0 && Math.abs(delta) < 40) {
        if (e.timeStamp - last > 240 || delta * distance < 0) distance = 0
        last = e.timeStamp
        if (last - smoothStep < 130) return
        distance += delta
        if (Math.abs(distance) < 65) return
        smoothStep = last
      }
      distance = 0
      // When two panes become one, keep the one under the pointer in view.
      // Focusing the pane itself also avoids typing into a hidden editor.
      if (e.target instanceof Element) {
        e.target.closest<HTMLElement>('.pane[data-focused=false]')?.focus({ preventScroll: true })
      }
      change(delta < 0 ? 1 : -1)
    }
    function disarm() {
      distance = last = smoothStep = 0
      window.removeEventListener('wheel', wheel, true)
    }
    function modifier(e: KeyboardEvent | MouseEvent) {
      if (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) {
        window.addEventListener('wheel', wheel, { capture: true, passive: false })
        return true
      }
      disarm()
      return false
    }
    function key(e: KeyboardEvent) {
      if (!modifier(e) || e.altKey || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return
      const step = e.key === '=' || e.key === '+' ? 1 : e.key === '-' ? -1 : e.key === '0' ? 0 : undefined
      if (step === undefined) return
      e.preventDefault()
      e.stopPropagation()
      change(step)
    }
    window.addEventListener('keydown', key, true)
    window.addEventListener('keyup', modifier, true)
    document.documentElement.addEventListener('mouseenter', modifier)
    window.addEventListener('blur', disarm)
    return () => {
      clearTimeout(timer.current)
      disarm()
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('keyup', modifier, true)
      document.documentElement.removeEventListener('mouseenter', modifier)
      window.removeEventListener('blur', disarm)
    }
  }, [store, mac])
  return visible ? <div role="status" className="zoom-hint">{zoom}%</div> : null
}
