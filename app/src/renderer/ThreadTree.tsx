import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useReadingAnchor, useSizes } from './density'
import { Check, ChevronRight, Clock3, Columns2 } from 'lucide-react'
import { dragThread, dropped, threadMime } from './strip/drag'
import { key as addressKey, type Layout } from './strip/layout'
import { color, flatten, threadRef, visibleOwner, type Row } from '../shared/sidebar'
import type { IndexStore } from './indexStore'
import { canSnooze, reminderLabel } from '../shared/reminders'
import { useReminderClock } from './useReminderClock'
import { ThreadRow } from './ThreadRow'
import { ThreadMenu, type MenuState } from './ThreadMenu'

// Attention items are two-line cards with a 4 px gap below each.
const dimensions = (row: Row, size: number) => row.kind === 'request' ? { height: 56, slot: 60 } : { height: size, slot: size }
const rowId = (key: string) => 'row-' + encodeURIComponent(key)

export function ThreadTree({ store, layout, mac }: {
  store: IndexStore, layout: Layout, mac: boolean
}) {
  const indexes = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const selected = layout.panes[layout.focused]
  const opened = useMemo(() => new Set(layout.panes.map(addressKey)), [layout.panes])
  const [closed, setClosed] = useState(new Set(['snoozed']))
  const now = useReminderClock(indexes)
  const { rows, archiveCount } = useMemo(() => flatten(indexes, closed, now), [indexes, closed, now])
  const owner = indexes.find(index => index.host === selected?.host)
  const selection = owner && selected?.thread && visibleOwner(owner, selected.thread, now)
  const [cursor, setCursor] = useState('')
  const [drag, setDrag] = useState('')
  const [menu, setMenu] = useState<MenuState>()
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
      store.pin(item)
    },
  }

  function archive(row: Row) {
    if (!row.thread || row.thread.archived || row.index?.connection.state !== 'online' ||
      row.thread.snoozedUntil || !row.thread.canRevise || row.thread.inbox?.length) return
    store.archive(threadRef(row.index, row.thread), true)
  }

  function beside(row: Row) {
    return row.thread && !opened.has(addressKey({ host: row.index!.host, thread: row.thread.id }))
      ? () => open(row, true) : undefined
  }

  function context(row: Row, x: number, y: number, snooze = false) {
    if (row.thread) setMenu({ thread: row.thread, index: row.index!, x, y, beside: beside(row), snooze, rowKey: row.key })
  }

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
      case 'Delete': archive(active); break
      case 'ContextMenu':
      case 'F10': {
        if (!active.thread || e.key === 'F10' && !e.shiftKey) return
        const rect = document.getElementById(rowId(active.key))?.getBoundingClientRect()
        if (rect) context(active, rect.left + 36, rect.bottom)
        break
      }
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
          const split = !row.attention && beside(row)
          const later = thread && connection?.state === 'online' && canSnooze(thread)
          const scheduled = row.parent === 'snoozed' && thread?.snoozedUntil
          const done = later && !row.attention && !thread.snoozedUntil && !thread.inbox?.length && thread.canRevise
          return <div key={row.key} id={rowId(row.key)} role="treeitem"
            className={group ? 'row heading' : 'row thread'}
            data-menu={menu?.rowKey === row.key || undefined} data-later={!!scheduled || undefined}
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
              dragThread(e.dataTransfer, store, row.index!.host, thread.id, thread.name, color(thread, row.index!.status))
              setDrag(row.key)
            }}
            onDragEnd={() => setDrag('')}
            onContextMenu={e => {
              if (!thread) return
              e.preventDefault()
              activate(item.index)
              context(row, e.clientX, e.clientY)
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
            {(split || later || scheduled) && <div className="row-actions" onClick={e => e.stopPropagation()}>
              {split && <button type="button" tabIndex={-1} className="row-beside"
                title={'在右侧打开 · ' + (mac ? '⌘Enter' : 'Ctrl+Enter')} aria-label={'在右侧打开 ' + row.label}
                onClick={() => { activate(item.index); split() }}>
                <Columns2 size={14} />
              </button>}
              {(later || scheduled) && <button type="button" tabIndex={-1} aria-haspopup="dialog" disabled={!later}
                data-icon={scheduled ? 'clock' : undefined} aria-label="稍后处理"
                title={!scheduled ? '稍后处理' : scheduled === 'forever' ? '调整提醒 · 无限期' : '调整提醒 · ' + new Date(scheduled).toLocaleString()}
                onClick={e => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  activate(item.index)
                  context(row, rect.right - 188, rect.bottom + 4, true)
                }}>
                <Clock3 size={14} />
                {scheduled && <span>{reminderLabel(scheduled, now)}</span>}
              </button>}
              {done && <button type="button" className="row-done" tabIndex={-1} aria-label="搞定" title="在 Lumi 中归档"
                onClick={() => { activate(item.index); archive(row) }}>
                <Check size={14} /><span>搞定</span>
              </button>}
            </div>}
          </div>
        })}
      </div>
    </div>
    {!!archiveCount && <button className="archive-link" data-kind="archive" title="查看在 Lumi 中归档的会话"
      onClick={() => window.dispatchEvent(new CustomEvent('lumi-search', { detail: 'archive' }))}>
      已搞定<span>{archiveCount}</span><ChevronRight size={14} />
    </button>}
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => {
      setMenu(undefined)
      box.current?.focus({ preventScroll: true })
    }} />}
  </>
}
