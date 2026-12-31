import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Bot, FileDiff, MessagesSquare, Terminal, UserRound } from 'lucide-react'
import type { MachineIndex } from '../../shared/sidebar'
import { useReadingAnchor, useSizes } from '../density'
import { plainSnippet } from './snippet'
import { matches } from './terms'
import { metadata, type useMessages } from './useMessages'

const glyph = { user: UserRound, assistant: Bot, agent: MessagesSquare, file: FileDiff, command: Terminal }

const Snippet = memo(function Snippet({ text: source, terms, literal }: { text: string, terms: string[], literal: boolean }) {
  const text = literal ? source : plainSnippet(source)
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

interface WindowProps {
  count: number
  cursor: number
  className?: string
  extraHeight?: number
  more?(): void
  children(i: number): ReactNode
}

export function WindowedOptions({ count, cursor, more, children, className = '', extraHeight = 0 }: WindowProps) {
  const list = useRef<HTMLDivElement>(null)
  const [margin, setMargin] = useState(0)
  // The preceding groups share this scroll container and can change height.
  useLayoutEffect(() => { setMargin(list.current!.offsetTop) })
  const sizes = useSizes()
  const v = useVirtualizer({
    count, getScrollElement: () => list.current?.parentElement ?? null,
    estimateSize: () => sizes.row + extraHeight, scrollMargin: margin, overscan: 8,
  })
  useReadingAnchor(v)
  const items = v.getVirtualItems()
  useLayoutEffect(() => {
    if (cursor >= 0) v.scrollToIndex(cursor, { align: 'auto' })
  }, [v, cursor, margin])
  const last = Math.max(cursor, v.range?.endIndex ?? -1)
  useEffect(() => {
    if (last >= count - 6) more?.()
  }, [last, count, more])

  return <div className={'command-window ' + className} ref={list} style={{ height: v.getTotalSize() }}>
    {items.map(item => <div key={item.key} style={{ top: item.start - margin }}>{children(item.index)}</div>)}
  </div>
}

export function MessageList({ messages: { hits, more }, machines, query, offset, active, move, open }: Props) {
  const terms = useMemo(() => query.trim().split(/\s+/), [query])
  return <WindowedOptions className="command-messages" count={hits.length} cursor={active - offset} more={more}>
    {row => {
      const hit = hits[row]
      const index = machines.find(m => m.host === hit.host)!
      const detail = metadata(hit, index)
      const Icon = glyph[hit.role]
      const i = offset + row
      return <div role="option" id={'command-' + i} aria-selected={i === active}
        data-thread={hit.thread} data-speaker={hit.role} data-seq={hit.seq} data-message={hit.message}
        onPointerMove={e => { if (e.movementX || e.movementY) move(i) }}
        onMouseDown={e => e.preventDefault()} onClick={e => open(i, e)}>
        <Icon size={15} />
        <Snippet text={hit.snippet} terms={terms} literal={hit.role === 'command' || hit.role === 'file'} />
        <small title={detail}>{detail}</small>
      </div>
    }}
  </WindowedOptions>
}
