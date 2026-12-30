import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import type { Virtualizer } from '@tanstack/react-virtual'
import type { Preferences } from '../shared/messages'

export const Density = createContext<Preferences['density']>('default')
const sizes = {
  compact: { row: 28, turn: 40, user: 46, record: 56 },
  default: { row: 32, turn: 48, user: 56, record: 64 },
  comfortable: { row: 36, turn: 56, user: 66, record: 72 },
}
export const useSizes = () => sizes[useContext(Density)]

// Drop stale offscreen measurements, then measure mounted records in the
// new font before restoring the top record's pixel offset in the same paint.
export function useDensityAnchor<S extends HTMLElement, T extends Element>(v: Virtualizer<S, T>, follow = false) {
  const density = useContext(Density)
  const previous = useRef(density)
  useLayoutEffect(() => {
    if (previous.current === density) return
    previous.current = density
    const top = v.scrollElement?.scrollTop ?? 0
    const item = v.getVirtualItemForOffset(top)
    const offset = top - (item?.start ?? 0)
    v.measure()
    if (!item || !v.scrollElement) return
    // We make one correction for the entire batch. A correction per row
    // would apply the old offset to the new, differently sized list.
    v.shouldAdjustScrollPositionOnItemSizeChange = () => false
    for (const node of v.elementsCache.values()) {
      if (node.isConnected) v.resizeItem(v.indexFromElement(node), Math.round(node.getBoundingClientRect().height))
    }
    v.shouldAdjustScrollPositionOnItemSizeChange = undefined
    const height = v.getTotalSize()
    // Keep the record's top where it was, but stay inside it: the old offset
    // can exceed the record's new height and would land in the next one.
    const anchor = v.measurementsCache[item.index]
    const target = follow ? height : anchor.start + Math.min(offset, Math.max(0, anchor.size - 1))
    // Grow the sizer before writing a target beyond the previous end.
    const sizer = v.scrollElement.querySelector<HTMLElement>('.rows, .timeline, .command-messages')
    if (sizer) sizer.style.height = height + 'px'
    // Render the corrected range before the browser delivers its scroll
    // event. Otherwise a large jump can unmount the reading anchor.
    v.scrollOffset = Math.min(target, Math.max(0, height - v.scrollElement.clientHeight))
    if (follow) v.scrollToEnd()
    else v.scrollToOffset(v.scrollOffset)
  }, [density, v, follow])
}
