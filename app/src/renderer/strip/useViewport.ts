import { useLayoutEffect, useRef, useState } from 'react'
import { activeFloat, key, type Layout } from './layout'
import { readingPane, resizeScroll, type Viewport } from './viewport'

export function useViewport(layout: Layout, scroll: number | null) {
  const strip = useRef<HTMLDivElement>(null)
  const indicator = useRef<HTMLDivElement>(null)
  const previous = useRef<Layout>(undefined)
  const [mounted, setMounted] = useState(new Set<string>())
  const [current, setCurrent] = useState<number>()
  const visible = useRef(new Set<string>())
  const left = useRef(new Map<string, number>())

  useLayoutEffect(() => {
    const box = strip.current!
    const bar = indicator.current!
    const { panes, focused } = layout
    const tiles = Array.from(box.children) as HTMLElement[]
    const prev = previous.current
    previous.current = layout
    if (!prev) {
      if (scroll === null) tiles[focused].scrollIntoView({ inline: 'nearest', block: 'nearest' })
      else box.scrollLeft = scroll
    }
    // Resizing leaves the reading pane alone.
    else if (prev.panes === panes && prev.floats === layout.floats && !activeFloat(layout) || prev.focused !== focused || prev.panes.length !== panes.length
      || key(prev.panes[prev.focused]) !== key(panes[focused])) {
      tiles[focused].scrollIntoView({ inline: 'nearest', block: 'nearest' })
    }

    // The wrapper excludes the shadow padding and drives the CSS column
    // breakpoints. A browser scroll clamp can fire before ResizeObserver,
    // so both events must use the same pre-resize snapshot.
    const frame = box.parentElement!
    let view: Viewport | undefined
    let timer: number
    function measure() {
      const width = frame.getBoundingClientRect().width
      if (!width) return
      if (!view || view.width !== width) {
        const origin = tiles[0].getBoundingClientRect().left
        const columns = tiles.map(tile => {
          const { left, right } = tile.getBoundingClientRect()
          return { left: left - origin, right: right - origin }
        })
        const next = { width, columns, scroll: box.scrollLeft }
        if (view) box.scrollLeft = resizeScroll(view, next, focused)
        view = next
      }
      const { scrollWidth, scrollLeft, clientWidth } = box
      view.scroll = scrollLeft
      bar.hidden = scrollWidth <= clientWidth || view.columns.at(-1)!.right <= width + .5
      bar.style.width = clientWidth / scrollWidth * 100 + '%'
      bar.style.left = scrollLeft / scrollWidth * 100 + '%'
      // Tabs in the title bar have to know how far they are from its ends.
      for (const [i, { left, right }] of view.columns.entries()) {
        tiles[i].style.setProperty('--from-left', left - scrollLeft + 'px')
        tiles[i].style.setProperty('--from-right', width + scrollLeft - right + 'px')
      }
      // Follow the reader without moving keyboard focus during a swipe.
      const active = view.columns[focused]
      setCurrent(bar.hidden ? undefined : readingPane(view, focused, (active.right - active.left) / 2))

      const now = performance.now()
      const next = new Set<string>()
      for (const [i, column] of view.columns.entries()) {
        const id = key(panes[i])
        if (column.right > scrollLeft && column.left < scrollLeft + width) {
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
    const observer = new ResizeObserver(measure)
    observer.observe(frame)
    box.addEventListener('scroll', measure)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      box.removeEventListener('scroll', measure)
    }
  }, [layout])
  return { strip, indicator, mounted, current }
}
