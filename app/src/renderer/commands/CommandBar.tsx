import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Archive, ArrowLeft, ArrowRight, Columns2, Copy, Cpu, Folder, Gauge, GitFork, MessageSquarePlus, PanelLeft, Pencil, Pin,
  ChevronRight, Shield, TextCursorInput,
  PinOff, Plus, Search, Settings, Square, X, type LucideIcon } from 'lucide-react'
import { actionKey, commandKey, commandKeys } from '../../shared/shortcuts'
import { color, harnessName, status, threadRef, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { destinationIndex, type Destination } from '../composer/drafts'
import { close, focus, open, type Layout } from '../strip/layout'
import { fuzzy } from '../fuzzy'
import { useRecent } from './recent'
import { archiveCatalog, catalog, match, type Entry } from './search'
import { useMessages } from './useMessages'
import { reminderLabel, snoozed } from '../../shared/reminders'
import { useReminderClock } from '../useReminderClock'
import { MessageList, WindowedOptions } from './MessageList'
import { ArchiveResults } from './ArchiveResults'
import { usePreviewLimit, visibleSelection } from './listbox'
import './commands.css'

type Mode = 'all' | 'split' | 'recent' | 'thread' | 'archive'
interface Props {
  store: IndexStore
  machines: MachineIndex[]
  mac: boolean
  layout: Layout
  setLayout: Dispatch<SetStateAction<Layout>>
  settings(): void
  toggle(): void
  compose(text?: string, split?: boolean): void
  destination?: Destination
}
interface Action {
  name: string
  icon: LucideIcon
  alias?: string
  deliberate?: boolean
  run(): void
}
type Group = '线程' | '等你处理'
interface Result {
  group: string
  name: string
  icon?: LucideIcon
  shortcut?: string
  entry?: Entry
  deliberate?: boolean
  expand?: Group
  run?(split: boolean): void
}

export function CommandBar({ store, machines, mac, layout, setLayout, compose, toggle, settings, destination }: Props) {
  const { panes, focused } = layout
  const selected = panes[focused], { host } = selected
  const machine = machines.find(m => m.host === host)!
  const t = selected.thread && machine.threads.get(selected.thread)
  const recent = useRecent(store, machines[0].connection.state === 'online', selected)
  const [panel, setPanel] = useState<{ mode: Mode }>()
  const mode = panel?.mode, split = mode === 'split'
  const scoped = mode === 'thread', archive = mode === 'archive'
  const now = useReminderClock(panel && machines)
  const items = useMemo(() => catalog(mode && !archive && !scoped ? machines : [], recent, now),
    [machines, recent, mode, now])
  const visited = items.latest.filter(item => item.rank)
  const [group, setGroup] = useState<Group>()
  const [query, setQuery] = useState('')
  const [preedit, setPreedit] = useState(false)
  const [cursor, setCursor] = useState<number>()
  const arrowTarget = useRef<number>(undefined)
  const [waiting, setWaiting] = useState<{ query: string, right: boolean }>()
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const moveFocus = useRef<'read' | 'edit'>(undefined)
  function focusPane(intent: 'read' | 'edit' = 'edit') { moveFocus.current = intent }
  useLayoutEffect(() => {
    if (!moveFocus.current) return
    const selector = moveFocus.current === 'read' ? '.transcript' : '.cm-content'
    moveFocus.current = undefined
    const pane = document.querySelector<HTMLElement>('.pane[data-focused=true]')
    const target = pane?.querySelector<HTMLElement>(selector) ?? pane
    target?.focus({ preventScroll: true })
  }, [layout, panel])
  const q = query.trim().toLowerCase()
  const messages = useMessages(store.bridge, machines, mode && mode !== 'recent' && !archive && !preedit ? query.trim() : '', scoped ? selected : undefined)

  function show(mode: Mode, reverse = false) {
    let initial: number | undefined
    if (mode === 'recent') {
      const now = Date.now()
      const list = recent.filter(a => {
        const t = a.thread && machines.find(m => m.host === a.host)?.threads.get(a.thread)
        return t && !t.archived && !snoozed(t, now)
      }).slice(0, 8)
      if (!list.length) return
      const current = list[0].thread === selected.thread && list[0].host === selected.host
      initial = reverse ? list.length - 1 : current ? 1 % list.length : 0
    }
    setQuery('')
    arrowTarget.current = undefined
    setPreedit(false)
    setWaiting(undefined)
    setGroup(undefined)
    setCursor(initial)
    setPanel({ mode })
  }
  function dismiss() {
    dialog.current?.close()
    setPanel(undefined)
    setWaiting(undefined)
  }
  function go(i: number) {
    setLayout(current => focus(current, i))
    focusPane()
  }
  function openThread(entry: Pick<Entry, 'index' | 'thread' | 'request'>, right: boolean) {
    const { thread, index, request } = entry
    window.dispatchEvent(new CustomEvent('lumi-open', {
      detail: { host: index.host, thread: thread.id, request, newPane: right },
    }))
    if (!request) focusPane(mode === 'recent' ? 'edit' : 'read')
  }
  const picker = (field: 'cwd' | 'effort' | 'model' | 'permission') => () =>
    window.dispatchEvent(new CustomEvent('lumi-setting', { detail: field }))
  const actions: Action[] = [
    { name: '新建线程', icon: Plus, run: () => compose() },
  ]
  if (panes.length > 1 || selected.thread) actions.push({
    name: '关闭窗格', icon: X, deliberate: true,
    run() { setLayout(current => close(current, current.focused)); focusPane() },
  })
  actions.push(
    { name: '在右边分屏', icon: Columns2, run: () => show('split') },
    { name: '切换侧边栏', icon: PanelLeft, run: toggle },
    { name: '查看已搞定', alias: '查看归档', icon: Archive, run: () => show('archive') },
    { name: '设置', icon: Settings, run: settings },
  )
  if (!t || !t.nativeAgent && t.state !== 'stopped') {
    actions.push(
      { name: '聚焦输入框', icon: TextCursorInput, run: () => document.querySelector<HTMLElement>('.pane[data-focused=true] .cm-content')?.focus({ preventScroll: true }) },
      { name: '切换模型', icon: Cpu, run: picker('model') },
      { name: '切换推理强度', icon: Gauge, run: picker('effort') },
      { name: '切换权限', icon: Shield, run: picker('permission') },
    )
    if (!t) actions.push({ name: '选择工作目录', icon: Folder, run: picker('cwd') })
  }
  if (focused > 0) actions.push({ name: '聚焦左窗格', icon: ArrowLeft, run: () => go(focused - 1) })
  if (focused + 1 < panes.length) actions.push({
    name: '聚焦右窗格', icon: ArrowRight, run: () => go(focused + 1),
  })
  if (t) {
    const thread = t.id, online = machine.connection.state === 'online'
    actions.push({ name: '在当前线程中搜索', icon: Search, run: () => show('thread') })
    if (online && !t.nativeAgent) actions.push({
      name: '新建侧聊', icon: MessageSquarePlus, run: () => store.fork(threadRef(machine, t), undefined, 'side'),
    })
    if (online && t.canFork) actions.push({
      name: '从上个完整回合分叉', icon: GitFork, run: () => store.fork(threadRef(machine, t)),
    })
    if (online && !t.nativeAgent && t.state === 'running' && t.turn > 0) actions.push({
      name: '打断当前回合', icon: Square, deliberate: true,
      run: () => store.bridge.command(host, 'thread.interrupt', { thread, turn: t.turn }).catch(fail),
    })
    if (online && !t.nativeAgent && t.state !== 'stopped') actions.push({
      name: '停止线程', icon: Square, deliberate: true, run: () => store.send({ host, thread, op: 'thread.stop' }),
    })
    if (online) actions.push(
      { name: '改名', icon: Pencil, run: () => window.dispatchEvent(new Event('lumi-rename')) },
      { name: t.pinned ? '取消置顶' : '置顶', deliberate: true, icon: t.pinned ? PinOff : Pin, run: () => store.pin(threadRef(machine, t), !t.pinned) },
      { name: t.archived ? '取消归档' : '归档', icon: Archive, deliberate: true,
        run: () => store.archive(threadRef(machine, t), !t.archived) },
    )
    actions.push({ name: '复制 ID', icon: Copy, deliberate: true, run: () => navigator.clipboard.writeText(thread).catch(fail) })
  }
  function fail(e: Error) {
    window.dispatchEvent(new CustomEvent('lumi-error', { detail: e.message }))
  }
  const getArchive = useMemo(archiveCatalog, [archive])
  const done = archive ? getArchive(machines) : []
  const archived = useMemo(() => archive ? match(done, q) : undefined, [archive, done, q])
  const matches = useMemo(() => ({
    '线程': q && !scoped && !archive ? match(items.threads, q) : [],
    '等你处理': !archive && !split && !scoped ? match(items.inbox, q) : [],
  }), [q, items, scoped, split, archive])
  const expanded = archived ?? (group && matches[group])
  const limit = usePreviewLimit()
  const rows: Result[] = []
  function entries(group: string, list: Entry[]) {
    for (const entry of list) rows.push({ group, name: entry.name, entry })
  }
  function preview(group: Group) {
    const list = matches[group]
    if (list.length <= limit + 1) return entries(group, list)
    // A broad path or machine match should leave room for actual messages.
    entries(group, list.slice(0, limit))
    rows.push({ group, expand: group, name: '查看全部 ' + list.length + (group === '线程' ? ' 个线程' : ' 条待办') })
  }
  if (mode === 'recent') entries('最近线程', visited)
  else if (mode && !scoped && !expanded) {
    if (!q) entries('最近线程', items.latest)
    if (!split) preview('等你处理')
    if (q) preview('线程')
    for (const action of actions) {
      if (split && action !== actions[0]) continue
      if (!fuzzy(action.name, q) && (!action.alias || !fuzzy(action.alias, q))) continue
      rows.push({ ...action, group: '命令', shortcut: actionKey(action.name, mac),
        run: split ? () => compose(undefined, true) : action.run })
    }
  }

  // Search never starts a paid turn. Keep sending out of the selection
  // model altogether, including while the first page is still in flight.
  const canCreate = !!q && !!mode && !scoped && !archive && mode !== 'recent'
  const dest = canCreate && destination ? destinationIndex(machines, destination) : undefined
  const instance = dest?.status?.instances.find(i => i.id === (destination?.instance || dest.status?.default))
  const cwd = destination?.cwd || dest?.connection.machine?.home
  const ready = !!(cwd && instance && destination?.machine && dest?.connection.state === 'online')
  const destinationName = dest ? [dest.host || '本机', instance ? instance.name || harnessName(instance.id) : '选择实例',
    cwd || '选择目录'].join(' · ') : '选择目标机器'
  function draft(right = false) {
    dismiss()
    compose(query, split || right)
  }
  async function create(right: boolean) {
    if (!cwd || !instance || !destination?.machine || dest?.connection.state !== 'online') return
    dismiss()
    try {
      const thread = await store.bridge.command<string>(dest.host, 'thread.create', {
        harness: instance.id, cwd, ...destination.settings, parts: [{ kind: 'text', text: query }],
      }, { machine: destination.machine })
      setLayout(current => open(current, { host: dest.host, thread }, split || right))
      focusPane()
    } catch (e) {
      // An unconfirmed command may already have created a remote thread.
      if (!(e as { uncertain?: boolean }).uncertain) compose(query, split || right)
      fail(e as Error)
    }
  }
  function changeGroup(next?: Group) {
    arrowTarget.current = undefined
    setWaiting(undefined)
    setCursor(undefined)
    setGroup(next)
    input.current?.focus()
  }
  const count = expanded?.length ?? rows.length + messages.hits.length
  const first = q && rows[0]?.deliberate ? messages.hits.length ? rows.length : -1 : 0
  const active = Math.min(cursor ?? first, count - 1)
  // Preserve every press while another page is in flight. The highlight
  // stops at the last available hit until the requested row arrives.
  const paging = !expanded && messages.hits.length > 0 && (messages.pending || !!messages.more)
  const catchingUp = paging && cursor !== undefined && cursor >= count
  function move(i: number, arrow = false) {
    arrowTarget.current = arrow ? i : undefined
    setWaiting(undefined)
    setCursor(i)
  }
  function scrollManually() {
    arrowTarget.current = undefined
    setWaiting(undefined)
  }
  function execute(right = false, i = active) {
    if (expanded) {
      if (!expanded[i]) return
      dismiss()
      openThread(expanded[i], split || right)
      return
    }
    const hit = messages.hits[i - rows.length]
    if (hit) {
      const { host, thread: source, seq, message } = hit
      const thread = scoped ? selected.thread : source
      dismiss()
      window.dispatchEvent(new CustomEvent('lumi-open', {
        detail: { host, thread, source, seq, message, terms: query.trim().split(/\s+/), newPane: !scoped && (split || right) },
      }))
      focusPane('read')
      return
    }
    const row = rows[i]
    if (!row) {
      if (messages.pending) setWaiting({ query, right })
      return
    }
    if (row.expand) return changeGroup(row.expand)
    dismiss()
    if (row.entry) openThread(row.entry, split || right)
    else row.run?.(split || right)
  }
  function confirm(right: boolean) {
    if (catchingUp) return setWaiting({ query, right })
    // Arrow navigation has an explicit target even in the frame before
    // the virtualizer mounts that row. Wheel and pointer input revoke it.
    if (active >= 0 && active !== arrowTarget.current && dialog.current) {
      const visible = visibleSelection(dialog.current, active)
      if (visible !== active) {
        if (visible !== undefined) move(visible)
        return
      }
    }
    execute(right)
  }
  const resume = useEffectEvent((right: boolean) => execute(right))
  useEffect(() => {
    if (!waiting || waiting.query !== query || messages.pending || catchingUp) return
    setWaiting(undefined)
    if (document.activeElement === input.current) resume(waiting.right)
  }, [waiting, query, messages.pending, catchingUp])
  useLayoutEffect(() => {
    if (!panel) return
    dialog.current!.showModal()
    input.current?.focus()
  }, [panel])
  useLayoutEffect(() => {
    if (!panel) return
    if (active === 0) dialog.current?.querySelector('.command-results')?.scrollTo(0, 0)
    else dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [panel, active, query, group])

  const key = useEffectEvent((e: KeyboardEvent) => {
    if (composing.current || e.isComposing || e.keyCode === 229) return
    const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
    const cycle = e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab'
    const stop = () => { e.preventDefault(); e.stopPropagation() }
    if (dialog.current?.open) {
      if (e.key === 'Escape') { stop(); if (group) changeGroup(); else dismiss() }
      else if (e.target instanceof HTMLButtonElement) return
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || mode === 'recent' && cycle) {
        stop()
        setWaiting(undefined)
        const step = e.key === 'ArrowUp' || cycle && e.shiftKey ? -1 : 1
        if (catchingUp) move(cursor + step, true)
        else if (paging && step > 0 && active === count - 1) move(count, true)
        else if (count) move(active < 0 ? (step > 0 ? 0 : count - 1) : (active + step + count) % count, true)
      } else if (e.key === 'Enter') { stop(); if (!e.repeat) confirm(primary) }
      else if (e.key === 'Tab' && !e.shiftKey && !cycle && canCreate) { stop(); draft() }
      return
    }
    if (document.querySelector('dialog[open]')) return
    if (cycle) { stop(); show('recent', e.shiftKey); return }
    const k = e.key.toUpperCase()
    if (primary && !e.shiftKey && !e.altKey && /^[1-9]$/.test(k)) {
      stop()
      if (k === '9' || +k <= panes.length) go(k === '9' ? panes.length - 1 : +k - 1)
      return
    }
    if (primary && !e.shiftKey && !e.altKey && k === 'K') { stop(); if (!e.repeat) show('all'); return }
    const shortcut = commandKey(e, mac)
    if (!shortcut) return
    const action = actions.find(a => commandKeys[a.name as keyof typeof commandKeys] === shortcut)
    if (!action) return
    stop()
    if (!e.repeat || e.altKey) action.run()
  })
  const release = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === 'Control' && dialog.current?.open && mode === 'recent' && !composing.current && !e.isComposing) execute()
  })
  const search = useEffectEvent((e: Event) => show((e as CustomEvent).detail === 'archive' ? 'archive' : 'all'))
  const blur = useEffectEvent(() => {
    composing.current = false
    setPreedit(false)
    setWaiting(undefined)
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

  function option({ name, entry, shortcut, icon: Icon, expand }: Omit<Result, 'group'>, i: number) {
    const summary = entry?.thread
    const state = entry && (entry.index.connection.state !== 'online' ? '状态未知'
      : entry.thread.archived ? '已归档' : snoozed(entry.thread, now) ? '稍后 · ' + reminderLabel(entry.thread.snoozedUntil!, now)
      : status(entry.thread, now).text || '空闲')
    return <div role="option" className={expand && 'command-more'} aria-selected={active === i} id={'command-' + i}
      data-thread={summary?.id} onPointerMove={e => { if (e.movementX || e.movementY) move(i) }}
      onMouseDown={e => e.preventDefault()} onClick={e => execute(mac ? e.metaKey : e.ctrlKey, i)}>
      {expand ? <ChevronRight size={14} /> : Icon ? <Icon /> : <span className="dot" style={{ background: color(summary, entry?.index.status) }} />}
      <span className="command-name">{name}</span>
      {entry?.title && <span className="command-request">{entry.title}</span>}
      {shortcut ? <kbd>{shortcut}</kbd> : entry && <small>{entry.machine} · {state}</small>}
    </div>
  }
  const label = archive ? '已搞定' : mode === 'recent' ? '最近线程' : split ? '在右边分屏'
    : scoped && t ? '在「' + (t.name || t.id) + '」中搜索消息…' : '搜索或新建…'
  return <dialog className="command-bar" ref={dialog} data-mode={mode} aria-label={label}
    onCancel={e => { e.preventDefault(); if (!composing.current) dismiss() }}
    onPointerDown={e => { if (e.target === dialog.current) dismiss() }}>
    {panel && <>
      {mode !== 'recent' && <div className="command-input">
        {archive ? <><Archive size={18} /><span className="command-scope">已搞定 · {done.length}</span></>
          : group ? <button title="返回全部结果 · Esc" onClick={() => changeGroup()}><ArrowLeft size={18} /></button>
          : split ? <Columns2 size={18} /> : <Search size={18} />}
        {group && <span className="command-scope">{group} · {expanded?.length}</span>}
        {scoped && t && q && <span className="command-scope" title={t.name || t.id}>{t.name || t.id}</span>}
        <input ref={input} role="combobox" aria-label={label} placeholder={archive ? '搜索标题、来源或目录…' : label} autoComplete="off"
          aria-expanded="true" aria-controls="commands" aria-activedescendant={active >= 0 ? 'command-' + active : undefined}
          onCompositionStart={() => { setPreedit(true); setWaiting(undefined) }}
          onCompositionEnd={() => setPreedit(false)}
          onBlur={() => { setWaiting(undefined); setPreedit(false) }}
          value={query} onChange={e => { setQuery(e.target.value); changeGroup() }} />
      </div>}
      {archived ? <ArchiveResults entries={archived} machines={machines} store={store} now={now} query={q}
        mac={mac} active={active} move={move} scroll={scrollManually} open={(entry, right) => {
          dismiss()
          openThread(entry, right)
        }} /> : <div className="command-results" id="commands" role="listbox" aria-label={label}
        onWheel={scrollManually} onPointerDown={scrollManually}>
        {expanded && <WindowedOptions count={expanded.length} cursor={active}>
          {i => option({ name: expanded[i].name, entry: expanded[i] }, i)}
        </WindowedOptions>}
        {expanded?.length === 0 && <div className="command-notice">{q ? '没有匹配的会话' : '这里还没有会话'}</div>}
        {rows.map((row, i) => <div key={i}>
          {rows[i - 1]?.group !== row.group && <div className="command-group">{row.group}</div>}
          {option(row, i)}
        </div>)}
        {q && mode !== 'recent' && !expanded && <>
          <div className="command-group">{messages.hits.some(h => h.role === 'command' || h.role === 'file') ? '消息与活动' : '消息'}</div>
          {messages.hits.length > 0 && <MessageList messages={messages} machines={machines} query={query}
            offset={rows.length} active={active} move={move} open={(i, e) => execute(mac ? e.metaKey : e.ctrlKey, i)} />}
          {messages.notices.map((notice, i) => <div key={i} className="command-notice">{notice}</div>)}
        </>}
      </div>}
      {canCreate && <div className="command-create">
        <button onClick={e => draft(mac ? e.metaKey : e.ctrlKey)}>
          <Plus size={15} />新建草稿<kbd>Tab</kbd>
        </button>
        <span className="command-destination" title={destinationName}><bdi>{destinationName}</bdi></span>
        {ready && <button className="create-send" title={'新建并发送到 ' + destinationName}
          onClick={e => void create(mac ? e.metaKey : e.ctrlKey)}>新建并发送</button>}
      </div>}
    </>}
  </dialog>
}
