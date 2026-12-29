import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { LegendList, type LegendListRef } from '@legendapp/list/react'
import { VList, type VListHandle } from 'virtua'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { renderRow, ROW, type Align, type Item, type ListProps } from './rows'

const style = { height: '100%' }
const buffer = 640
const key = (item: Item) => String(item.id)
const strict = new URLSearchParams(location.search).has('strict')

export function TanStack({ data, tree, control }: ListProps) {
  const parent = useRef<HTMLDivElement>(null)
  const list = useVirtualizer({
    count: data.length,
    getScrollElement: () => parent.current,
    getItemKey: useCallback((i: number) => data[i].id, [data]),
    estimateSize: () => tree ? ROW : 160,
    overscan: tree ? 20 : 5,
    anchorTo: tree ? 'start' : 'end',
    followOnAppend: !tree,
    scrollEndThreshold: strict ? 0 : 1,
  })
  useLayoutEffect(() => {
    control.jump = (i, align) => list.scrollToIndex(i, { align })
  })
  return <div ref={parent} className="scroll">
    <div style={{ height: list.getTotalSize(), position: 'relative' }}>
      {list.getVirtualItems().map(v =>
        <div key={v.key} data-index={v.index} ref={tree ? undefined : list.measureElement}
          style={{ position: 'absolute', top: 0, width: '100%', transform: `translateY(${v.start}px)` }}>
          {renderRow(data[v.index], control, tree)}
        </div>)}
    </div>
  </div>
}

export function Legend({ data, tree, control }: ListProps) {
  const ref = useRef<LegendListRef>(null)
  useLayoutEffect(() => {
    control.jump = (index, align) => void ref.current!.scrollToIndex({
      index, animated: false, viewPosition: align === 'start' ? 0 : align === 'center' ? .5 : 1,
    })
  })
  return <LegendList ref={ref} style={style} data={data} drawDistance={buffer}
    extraData={tree ? [control.active, control.collapsed.size] : undefined}
    keyExtractor={key} getFixedItemSize={tree ? () => ROW : undefined}
    maintainVisibleContentPosition={!tree} maintainScrollAtEnd={!tree}
    maintainScrollAtEndThreshold={.001}
    renderItem={({ item }) => renderRow(item, control, tree)}/>
}

export function Virtua({ data, tree, control, prepend }: ListProps) {
  const ref = useRef<VListHandle>(null)
  useLayoutEffect(() => {
    control.jump = (i, align) => ref.current!.scrollToIndex(i, { align })
  })
  return <VList ref={ref} style={style} data={data} bufferSize={buffer}
    itemSize={tree ? ROW : undefined} shift={prepend}
    onResize={() => {
      const list = ref.current
      if (control.pinned && list) list.scrollTo(list.scrollSize - list.viewportSize)
    }}>
    {item => renderRow(item, control, tree)}
  </VList>
}

export function OpenVirtuoso({ data, tree, control }: ListProps) {
  const ref = useRef<VirtuosoHandle>(null)
  useLayoutEffect(() => {
    control.jump = (index, align) => ref.current!.scrollToIndex({ index, align })
  })
  return <Virtuoso ref={ref} style={style} data={data} increaseViewportBy={buffer}
    computeItemKey={(_, item) => key(item)} fixedItemHeight={tree ? ROW : undefined}
    defaultItemHeight={tree ? ROW : 160} firstItemIndex={tree ? 0 : data[0].id + 1}
    followOutput={!tree} atBottomThreshold={1}
    totalListHeightChanged={height => {
      if (control.pinned) ref.current?.scrollTo({ top: height })
    }}
    itemContent={(_, item) => renderRow(item, control, tree)}/>
}

// No virtualizer. Keep two pages and slide by one at a time. The scrollbar
// represents only this window. Reposition the surviving row after a page swap.
export function Pages({ data, tree, control }: ListProps) {
  const box = useRef<HTMLDivElement>(null)
  const [start, setStart] = useState(0)
  const pending = useRef<{ id: number; y?: number; align?: Align } | null>(null)
  const bound = (i: number) => Math.max(0, Math.min(data.length - 400, i))
  const move = (next: number) => {
    const el = box.current!
    if (next === start || pending.current) return
    const r = document.elementFromPoint(el.getBoundingClientRect().left + 10, el.getBoundingClientRect().top + 5)
      ?.closest<HTMLElement>('[data-id]')
    if (!r || !el.contains(r)) return
    pending.current = { id: Number(r.dataset.id), y: r.getBoundingClientRect().top }
    setStart(next)
  }
  const position = () => {
    const op = pending.current
    if (!op) return
    const el = box.current!
    const target = el.querySelector<HTMLElement>(`[data-id="${op.id}"]`)
    if (!target) return
    const rect = target.getBoundingClientRect()
    const room = el.clientHeight - rect.height
    const y = op.y ?? el.getBoundingClientRect().top + (op.align === 'end' ? room : op.align === 'center' ? room / 2 : 0)
    el.scrollTop += rect.top - y
    pending.current = null
  }
  useLayoutEffect(() => {
    control.jump = (i, align) => {
      pending.current = { id: data[i].id, align }
      const next = bound(i - 200)
      if (next === start) position()
      else setStart(next)
    }
    position()
  })
  useLayoutEffect(() => {
    const el = box.current!
    const observer = new ResizeObserver(() => {
      if (control.pinned) el.scrollTop = el.scrollHeight
    })
    observer.observe(el.firstElementChild!)
    return () => observer.disconnect()
  }, [control])
  return <div ref={box} className="scroll" style={{overflowAnchor: 'auto'}}
    onScroll={e => {
      const el = e.currentTarget
      if (el.scrollTop < 360) move(bound(start - 200))
      else if (el.scrollHeight - el.scrollTop - el.clientHeight < 360) move(bound(start + 200))
    }}>
    <div className="page">{data.slice(start, start + 400).map(item => renderRow(item, control, tree))}</div>
  </div>
}

export const adapters = { tanstack: TanStack, legend: Legend, virtua: Virtua, virtuoso: OpenVirtuoso, css: Pages }
