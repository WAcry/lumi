import { useEffect, useRef, useState, type DragEvent, type RefObject } from 'react'
import type { IndexStore } from '../indexStore'
import { dropped, source, threadMime } from './drag'
import { place, type Layout, type Side } from './layout'

// at is the place among the tabs, if there are any.
interface Hint { card: number, side: Side, swap: boolean, at?: number }

function destination(box: HTMLElement, node: Element | null, x: number): Hint | undefined {
  if (!node || !box.contains(node) || node.closest('.composer')) return
  const tiles = box.children
  const tile = node.closest<HTMLElement>('.tile')
  let card: number
  let side: Side
  // Between two tabs, by the middle of each one.
  const titles = tile && node.closest('.tab-bar') ? Array.from(tile.querySelectorAll<HTMLElement>('.tab')) : undefined
  if (titles) {
    const next = titles.findIndex(tab => {
      const { left, width } = tab.getBoundingClientRect()
      return x < left + width / 2
    })
    const at = next < 0 ? titles.length : next
    const own = source ? titles.findIndex(({ dataset }) => dataset.host === source!.host && dataset.thread === source!.thread) : -1
    return own >= 0 && (at === own || at === own + 1) ? undefined : { card: Number(tile!.dataset.index), side: 'tab', swap: false, at }
  }
  if (tile) {
    const { left, width } = tile.getBoundingClientRect()
    const position = (x - left) / width
    card = Number(tile.dataset.index)
    side = position < .3 ? 'before' : position > .7 ? 'after' : 'center'
    if (side === 'center' && node.closest('.pane-header')) side = 'tab'
    if (node.closest('.gap')) {
      card++
      side = 'before'
    }
  } else {
    side = x <= tiles[0].getBoundingClientRect().left ? 'before' : 'after'
    card = side === 'before' ? 0 : tiles.length - 1
  }
  const from = source ? Array.from(tiles).findIndex(tile => [tile.firstElementChild!, ...tile.querySelectorAll('.tab')].some(el => {
    const { host, thread } = (el as HTMLElement).dataset
    return host === source!.host && thread === source!.thread
  })) : -1
  // One of several tabs can also get a column next to its own.
  const alone = from >= 0 && tiles[from].querySelectorAll('.tab').length < 2
  if (from === card && (alone || side === 'center' || side === 'tab')) return
  if (alone && (side === 'before' && from + 1 === card || side === 'after' && from === card + 1)) return
  return { card, side, swap: side === 'center' && from >= 0 }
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
    const speed = (e.target as Element).closest('.composer') ? 0
      : (Math.min(0, x - left - 48) + Math.max(0, x - right + 48)) / 3
    const show = (node: Element | null) => {
      const next = thread ? destination(box, node, x) : undefined
      setHint(old => old?.card === next?.card && old?.side === next?.side && old?.swap === next?.swap && old?.at === next?.at ? old : next)
    }
    show(e.target as Element)
    cancelAnimationFrame(frame.current)
    function step() {
      const before = box.scrollLeft
      box.scrollLeft += speed
      if (before === box.scrollLeft) return
      show(document.elementFromPoint(x, y))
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
    update(layout => place(layout, target.card, target.side, item, target.at))
  }
  function leave(e: DragEvent) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) clear()
  }
  return { hint, handlers: { onDragOverCapture: over, onDragLeave: leave, onDrop: drop } }
}
