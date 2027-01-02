import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { Bell, Check, CheckSquare, ChevronDown, ChevronRight, Clock3, Columns2, Ellipsis, Folder, FolderOpen,
  GitFork, History, Inbox, Layers2, PictureInPicture2, Pin, Plus, Square } from 'lucide-react'
import { useReadingAnchor, useSizes } from '../density'
import { canSnooze, reminderLabel } from '../../shared/reminders'
import { threadRef } from '../../shared/sidebar'
import { filters, type Row, type Entry, type Catalog, type Filter } from '../../shared/catalog'
import type { IndexStore } from '../indexStore'
import { glance } from '../preview/hover'
import { ThreadRow } from './ThreadRow'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { at, type Point } from './Popup'
import type { Panel } from './Organization'
import { eligible, type MultiSelect } from './selection'
import type { useOrganizeDrag } from './useOrganizeDrag'

interface Props {
  store: IndexStore
  mac: boolean
  rows: Row[]
  current?: string
  projects?: Catalog['projects']
  filter: Filter
  clearFilter(): void
  // The pointer is over the list. Rows must not trade places under it.
  held: boolean
  still(on: boolean): void
  start(row: Row): void
  opened: Set<string>
  view: string
  now: number
  toggle(row: Row): void
  show(panel: Panel): void
  multi: MultiSelect
  drag: ReturnType<typeof useOrganizeDrag>
}

const rowId = (key: string) => 'row-' + encodeURIComponent(key)
const idOf = (entry: Entry) => threadRef(entry.index, entry.thread)
const icons = { pinned: Pin, snoozed: Clock3, attention: Inbox, recent: History, group: Layers2 }
function Heading({ row, menu, start }: { row: Row, menu(point: Point): void, start(): void }) {
  const Icon = row.kind === 'project' ? row.expanded ? FolderOpen : Folder : icons[row.kind as keyof typeof icons]
  const project = row.project
  const shortcut = project && !row.count
  const title = [project?.cwd || row.label, shortcut && '在此项目新建', row.latest && '最新 · ' + row.latest.label,
    row.working && row.working + ' 个进行中', row.unread && '有未读消息'].filter(Boolean).join('\n')
  const tone = project && [...project.cwd].reduce((h, char) => (31 * h + char.charCodeAt(0)) | 0, 0)
  return <>
    <span className="section-icon" data-tone={tone !== undefined ? Math.abs(tone) % 5 : undefined}>
      {Icon && <Icon size={16} />}
    </span>
    <span className="name" title={title}>{row.label}</span>
    {project?.detail && <small className="remote-label" title={project.cwd}>{project.detail}</small>}
    {project?.index.host && <small className="remote-label">{project.index.host}</small>}
    {project?.pinned && <Pin size={11} className="project-pin" aria-label="已置顶" />}
    {!shortcut && <span className={row.kind === 'attention' ? 'badge' : 'section-count'}>{row.count ?? ''}</span>}
    {row.latest && <span className="folded-detail" data-unread={row.unread || undefined}
      title={title}>{row.working ? row.working + ' 进行中' : row.latest.label}</span>}
    {(project || row.group) && <button className="section-menu" tabIndex={-1}
      title={project ? '项目操作' : '任务组操作'} aria-label={row.label + (project ? ' 项目操作' : ' 任务组操作')}
      onClick={e => { e.stopPropagation(); menu(at(e.currentTarget)) }}>
      <Ellipsis size={15} />
    </button>}
    {project && !shortcut && <button className="section-add" tabIndex={-1} title="在此项目新建" aria-label={'在 ' + row.label + ' 新建会话'}
      onClick={e => { e.stopPropagation(); start() }}>
      <Plus size={15} />
    </button>}
    {shortcut ? <Plus size={14} className="disclosure" aria-label="在此项目新建" /> :
      <ChevronRight size={12} className="disclosure" />}
  </>
}

function float(item: Entry) {
  glance.hide()
  window.dispatchEvent(new CustomEvent('lumi-float', { detail: idOf(item) }))
}

export function SidebarList({ store, mac, rows, current, opened, view, now, toggle, show, multi, drag, projects, filter, clearFilter, held, still, start: startIn }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [cursor, setCursor] = useState<{ key: string, parent?: string }>()
  const [menu, setMenu] = useState<MenuState>()
  const here = cursor && rows.findIndex(r => r.key === cursor.key)
  const position = here !== undefined && here >= 0 ? here :
    Math.max(0, rows.findIndex(r => r.key === (cursor?.parent ?? current)))
  const active = rows[position]
  const size = useSizes().row
  const gap = (row: Row, i: number) => i > 0 && row.level === 1 && !row.item ? 14 : 0
  const list = useVirtualizer({
    count: rows.length, getScrollElement: () => box.current,
    getItemKey: useCallback(i => rows[i].key, [rows]),
    estimateSize: useCallback(i => rows[i].kind === 'request' ? 60 : size + gap(rows[i], i), [rows, size]),
    overscan: 18, scrollEndThreshold: 0,
    rangeExtractor(range) {
      const items = defaultRangeExtractor(range)
      const source = drag.drag ? rows.findIndex(r => r.key === drag.drag) : -1
      if (source >= 0 && !items.includes(source)) items.push(source)
      return items
    },
  })
  useReadingAnchor(list)
  const visible = list.getVirtualItems()
  useLayoutEffect(() => {
    setCursor(undefined)
    if (box.current) box.current.scrollTop = 0
  }, [view])

  // Something new above the row under the pointer must not push it away.
  // Scroll along with it, and back once the pointer leaves.
  const under = useRef<{ key: string, parent?: string, start: number }>(undefined)
  const pushed = useRef(0), silent = useRef(false)
  useLayoutEffect(() => {
    const el = box.current!, row = under.current
    if (!held || !row) return
    const i = rows.findIndex(r => r.key === row.key || r.key === 'gone:' + row.key)
    const start = list.measurementsCache[i]?.start
    if (start === undefined) return
    const by = start - row.start
    row.start = start
    if (!by || rows[i].parent !== row.parent) return
    pushed.current += by
    silent.current = true
    const space = el.querySelector<HTMLElement>('.rows')!
    space.style.minHeight = el.scrollTop + by + el.clientHeight + 'px'
    el.scrollTop += by
  }, [rows, held])
  useEffect(() => {
    if (held) return
    const el = box.current!, by = pushed.current
    under.current = undefined
    pushed.current = 0
    const settle = () => { el.querySelector<HTMLElement>('.rows')!.style.minHeight = '' }
    if (!by || el.scrollTop <= 0) return settle()
    el.scrollTo({ top: el.scrollTop - by, behavior: 'smooth' })
    el.addEventListener('scrollend', settle, { once: true })
    return () => el.removeEventListener('scrollend', settle)
  }, [held])
  useEffect(() => {
    // No pointer events arrive during a drag, not even the last one.
    const release = () => still(false)
    document.addEventListener('dragend', release)
    document.addEventListener('drop', release)
    return () => {
      document.removeEventListener('dragend', release)
      document.removeEventListener('drop', release)
    }
  }, [])
  const waiting = rows[0]?.kind === 'attention' ? rows[0].count! : 0
  const above = waiting > 0 && (list.range?.startIndex ?? 0) > rows.findLastIndex(r => r.parent === 'attention')

  // Space shows the current row, and the arrows carry the card along.
  function look(row: Row) {
    const el = row.item && document.getElementById(rowId(row.key))
    if (el) glance.pin(idOf(row.item!), el)
  }
  useEffect(() => { if (active && glance.getSnapshot()?.pinned) look(active) }, [active?.key])

  function activate(i: number, keepFocus = false) {
    const row = rows[i]
    if (!row) return
    setCursor({ key: row.key, parent: row.parent })
    if (!keepFocus) box.current?.focus({ preventScroll: true })
    list.scrollToIndex(i, { align: 'auto' })
  }
  function archive(row: Row) {
    if (!row.item || row.gone || multi.selected) return
    const { thread: t, index } = row.item
    if (t.archived || index.connection.state !== 'online' || t.snoozedUntil || !t.canRevise || t.inbox?.length) return
    store.archive(idOf(row.item), true)
  }
  function open(row: Row, newPane: boolean, shift = false) {
    if (row.gone) return
    if (shift && row.latest) return float(row.latest)
    if (!row.item) return toggle(row)
    if (multi.selected && row.kind === 'thread') return multi.toggle(row.item, rows, shift)
    if (shift) return float(row.item)
    window.dispatchEvent(new CustomEvent('lumi-open', {
      detail: { ...idOf(row.item), request: row.attention?.request?.id, newPane, type: true },
    }))
  }
  function beside(row: Row) {
    return row.item && !opened.has(row.item.key) && !multi.selected ? () => open(row, true) : undefined
  }
  function context(row: Row, point: Point, page?: MenuState['page']) {
    const item = row.item
    if (row.gone) return
    if (row.group) return show({ page: 'group', group: row.group, point })
    if (row.project) return show({ page: 'project', project: row.project, point })
    if (!item) return
    const selectable = row.kind === 'thread' && eligible(item)
    setMenu({ thread: item.thread, index: item.index, ...point, rowKey: row.key, page, beside: beside(row),
      organize: selectable ? () => show({ page: 'move', point, entries: [item] }) : undefined,
      select: selectable ? () => multi.include([item]) : undefined,
    })
  }

  const key = useEffectEvent((e: KeyboardEvent) => {
    const fromBody = e.target === document.body && (e.key.startsWith('Arrow') || ['Home', 'End'].includes(e.key))
    if (!(fromBody || e.target === box.current) || e.isComposing || !active || box.current?.closest('[inert]')) return
    if (fromBody) box.current?.focus({ preventScroll: true })
    switch (e.key) {
      case 'Home': activate(0); break
      case 'End': activate(rows.length - 1); break
      case 'ArrowDown': activate(position + 1); break
      case 'ArrowUp': activate(position - 1); break
      case 'ArrowLeft':
        if (active.expanded) toggle(active)
        else if (active.parent) activate(rows.findIndex(r => r.key === active.parent))
        break
      case 'ArrowRight':
        if (active.expanded === false) toggle(active)
        else if (rows[position + 1]?.parent === active.key) activate(position + 1)
        break
      case 'Enter': open(active, e.ctrlKey || e.metaKey, e.shiftKey); break
      case ' ':
        if (!active.item || multi.selected) open(active, false, e.shiftKey)
        else if (glance.getSnapshot()?.pinned) glance.hide()
        else look(active)
        break
      case 'Tab': {
        const button = glance.getSnapshot()?.pinned && !e.shiftKey && document.querySelector<HTMLElement>('.glance button')
        if (!button) return
        button.focus()
        break
      }
      case 'a':
        if (!multi.selected || !(e.ctrlKey || e.metaKey)) return
        multi.include(rows.flatMap(r => r.kind === 'thread' && r.item ? [r.item] : []))
        break
      case 'Escape':
        if (!multi.selected) return
        multi.end()
        break
      case 'Delete':
        // A disappearing row falls back to its parent for navigation only.
        // Holding Delete must never archive that parent or the next row.
        if (!e.repeat && active.key === (cursor?.key ?? current)) archive(active)
        break
      case 'F2': {
        const rect = document.getElementById(rowId(active.key))?.getBoundingClientRect()
        const point = rect && { x: rect.left + 36, y: rect.bottom }
        if (!point) break
        if (active.group) show({ page: 'rename', group: active.group, point })
        else if (active.project) show({ page: 'nameProject', project: active.project, point })
        else context(active, point, 'rename')
        break
      }
      case 'ContextMenu':
      case 'F10': {
        if (e.key === 'F10' && !e.shiftKey) return
        const rect = document.getElementById(rowId(active.key))?.getBoundingClientRect()
        if (rect) context(active, { x: rect.left + 36, y: rect.bottom })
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
    <div ref={box} className="tree" role="tree" tabIndex={0} aria-label="会话" aria-multiselectable={!!multi.selected}
      onPointerEnter={() => still(true)} onPointerLeave={() => { if (!drag.drag) still(false) }} onDragEnter={() => still(true)}
      onWheel={() => { pushed.current = 0 }}
      onScroll={() => {
        if (silent.current) silent.current = false
        else if (!glance.getSnapshot()?.pinned) glance.hide()
      }} onBlur={e => { if (e.relatedTarget && !e.relatedTarget.closest('.glance')) glance.hide() }}
      aria-activedescendant={active && visible.some(item => item.index === position) ? rowId(active.key) : undefined}>
      {above && <div className="waiting-above"><button tabIndex={-1} onClick={() => box.current!.scrollTo({ top: 0, behavior: 'smooth' })}>
        <Bell size={12} />{waiting} 个等你处理
      </button></div>}
      <div className="rows" style={{ height: list.getTotalSize() }}>
        {visible.map(({ index: i, start }) => {
          const row = rows[i]
          const { item } = row
          const t = item?.thread
          const project = item && projects && projects.size > 1 && (row.parent === 'recent' || row.parent === 'pinned' || row.parent?.startsWith('group:'))
            ? projects.get(item.project) : undefined
          const connection = item?.index.connection
          const split = !row.attention && beside(row)
          const online = connection?.state === 'online'
          const later = t && online && canSnooze(t)
          const scheduled = row.parent === 'snoozed' && t?.snoozedUntil
          const done = later && !t.inbox?.length && t.canRevise
          const selectable = multi.selected && item && row.kind === 'thread' && eligible(item)
          const checked = multi.selected?.has(row.key)
          return <div key={row.key} id={rowId(row.key)} role="treeitem"
            className={item ? 'row thread' : row.kind === 'more' ? 'row show-more' : 'row heading'}
            data-gone={row.gone && true} data-unread={item?.unread || undefined}
            data-first={row.attention && !rows[i - 1]?.attention || undefined} data-last={row.attention && !rows[i + 1]?.attention || undefined} data-menu={menu?.rowKey === row.key || undefined} data-later={!!scheduled || undefined}
            data-kind={row.kind} data-active={i === position} data-thread={t?.id}
            data-dim={connection?.state === 'reconnecting'} data-current={row.key === current}
            data-selecting={multi.selected && row.kind === 'thread' ? selectable ? 'enabled' : 'disabled' : undefined}
            aria-expanded={row.expanded} aria-level={row.level} aria-description={item?.unread ? '未读' : undefined}
            aria-selected={row.kind === 'thread' ? checked ?? row.key === current : undefined}
            style={{ height: row.kind === 'request' ? 60 : size, transform: 'translateY(' + (start + gap(row, i)) + 'px)' }}
            draggable={!row.gone && !multi.selected && (!!t || !!row.group)}
            onPointerEnter={() => { under.current = { key: row.key, parent: row.parent, start } }}
            {...drag.handlers(row)}
            {...item && !row.gone && !multi.selected && glance.on(idOf(item))}
            onContextMenu={e => {
              e.preventDefault()
              activate(i)
              context(row, { x: e.clientX, y: e.clientY })
            }}
            onMouseDown={e => {
              if (e.shiftKey && !multi.selected && (row.item || row.latest)) e.preventDefault()
            }}
            onClick={e => {
              activate(i, !!(e.shiftKey && !multi.selected && (row.item || row.latest)))
              open(row, e.ctrlKey || e.metaKey, e.shiftKey)
            }}
            onAuxClick={e => { if (e.button === 1 && t) open(row, true) }}>
            {selectable && (checked ? <CheckSquare className="row-check" size={16} /> : <Square className="row-check" size={16} />)}
            {item ? <>
              {row.expanded !== undefined && <button className="family-toggle" tabIndex={-1}
                aria-label={(row.expanded ? '折叠' : '展开') + '分叉'} onClick={e => {
                  e.stopPropagation()
                  activate(i)
                  toggle(row)
                }}><ChevronRight size={13} /></button>}
              {row.level === 3 && <GitFork className="fork-mark" size={12} />}
              <ThreadRow row={row} store={store} now={now} project={project} />
            </> : row.kind === 'more'
              ? <><ChevronDown size={13} />{row.label}</>
              : <Heading row={row} menu={point => context(row, point)} start={() => startIn(row)} />}
            {!multi.selected && item && !row.gone && (row.kind === 'thread' || later) && <div className="row-actions" onClick={e => e.stopPropagation()}>
              <button type="button" tabIndex={-1} className="row-float" title="画中画 · Shift + 点击" aria-label={'画中画 ' + row.label}
                onClick={() => { activate(i, true); float(item!) }}>
                <PictureInPicture2 size={14} />
              </button>
              {split && <button type="button" tabIndex={-1} className="row-beside"
                title={'并排打开 · ' + (mac ? '⌘Enter' : 'Ctrl+Enter')} aria-label={'并排打开 ' + row.label}
                onClick={() => { activate(i); split() }}>
                <Columns2 size={14} />
              </button>}
              {/* The last two stay put from row to row, even when they don't apply. */}
              <button type="button" tabIndex={-1} aria-haspopup="dialog" disabled={!later}
                data-icon={scheduled ? 'clock' : undefined} aria-label="稍后处理"
                title={!scheduled ? later ? '稍后处理' : online ? '请先处理审批' : '机器离线' : scheduled === 'forever' ? '调整提醒 · 无限期' : '调整提醒 · ' + new Date(scheduled).toLocaleString()}
                onClick={e => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  activate(i)
                  context(row, { x: rect.right - 188, y: rect.bottom + 4 }, 'snooze')
                }}>
                <Clock3 size={14} />
                {scheduled && <span>{reminderLabel(scheduled, now)}</span>}
              </button>
              {!scheduled && !row.attention && <button type="button" className="row-done" tabIndex={-1} aria-label="搞定" disabled={!done}
                title={done ? '搞定 · Delete' : !online ? '机器离线' : t?.inbox?.length ? '请先处理审批' : '还在进行，结束后才能搞定'} onClick={() => { activate(i); archive(row) }}>
                <Check size={14} />
              </button>}
            </div>}
          </div>
        })}
      </div>
      {(!rows.length || filter !== 'all' && !rows.some(r =>
        r.kind === 'recent' || r.kind === 'project' || r.kind === 'group' || r.kind === 'pinned' ||
        r.kind === 'thread' && r.parent !== 'snoozed'
      )) && <div className="library-empty">
        {filters[filter].empty}
        {filter !== 'all' && <button onClick={clearFilter}>查看全部</button>}
      </div>}
    </div>
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => {
      setMenu(undefined)
      box.current?.focus({ preventScroll: true })
    }} />}
  </>
}
