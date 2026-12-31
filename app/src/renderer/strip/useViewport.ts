import { useLayoutEffect, useRef, useState } from 'react'
import { key, type Layout } from './layout'

export function useViewport(layout: Layout, scroll: number) {
  const strip = useRef<HTMLDivElement>(null)
  const indicator = useRef<HTMLDivElement>(null)
  const previous = useRef<Layout>(undefined)
  const [mounted, setMounted] = useState(new Set<string>())
  const visible = useRef(new Set<string>())
  const left = useRef(new Map<string, number>())

  useLayoutEffect(() => {
    const box = strip.current!
    const bar = indicator.current!
    const { panes, focused } = layout
    const tiles = Array.from(box.children) as HTMLElement[]
    const prev = previous.current
    previous.current = layout
    if (!prev) box.scrollLeft = scroll
    // Resize is the only edit that should not pull the reader back to focus.
    else if (prev.panes === panes || prev.focused !== focused || prev.panes.length !== panes.length
      || key(prev.panes[prev.focused]) !== key(panes[focused])) {
      tiles[focused].scrollIntoView({ inline: 'nearest', block: 'nearest' })
    }

    let timer: number
    function measure() {
      const { scrollWidth, scrollLeft, clientWidth } = box
      bar.hidden = scrollWidth <= clientWidth
      bar.style.width = clientWidth / scrollWidth * 100 + '%'
      bar.style.left = scrollLeft / scrollWidth * 100 + '%'

      const now = performance.now()
      const next = new Set<string>()
      for (const [i, tile] of tiles.entries()) {
        const id = key(panes[i])
        if (tile.offsetLeft + tile.offsetWidth > scrollLeft && tile.offsetLeft < scrollLeft + clientWidth) {
          next.add(id)
          left.current.delete(id)
        } else if (visible.current.has(id)) left.current.set(id, now)
      }
      visible.current = next
      const keep = new Set(next)
      let expire = Infinity
      let older = left.current.size - 8
      for (const [id, time] of left.current) {
        if (older-- > 0) {
          if (time + 1500 <= now) {
            left.current.delete(id)
            continue
          }
          expire = Math.min(expire, time + 1500)
        }
        keep.add(id)
      }
      clearTimeout(timer)
      if (isFinite(expire)) timer = window.setTimeout(measure, expire - now)
      setMounted(prev => prev.size === keep.size && [...keep].every(id => prev.has(id)) ? prev : keep)
    }
    const open = new Set(panes.map(key))
    for (const id of left.current.keys()) if (!open.has(id)) left.current.delete(id)
    measure()
    // Keep a visible selection in view when a sidebar or window resize
    // changes the number of columns. Respect a reader who scrolled away.
    let width = box.clientWidth
    const observer = new ResizeObserver(() => {
      if (box.clientWidth !== width && visible.current.has(key(panes[focused]))) {
        tiles[focused].scrollIntoView({ inline: 'nearest', block: 'nearest' })
      }
      width = box.clientWidth
      measure()
    })
    observer.observe(box)
    box.addEventListener('scroll', measure)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      box.removeEventListener('scroll', measure)
    }
  }, [layout])
  return { strip, indicator, mounted }
}
