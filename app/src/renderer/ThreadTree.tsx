import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useReadingAnchor, useSizes } from './density'
import { ChevronRight } from 'lucide-react'
import { dragThread, dropped, threadMime } from './strip/drag'
import { color, flatten, visibleOwner, type Row } from '../shared/sidebar'
import type { IndexStore } from './indexStore'
import { ThreadRow } from './ThreadRow'
import { ThreadMenu, type MenuState } from './ThreadMenu'

// Attention items are two-line cards with a 4 px gap below each.
const dimensions = (row: Row, size: number) => row.kind === 'request' ? { height: 56, slot: 60 } : { height: size, slot: size }
const rowId = (key: string) => 'row-' + encodeURIComponent(key)

export function ThreadTree({ store, selected }: {
  store: IndexStore, selected?: { host: string, thread: string | null }
}) {
  const indexes = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [closed, setClosed] = useState(new Set(['archive']))
  const rows = useMemo(() => flatten(indexes, closed), [indexes, closed])
  const owner = indexes.find(index => index.host === selected?.host)
  const selection = owner && selected?.thread && visibleOwner(owner, selected.thread)
  const [cursor, setCursor] = useState('')
  const [drag, setDrag] = useState('')
  const [menu, setMenu] = useState<MenuState>()
  const [now, setNow] = useState(Date.now)
  const box = useRef<HTMLDivElement>(null)
  const current = cursor ? Math.max(0, rows.findIndex(r => r.key === cursor)) : 0
  const active = rows[current]
  const size = useSizes().row
  const v = useVirtualizer({
    count: rows.length, getScrollElement: () => box.current,
    getItemKey: useCallback(i => rows[i].key, [rows]),
    estimateSize: useCallback(i => dimensions(rows[i], size).slot, [rows, size]), overscan: 18, scrollEndThreshold: 0,
    rangeExtractor(range) {
      const items = defaultRangeExtractor(range)
      const source = drag ? rows.findIndex(r => r.key === drag) : -1
      if (source >= 0 && !items.includes(source)) items.push(source)
      return items
    },
  })
  useReadingAnchor(v)
  const visible = v.getVirtualItems()
  const pin = {
    onDragOver(e: React.DragEvent) {
      if (e.dataTransfer.types.includes(threadMime)) e.preventDefault()
    },
    onDrop(e: React.DragEvent) {
      const item = dropped(e.dataTransfer, store)
      if (!item) return
      e.preventDefault()
      store.pin(item.host, item.thread)
    },
  }

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  function activate(i: number) {
    if (!rows[i]) return
    setCursor(rows[i].key)
    box.current?.focus({ preventScroll: true })
    v.scrollToIndex(i, { align: 'auto' })
  }
  function toggle(row: Row) {
    if (row.expanded === undefined) return
    setClosed(prev => {
      const next = new Set(prev)
      if (row.expanded) next.add(row.key)
      else next.delete(row.key)
      return next
    })
  }
  function open(row: Row, newPane: boolean) {
    if (!row.thread) return toggle(row)
    box.current?.dispatchEvent(new CustomEvent('lumi-open', {
      bubbles: true, detail: { host: row.index!.host, thread: row.thread.id, request: row.attention?.request?.id, newPane },
    }))
  }
  const key = useEffectEvent((e: KeyboardEvent) => {
    const fromBody = e.target === document.body && (e.key.startsWith('Arrow') || ['Home', 'End'].includes(e.key))
    if (!(fromBody || e.target === box.current) || e.isComposing || !active || box.current?.closest('[inert]')) return
    if (fromBody) box.current?.focus({ preventScroll: true })
    switch (e.key) {
      case 'Home': activate(0); break
      case 'End': activate(rows.length - 1); break
      case 'ArrowDown': activate(current + 1); break
      case 'ArrowUp': activate(current - 1); break
      case 'ArrowLeft':
        if (active.expanded) toggle(active)
        else if (active.parent) activate(rows.findIndex(r => r.key === active.parent))
        break
      case 'ArrowRight':
        if (active.expanded === false) toggle(active)
        else if (rows[current + 1]?.parent === active.key) activate(current + 1)
        break
      case 'Enter': open(active, e.ctrlKey || e.metaKey); break
      case 'Delete':
        if (active.thread?.archived === false && active.index?.connection.state === 'online') {
          store.send({ host: active.index.host, op: 'thread.archive', thread: active.thread.id, archived: true })
        }
        break
      default: return
    }
    e.preventDefault()
  })

  useEffect(() => {
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [])

  return <>
    {!rows.some(r => r.kind === 'pinned') && <div className="pin-target heading" {...pin}>置顶</div>}
    <div ref={box} className="tree" role="tree" tabIndex={0} aria-label="线程"
      aria-activedescendant={visible.some(item => item.index === current) ? rowId(active.key) : undefined}>
      <div className="rows" style={{ height: v.getTotalSize() }}>
        {visible.map(item => {
          const row = rows[item.index]
          const connection = row.index?.connection
          const thread = row.thread
          const group = !thread
          return <div key={row.key} id={rowId(row.key)} role="treeitem"
            className={group ? 'row heading' : 'row thread'}
            data-kind={row.kind} data-active={current === item.index} data-thread={thread?.id}
            // Unloaded is the normal resting state once idle sessions are released.
            data-dim={connection?.state === 'reconnecting'}
            aria-expanded={row.expanded} aria-level={group ? 1 : 2}
            aria-selected={thread ? selection === thread.id && selected?.host === row.index?.host && !row.attention : undefined}
            style={{
              height: dimensions(row, size).height, transform: 'translateY(' + item.start + 'px)',
              paddingLeft: row.kind === 'request' ? undefined : 12,
            }}
            draggable={!!thread}
            {...(row.kind === 'pinned' || row.parent === 'pinned' ? pin : {})}
            onDragStart={e => {
              if (!thread) return
              dragThread(e.dataTransfer, row.index!.host, thread.id, thread.name, color(thread, row.index!.status))
              setDrag(row.key)
            }}
            onDragEnd={() => setDrag('')}
            onContextMenu={e => {
              if (!thread) return
              e.preventDefault()
              activate(item.index)
              setMenu({ thread, index: row.index!, x: e.clientX, y: e.clientY })
            }}
            onClick={e => {
              activate(item.index)
              open(row, e.ctrlKey || e.metaKey)
            }}
            onAuxClick={e => { if (e.button === 1 && thread) open(row, true) }}
          >
            {row.expanded !== undefined && <span className="chevron" onClick={e => {
              e.stopPropagation()
              activate(item.index)
              toggle(row)
            }}><ChevronRight size={12} /></span>}
            {group ? <>
              {connection && <span className="dot" data-state={connection.state} title={connection.error} />}
              <span className="name" title={row.index?.host || row.label}>{row.label}</span>
              {!!row.count && <span className={row.kind === 'attention' ? 'badge' : ''}>{row.count}</span>}
              {connection && connection.state !== 'online' &&
                <span className="offline" title={connection.error}>
                  {connection.state === 'connecting' ? '连接中…' : '重连中…'}
                </span>}
            </> : <ThreadRow row={row} store={store} now={now} />}
          </div>
        })}
      </div>
    </div>
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => {
      setMenu(undefined)
      box.current?.focus({ preventScroll: true })
    }} />}
  </>
}
