import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Archive, ArrowLeft, ArrowRight, Columns2, Copy, MessageSquare, PanelLeft, Pencil, Pin,
  PinOff, Plus, Search, Square, SquareTerminal, X, type LucideIcon } from 'lucide-react'
import { color, hasTerminal, status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Destination } from '../composer/Composer'
import { close, focus, open, type Layout } from '../strip/layout'
import { fuzzy } from '../fuzzy'
import { useRecent } from './recent'
import { catalog, match, type Entry } from './search'
import { useMessages } from './useMessages'
import { MessageList } from './MessageList'
import './commands.css'

type Mode = 'all' | 'split' | 'recent' | 'thread'
interface Props {
  store: IndexStore
  machines: MachineIndex[]
  mac: boolean
  layout: Layout
  setLayout: Dispatch<SetStateAction<Layout>>
  toggle(): void
  compose(text?: string, split?: boolean): void
  destination?: Destination
}
interface Action {
  name: string
  icon: LucideIcon
  shortcut?: string
  run(): void
}
interface Result {
  group: string
  name: string
  icon?: LucideIcon
  shortcut?: string
  entry?: Entry
  detail?: string
  run(split: boolean, tab: boolean): void
}

export function CommandBar({ store, machines, mac, layout, setLayout, compose, toggle, destination }: Props) {
  const { panes, focused } = layout
  const selected = panes[focused], { host } = selected
  const machine = machines.find(m => m.host === host)!
  const t = selected.thread && machine.threads.get(selected.thread)
  const recent = useRecent(store, machines[0].connection.state === 'online', selected)
  const items = useMemo(() => catalog(machines, recent), [machines, recent])
  // Activity can fill an empty search, but Ctrl+Tab only cycles visited threads.
  const visited = items.latest.filter(item => item.rank)
  const [panel, setPanel] = useState<{ mode: Mode }>()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const moveFocus = useRef(false)
  function focusPane() { moveFocus.current = true }
  useLayoutEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    const pane = document.querySelector<HTMLElement>('.pane[data-focused=true]')
    const input = pane?.querySelector<HTMLElement>('.xterm-helper-textarea, .cm-content')
    const target = input ?? pane
    target?.focus({ preventScroll: true })
  }, [layout])
  const mode = panel?.mode, split = mode === 'split'
  const mod = mac ? '⌘' : 'Ctrl+'
  const q = query.trim().toLowerCase()
  const scoped = mode === 'thread'
  const messages = useMessages(store.bridge, machines, mode && mode !== 'recent' ? query.trim() : '', scoped ? selected : undefined)

  function show(mode: Mode, reverse = false) {
    const n = visited.length
    if (mode === 'recent' && !n) return
    setQuery('')
    setCursor(mode !== 'recent' ? 0 : reverse ? n - 1 : selected.thread ? 1 % n : 0)
    setPanel({ mode })
  }
  function dismiss() {
    dialog.current?.close()
    setPanel(undefined)
  }
  function go(i: number) {
    setLayout(current => focus(current, i))
    focusPane()
  }
  function openThread(entry: Entry, right: boolean) {
    const { thread, index, request } = entry
    window.dispatchEvent(new CustomEvent('lumi-open', {
      detail: { host: index.host, thread: thread.id, request, newPane: right },
    }))
    if (!request) focusPane()
  }
  const actions: Action[] = [
    { name: '新建线程', icon: Plus, shortcut: mod + 'N', run: () => compose() },
  ]
  if (panes.length > 1 || selected.thread) actions.push({
    name: '关闭窗格', icon: X, shortcut: mod + 'W',
    run() { setLayout(current => close(current, current.focused)); focusPane() },
  })
  actions.push(
    { name: '在右边分屏', icon: Columns2, shortcut: mod + '\\', run: () => show('split') },
    { name: '切换侧边栏', icon: PanelLeft, shortcut: mod + 'S', run: toggle },
  )
  if (focused > 0) actions.push({ name: '聚焦左窗格', icon: ArrowLeft, shortcut: mod + 'Alt+←', run: () => go(focused - 1) })
  if (focused + 1 < panes.length) actions.push({
    name: '聚焦右窗格', icon: ArrowRight, shortcut: mod + 'Alt+→', run: () => go(focused + 1),
  })
  if (t) {
    const thread = t.id, online = machine.connection.state === 'online'
    actions.push({ name: '在当前线程中搜索', icon: Search, shortcut: mod + 'F', run: () => show('thread') })
    if (online && t.state === 'running' && t.turn > 0) actions.push({
      name: '打断当前回合', icon: Square, shortcut: mod + '.',
      run: () => store.bridge.command(host, 'thread.interrupt', { thread, turn: t.turn }).catch(fail),
    })
    if (online && t.state !== 'stopped') actions.push({
      name: '停止线程', icon: Square, run: () => store.send({ host, thread, op: 'thread.stop' }),
    })
    if (hasTerminal(t, machine.status) && (t.state !== 'stopped' || selected.view === 'terminal')) actions.push({
      name: selected.view === 'terminal' ? '切换到对话视图' : '切换到终端视图',
      icon: selected.view === 'terminal' ? MessageSquare : SquareTerminal, shortcut: 'Ctrl+`',
      run() {
        const view = selected.view === 'terminal' ? 'chat' : 'terminal'
        window.dispatchEvent(new CustomEvent('lumi-open', { detail: { host, thread, view } }))
        focusPane()
      },
    })
    if (online) actions.push(
      { name: '改名', icon: Pencil, run: () => window.dispatchEvent(new Event('lumi-rename')) },
      { name: t.pinned ? '取消置顶' : '置顶', icon: t.pinned ? PinOff : Pin, run: () => store.pin(host, thread, !t.pinned) },
      { name: t.archived ? '取消归档' : '归档', icon: Archive,
        run: () => store.send({ host, thread, op: 'thread.archive', archived: !t.archived }) },
    )
    actions.push({ name: '复制 ID', icon: Copy, run: () => navigator.clipboard.writeText(thread).catch(fail) })
  }
  function fail(e: Error) {
    window.dispatchEvent(new CustomEvent('lumi-error', { detail: e.message }))
  }
  const rows: Result[] = []
  function entries(group: string, list: Entry[]) {
    for (const entry of list) {
      if (rows.length === 50) break
      rows.push({ group, name: entry.name, entry, run: right => openThread(entry, right) })
    }
  }
  if (mode === 'recent') entries('最近线程', visited)
  else if (mode && !scoped) {
    if (q) {
      const dest = machines.find(m => m.host === (destination?.host ?? ''))
      const instance = dest?.status?.instances.find(i => i.id === (destination?.instance || dest.status?.default))
      const cwd = destination?.cwd
      rows.push({
        group: '', icon: Plus, name: '新建线程：' + query,
        detail: [destination?.host || '本机', instance?.name || instance?.id || '选择实例', cwd || '选择目录'].join(' · '),
        async run(right, tab) {
          if (tab || !cwd || !instance || dest?.connection.state !== 'online') return compose(query, right)
          try {
            const thread = await store.bridge.command<string>(dest.host, 'thread.create', {
              harness: instance.id, cwd, ...destination.settings, parts: [{ kind: 'text', text: query }],
            })
            setLayout(current => open(current, { host: dest.host, thread }, right))
            focusPane()
          } catch (e) { fail(e as Error) }
        },
      })
    }
    if (!q) entries('最近线程', items.latest)
    if (!split) entries('等你处理', match(items.inbox, q))
    for (const action of actions) {
      if (rows.length === 50 || split && action !== actions[0] || !fuzzy(action.name, q)) continue
      rows.push({ ...action, group: '命令', shortcut: action.shortcut ?? '↵',
        run: split ? () => compose(undefined, true) : action.run })
    }
    if (q) entries('线程', match(items.threads, q))
  }
  const count = rows.length + messages.hits.length
  const active = Math.min(cursor, count - 1)
  function execute(right = false, tab = false, i = active) {
    const hit = messages.hits[i - rows.length]
    if (hit) {
      const { host, thread, seq, message } = hit
      dismiss()
      window.dispatchEvent(new CustomEvent('lumi-open', {
        detail: { host, thread, seq, message, terms: query.trim().split(/\s+/), newPane: !scoped && (split || right) },
      }))
      focusPane()
      return
    }
    const row = rows[i]
    if (!row) return
    dismiss()
    row.run(split || right, tab)
  }
  useLayoutEffect(() => {
    if (!panel) return
    dialog.current!.showModal()
    input.current?.focus()
  }, [panel])
  useLayoutEffect(() => {
    if (!panel) return
    if (active === 0) dialog.current?.querySelector('.command-results')?.scrollTo(0, 0)
    else dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [panel, active, query])

  const key = useEffectEvent((e: KeyboardEvent) => {
    if (composing.current || e.isComposing || e.keyCode === 229) return
    const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
    const cycle = e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab'
    const stop = () => { e.preventDefault(); e.stopPropagation() }
    if (dialog.current?.open) {
      if (e.key === 'Escape') { stop(); dismiss() }
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || mode === 'recent' && cycle) {
        stop()
        const step = e.key === 'ArrowUp' || cycle && e.shiftKey ? -1 : 1
        if (count) setCursor((active + step + count) % count)
      } else if (e.key === 'Enter') { stop(); if (!e.repeat) execute(primary) }
      else if (e.key === 'Tab') {
        stop()
        if (q && !scoped && !e.shiftKey && !cycle) execute(false, true, 0)
      }
      return
    }
    if (document.querySelector('dialog[open]')) return
    if (cycle) { stop(); show('recent', e.shiftKey); return }
    if (e.shiftKey) return
    const terminal = (e.target as Element)?.closest?.('.xterm')
    const k = e.key.toUpperCase()
    if (primary && !e.altKey && /^[1-9]$/.test(k)) {
      stop()
      if (k === '9' || +k <= panes.length) go(k === '9' ? panes.length - 1 : +k - 1)
      return
    }
    if (primary && !e.altKey && k === 'K') { stop(); if (!e.repeat) show('all'); return }
    let shortcut = ''
    if (e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'Backquote' || k === '`')) shortcut = 'Ctrl+`'
    else if (primary && e.altKey && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
      shortcut = mod + 'Alt+' + (e.key === 'ArrowLeft' ? '←' : '→')
    } else if (primary && !e.altKey && ['N', 'S', 'W', 'F', '\\', '.'].includes(k)) {
      if (k === 'F' && (!t || terminal || selected.view === 'terminal')) return
      if (terminal && !mac && (k === 'W' || k === 'S')) return
      shortcut = mod + k
    }
    if (!shortcut) return
    stop()
    if (!e.repeat || e.altKey) actions.find(a => a.shortcut === shortcut)?.run()
  })
  const release = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === 'Control' && dialog.current?.open && mode === 'recent' && !composing.current && !e.isComposing) execute()
  })
  const search = useEffectEvent(() => show('all'))
  const blur = useEffectEvent(() => {
    composing.current = false
    if (mode === 'recent') dismiss()
  })
  useEffect(() => {
    const events = new AbortController()
    const options = { capture: true, signal: events.signal }
    window.addEventListener('lumi-search', search, options)
    window.addEventListener('keydown', key, options)
    window.addEventListener('keyup', release, options)
    window.addEventListener('compositionstart', () => { composing.current = true }, options)
    window.addEventListener('compositionend', () => { composing.current = false }, options)
    window.addEventListener('blur', blur, { signal: events.signal })
    return () => events.abort()
  }, [])

  const label = mode === 'recent' ? '最近线程' : split ? '在右边分屏'
    : scoped && t ? '在「' + (t.name || t.id) + '」中搜索消息…' : '搜索或新建…'
  return <dialog className="command-bar" ref={dialog} data-mode={mode} aria-label={label}
    onCancel={e => { e.preventDefault(); if (!composing.current) dismiss() }}
    onPointerDown={e => { if (e.target === dialog.current) dismiss() }}>
    {panel && <>
      {mode !== 'recent' && <label className="command-input">
        {split ? <Columns2 size={18} /> : <Search size={18} />}
        <input ref={input} role="combobox" aria-label={label} placeholder={label} autoComplete="off"
          aria-expanded="true" aria-controls="commands" aria-activedescendant={active >= 0 ? 'command-' + active : undefined}
          value={query} onChange={e => { setQuery(e.target.value); setCursor(0) }} />
      </label>}
      <div className="command-results" id="commands" role="listbox" aria-label={label}>
        {rows.map(({ name, group, entry, detail, shortcut, icon: Icon }, i) => {
          const summary = entry?.thread
          const state = entry && (entry.index.connection.state === 'online'
            ? status(entry.thread, Date.now()).text || '空闲' : '状态未知')
          return <div key={i}>
            {group && rows[i - 1]?.group !== group && <div className="command-group">{group}</div>}
            <div role="option" aria-selected={active === i} id={'command-' + i} data-thread={summary?.id}
              onPointerMove={e => { if (e.movementX || e.movementY) setCursor(i) }}
              onMouseDown={e => e.preventDefault()} onClick={e => execute(mac ? e.metaKey : e.ctrlKey, false, i)}>
              {Icon ? <Icon /> : <span className="dot" style={{ background: color(summary, entry?.index.status) }} />}
              <span className="command-name">{name}</span>
              {entry?.title && <span className="command-request">{entry.title}</span>}
              {shortcut ? <kbd>{shortcut}</kbd> : <small title={detail}>{detail || entry?.machine + ' · ' + state}</small>}
            </div>
          </div>
        })}
        {q && mode !== 'recent' && <>
          <div className="command-group">消息</div>
          {messages.hits.length > 0 && <MessageList messages={messages} machines={machines} query={query}
            offset={rows.length} active={active} move={setCursor} open={(i, e) => execute(mac ? e.metaKey : e.ctrlKey, false, i)} />}
          {messages.notices.map((notice, i) => <div key={i} className="command-notice">{notice}</div>)}
        </>}
      </div>
    </>}
  </dialog>
}
