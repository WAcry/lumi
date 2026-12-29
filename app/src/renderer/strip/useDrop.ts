import { useEffect, useRef, useState, type DragEvent, type RefObject } from 'react'
import type { IndexStore } from '../indexStore'
import { dropped, threadMime } from './drag'
import { insert, replace, type Layout } from './layout'

function destination(box: HTMLElement, node: Element, x: number) {
  if (node.closest('.composer')) return
  const tile = node.closest<HTMLElement>('.tile')
  if (!tile) return { gap: x < box.firstElementChild!.getBoundingClientRect().left ? 0 : box.children.length }
  const { left, right } = tile.getBoundingClientRect()
  const index = Number(tile.dataset.index)
  if (x < left + 16) return { gap: index }
  if (x > right - 16) return { gap: index + 1 }
  return { card: index }
}

export function useDrop(strip: RefObject<HTMLDivElement | null>, store: IndexStore,
  update: (change: (layout: Layout) => Layout) => void) {
  const [hint, setHint] = useState<ReturnType<typeof destination>>()
  const frame = useRef(0)

  function clear() {
    cancelAnimationFrame(frame.current)
    setHint(undefined)
  }
  useEffect(() => {
    document.addEventListener('dragend', clear, true)
    document.addEventListener('drop', clear, true)
    return () => {
      cancelAnimationFrame(frame.current)
      document.removeEventListener('dragend', clear, true)
      document.removeEventListener('drop', clear, true)
    }
  }, [])

  function over(e: DragEvent) {
    const box = strip.current!
    const thread = e.dataTransfer.types.includes(threadMime)
    if (!thread && !e.dataTransfer.types.includes('Files')) return
    const { clientX: x, clientY: y } = e
    const { left, right } = box.getBoundingClientRect()
    const speed = (Math.min(0, x - left - 48) + Math.max(0, x - right + 48)) / 3
    const show = (node: Element) => {
      const next = thread ? destination(box, node, x) : undefined
      setHint(old => old?.card === next?.card && old?.gap === next?.gap ? old : next)
    }
    show(e.target as Element)
    cancelAnimationFrame(frame.current)
    function step() {
      const before = box.scrollLeft
      box.scrollLeft += speed
      if (before === box.scrollLeft) return
      show(document.elementFromPoint(x, y)!)
      frame.current = requestAnimationFrame(step)
    }
    if (speed) frame.current = requestAnimationFrame(step)
    if (thread) e.preventDefault()
  }
  function drop(e: DragEvent) {
    const item = dropped(e.dataTransfer, store)
    const target = destination(strip.current!, e.target as Element, e.clientX)
    if (!item || !target) return
    e.preventDefault()
    update(layout => target.gap !== undefined ? insert(layout, target.gap, item) : replace(layout, target.card, item))
  }
  function leave(e: DragEvent) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) clear()
  }
  return { hint, handlers: { onDragOverCapture: over, onDragLeave: leave, onDrop: drop } }
}
