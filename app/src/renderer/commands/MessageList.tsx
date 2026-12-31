import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { color, type MachineIndex } from '../../shared/sidebar'
import { useReadingAnchor, useSizes } from '../density'
import { plainSnippet } from './snippet'
import { matches } from './terms'
import { metadata, type useMessages } from './useMessages'

const Snippet = memo(function Snippet({ text: source, terms }: { text: string, terms: string[] }) {
  const text = plainSnippet(source)
  const spans = matches(text, terms)
  const parts = []
  let offset = 0
  for (const { start, end } of spans) {
    const prefix = text.slice(offset, start)
    const context = Array.from(prefix)
    parts.push(!offset && context.length > 6 ? '…' + context.slice(-6).join('') : prefix)
    parts.push(<mark key={start}>{text.slice(start, end)}</mark>)
    offset = end
  }
  return <span className="command-name">{parts}{text.slice(offset)}</span>
})

interface Props {
  messages: ReturnType<typeof useMessages>
  machines: MachineIndex[]
  query: string
  offset: number
  active: number
  move(i: number): void
  open(i: number, e: MouseEvent): void
}

export function MessageList({ messages: { hits, more }, machines, query, offset, active, move, open }: Props) {
  const terms = useMemo(() => query.trim().split(/\s+/), [query])
  const list = useRef<HTMLDivElement>(null)
  const [margin, setMargin] = useState(0)
  // The preceding groups share this scroll container and can change height.
  useLayoutEffect(() => { setMargin(list.current!.offsetTop) })
  const sizes = useSizes()
  const v = useVirtualizer({
    count: hits.length, getScrollElement: () => list.current?.parentElement ?? null,
    estimateSize: () => sizes.row, scrollMargin: margin, overscan: 8,
  })
  useReadingAnchor(v)
  const items = v.getVirtualItems()
  const cursor = active - offset
  useLayoutEffect(() => {
    if (cursor >= 0) v.scrollToIndex(cursor, { align: 'auto' })
  }, [v, cursor, margin])
  const last = Math.max(cursor, v.range?.endIndex ?? -1)
  useEffect(() => {
    if (last >= hits.length - 6) more?.()
  }, [last, hits.length, more])

  return <div className="command-messages" ref={list} style={{ height: v.getTotalSize() }}>
    {items.map(item => {
      const hit = hits[item.index]
      const index = machines.find(m => m.host === hit.host)!
      const detail = metadata(hit, index)
      const i = offset + item.index
      return <div key={item.key} role="option" id={'command-' + i} aria-selected={i === active}
        data-thread={hit.thread} data-seq={hit.seq} data-message={hit.message}
        style={{ top: item.start - margin }}
        onPointerMove={e => { if (e.movementX || e.movementY) move(i) }}
        onMouseDown={e => e.preventDefault()} onClick={e => open(i, e)}>
        <span className="dot" style={{ background: color(index.threads.get(hit.thread), index.status) }} />
        <Snippet text={hit.snippet} terms={terms} />
        <small title={detail}>{detail}</small>
      </div>
    })}
  </div>
}
