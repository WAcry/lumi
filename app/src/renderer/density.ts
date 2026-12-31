import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import type { Virtualizer } from '@tanstack/react-virtual'
import type { ReadingOptions } from './appearance'
import { defaultType, densities } from '../shared/appearance'

export const Reading = createContext<ReadingOptions>({
  density: 'default', zoom: 100, typography: defaultType,
})
export const useSizes = () => densities[useContext(Reading).density]

// Drop stale offscreen measurements, then measure mounted records in the
// new font before restoring the top record's pixel offset in the same paint.
export function useReadingAnchor<S extends HTMLElement, T extends Element>(
  v: Virtualizer<S, T>, follow = false, within?: (row: T) => number | undefined,
) {
  const reading = useContext(Reading)
  const previous = useRef(reading)
  useLayoutEffect(() => {
    if (previous.current === reading) return
    previous.current = reading
    const top = v.scrollElement?.scrollTop ?? 0
    const item = v.getVirtualItemForOffset(top)
    const row = item && !follow ? v.elementsCache.get(item.key) : undefined
    const pixel = top - (item?.start ?? 0)
    const offset = row ? within?.(row) ?? pixel : pixel
    v.measure()
    if (item) restoreReading(v, item.index, offset, follow)
  }, [reading, v, follow, within])
}

// A ResizeObserver can run after the virtualizer has changed scrollTop but
// before React has moved the rows. Resolve the target from the new sizes,
// including any prompts that just folded above the passage being read.
export function restoreReading<S extends HTMLElement, T extends Element>(
  v: Virtualizer<S, T>, index: number, offset: number, follow = false,
) {
  if (!v.scrollElement) return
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
  const anchor = v.measurementsCache[index]
  const target = follow ? height : anchor.start + Math.min(offset, Math.max(0, anchor.size - 1))
  // Grow the sizer before writing a target beyond the previous end.
  const sizer = v.scrollElement.querySelector<HTMLElement>('.rows, .timeline, .command-messages')
  if (sizer) sizer.style.height = height + 'px'
  // Render the corrected range before the browser delivers its scroll
  // event. Otherwise a large jump can unmount the reading anchor.
  v.scrollOffset = Math.min(target, Math.max(0, height - v.scrollElement.clientHeight))
  if (follow) v.scrollToEnd()
  else v.scrollToOffset(v.scrollOffset)
}
