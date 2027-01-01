import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual'
import { useReadingAnchor, useSizes } from '../density'

interface Props {
  // The height of each row beyond a single line, from what it shows. Rows
  // are never measured, so the list doesn't shift while scrolling.
  extra: number[]
  cursor: number
  // What a row shows. Results can change between pressing and releasing the
  // pointer, and a click must never reach whatever has taken that place.
  name(i: number): string
  children(i: number): ReactNode
}

export function WindowedOptions({ extra, cursor, name, children }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const sizes = useSizes()
  const v = useVirtualizer({
    count: extra.length, getScrollElement: () => list.current?.parentElement ?? null,
    estimateSize: i => sizes.row + extra[i], overscan: 4,
    paddingStart: 8, paddingEnd: 8, scrollPaddingStart: 8, scrollPaddingEnd: 8,
    // The list mounts before its dialog opens. Draw a screenful in the first
    // paint rather than believe that it has no height.
    initialRect: { width: 0, height: 600 },
    observeElementRect: (list, report) => observeElementRect(list, rect => { if (rect.height) report(rect) }),
  })
  useReadingAnchor(v)
  // Every step of a running agent rebuilds the rows. Only a change in shape
  // may move the list under a reader.
  const shape = useMemo(() => extra.join(), [extra])
  useLayoutEffect(() => { v.measure() }, [v, shape])
  useLayoutEffect(() => {
    if (cursor >= 0) v.scrollToIndex(cursor, { align: 'auto' })
  }, [v, cursor, shape])
  return <div className="command-window" ref={list} style={{ height: v.getTotalSize() }}>
    {v.getVirtualItems().map(item => <div key={name(item.index)} style={{ top: item.start, height: item.size }}>{children(item.index)}</div>)}
  </div>
}
