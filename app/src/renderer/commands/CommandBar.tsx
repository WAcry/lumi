import { flushSync } from 'react-dom'
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react'
import { Archive, ArrowLeft, ArrowRight, Bell, Columns2, Copy, Cpu, Folder, Gauge, GitFork, MessageSquare, MessageSquarePlus, Minimize2, PanelLeft, Pencil, PictureInPicture2, Pin,
  Shield, TextCursorInput,
  PinOff, Plus, Search, Settings, Square, SquareArrowOutUpRight, Map as MapIcon, X, AppWindow, type LucideIcon } from 'lucide-react'
import { actionKey, commandKey, commandKeys } from '../../shared/shortcuts'
import { color, harnessName, status, threadRef, type MachineIndex } from '../../shared/sidebar'
import { distinctMachines, identity, isUnread, projectKey, projectRef, working } from '../../shared/library'
import { projectTitles } from '../../shared/projects'
import type { IndexStore } from '../indexStore'
import { destinationIndex, type Destination, type Start } from '../composer/drafts'
import { activeFloat, close, dismissFloat, dock, everything, findFloat, float as lift, focus, key as placeKey, open, same, raise, selected as select, step, tabs, toApp, toggleFloats, turn, type Float, type Layout } from '../strip/layout'
import { score } from '../fuzzy'
import { useRecent } from './recent'
import { archiveCatalog, catalog, compare, match, ranker, ranks, type Entry, type Ranked } from './search'
import { searchable } from './terms'
import { useSearch, type Found, type Hit } from './useSearch'
import { reminderLabel, snoozed } from '../../shared/reminders'
import { useReminderClock } from '../useReminderClock'
import { WindowedOptions } from './WindowedOptions'
import { ArchiveResults } from './ArchiveResults'
import { Marked, Snippet } from './Marks'
import { StatusIcon } from '../StatusIcon'
import { Preview, usePreviewSpace } from './Preview'
import { useResultSelection, type Opening } from './listbox'
import { inUse, pageOf, surface } from '../windows'
import './commands.css'

type Mode = 'all' | 'split' | 'recent' | 'archive'
interface Props {
  store: IndexStore
  machines: MachineIndex[]
  mac: boolean
  layout: Layout
  setLayout: Dispatch<SetStateAction<Layout>>
  settings(): void
  toggle(): void
  // Takes away the map while it covers the columns.
  uncover?(): void
  compose(start?: Start): void
  destination?: Destination
}
interface Action {
  name: string
  icon: LucideIcon
  alias?: string
  deliberate?: boolean
  // Not about the column in use.
  apart?: boolean
  // Goes on in its pane, which has to be in use by then.
  inside?: boolean
  run(): void
}
interface Result {
  key: string
  name: string
  heading?: string
  entry?: Entry
  found?: Found
  icon?: LucideIcon
  shortcut?: string
  deliberate?: boolean
  run?(how: Opening): void
}
const second = 20, heading = 28

export function CommandBar({ store, machines, mac, layout, setLayout, compose, toggle, uncover, settings, destination }: Props) {
  const [panel, setPanel] = useState<{ mode: Mode, from?: Float }>()
  // Called up in a window on the desktop, which loses the focus to this one,
  // it is still about that conversation.
  const { panes } = layout, from = panel?.from && findFloat(layout, panel.from)
  const selected = from ?? select(layout), { host } = selected
  const float = findFloat(layout, selected), floating = !!float
  const machine = machines.find(m => m.host === host)!
  const t = selected.thread && machine.threads.get(selected.thread)
  const recent = useRecent(store, machines[0].connection.state === 'online', selected)
  const mode = panel?.mode, split = mode === 'split'
  const archive = mode === 'archive'
  const now = useReminderClock(panel && machines)
  const library = useSyncExternalStore(store.library.subscribe, store.library.getSnapshot)
  const items = useMemo(() => catalog(mode && !archive ? machines : [], recent, now, library),
    [machines, recent, mode, now, library])
  const visited = useMemo(() => items.latest.filter(item => item.rank), [items])
  const [query, setQuery] = useState('')
  const [preedit, setPreedit] = useState(false)
  const composing = useRef(false)
  const passed = useRef<string>(undefined)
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
  const finding = !!mode && mode !== 'recent' && !archive
  const search = useSearch(store.bridge, machines, finding && !preedit ? query.trim() : '')

  function show(mode: Mode, reverse = false) {
    surface()
    let initial: number | undefined
    if (mode === 'recent') {
      const now = Date.now()
      const list = recent.filter(a => {
        const t = a.thread && machines.find(m => a.machine ? m.connection.machine?.id === a.machine : m.host === a.host)?.threads.get(a.thread)
        return t && !t.archived && !snoozed(t, now)
      }).slice(0, 8)
      if (!list.length) return
      const current = same(list[0], selected)
      initial = reverse ? list.length - 1 : current ? 1 % list.length : 0
    }
    setQuery('')
    setPreedit(false)
    selection.reset(initial)
    const active = activeFloat(layout)
    setPanel({ mode, from: active?.desk ? active : undefined })
  }
  function dismiss() {
    dialog.current?.close()
    setPanel(undefined)
    selection.cancel()
  }
  // It has been closed or put in a column since, where they work on.
  useLayoutEffect(() => { if (panel?.from && !from) dismiss() }, [panel, from])
  // Commands mean the column in use. If the map covers it, show it first, and
  // never close or stop something the user couldn't see.
  function perform(action: Action) {
    if (uncover && !floating && !action.apart) {
      flushSync(uncover)
      if (action.deliberate) return
    }
    const take = () => { if (from && !action.apart) setLayout(current => raise(current, from)) }
    if (action.inside) flushSync(take)
    else take()
    action.run()
  }
  function go(i: number) {
    uncover?.()
    surface()
    setLayout(current => focus(current, i))
    focusPane()
  }
  function openThread({ index, thread, request }: Pick<Entry, 'index' | 'thread' | 'request'>, how: Opening, hit?: Hit, terms?: string[]) {
    const at = request ? { request } : hit && { source: hit.thread, seq: hit.seq, message: hit.message, terms }
    const detail = { host: index.host, machine: index.connection.machine?.id, thread: thread.id, ...at }
    // Stay here to open the next one and compare.
    if (how === 'float') return window.dispatchEvent(new CustomEvent('lumi-float', { detail }))
    dismiss()
    window.dispatchEvent(new CustomEvent('lumi-open', { detail: { ...detail, newPane: split || how === 'beside', type: !hit } }))
    if (hit) focusPane('read')
  }
  // Go through what waits for the user, from the oldest. What they answer
  // leaves the list, what they pass over comes round again.
  function next() {
    const { inbox } = catalog(machines, [], Date.now(), library)
    const id = (e: Entry) => identity(e.index, e.thread.id) + (e.request ?? '')
    const i = inbox.findIndex(e => id(e) === passed.current)
    const entry = inbox[(i + 1) % inbox.length]
    if (!entry) return fail(new Error('没有等你处理的会话'))
    passed.current = id(entry)
    const { index, thread, request } = entry
    const item = { host: index.host, machine: index.connection.machine?.id, thread: thread.id }
    window.dispatchEvent(new CustomEvent(findFloat(layout, item) ? 'lumi-float' : 'lumi-open', { detail: { ...item, request, type: true } }))
  }
  function intent(e: { shiftKey: boolean, metaKey: boolean, ctrlKey: boolean }): Opening {
    return e.shiftKey ? 'float' : (mac ? e.metaKey : e.ctrlKey) ? 'beside' : 'here'
  }
  const picker = (field: 'cwd' | 'effort' | 'model' | 'permission') => () =>
    window.dispatchEvent(new CustomEvent('lumi-setting', { detail: field }))
  const actions: Action[] = [
    { name: '新建会话', icon: Plus, apart: true, run: () => compose() },
    { name: '新标签页', icon: AppWindow, apart: true, run: () => compose({ tab: true }) },
    { name: '下一个等你处理', icon: Bell, apart: true, run: next },
  ]
  if (panes.length > 1 || selected.thread || tabs(panes[0]).length > 1) actions.push({
    name: '关闭窗格', icon: X, deliberate: true,
    run() { setLayout(current => floating ? dismissFloat(current, selected) : close(current, current.focused)); focusPane() },
  })
  actions.push(
    { name: '并排打开', alias: '分屏', icon: Columns2, apart: true, run: () => show('split') },
    { name: '切换侧边栏', icon: PanelLeft, apart: true, run: toggle },
    { name: '查看已搞定', alias: '查看归档', icon: Archive, apart: true, run: () => show('archive') },
    { name: '设置', icon: Settings, apart: true, run: settings },
  )
  if (t) actions.push({ name: 'Agent 地图', alias: '会话关系图', icon: MapIcon, apart: true, run: () =>
    window.dispatchEvent(new CustomEvent('lumi-map', { detail: threadRef(machine, t) })) })
  if (t) actions.push({ name: '切换画中画', alias: floating ? '放回窗格' : '小窗 PiP', icon: PictureInPicture2, run() {
    surface()
    setLayout(current => floating ? dock(current, selected) : lift(current, selected, true))
    focusPane()
  } })
  if (t) actions.push(float?.desk ? { name: '收回 Lumi', alias: '独立小窗口', icon: PictureInPicture2, run() {
    surface()
    setLayout(current => toApp(current, selected))
    focusPane()
  } } : { name: '移到桌面', alias: '独立小窗口 桌面 PiP', icon: SquareArrowOutUpRight, run() {
    window.dispatchEvent(new CustomEvent('lumi-desk', { detail: threadRef(machine, t) }))
    setLayout(current => raise(current, selected))
  } })
  if (float?.desk || layout.floats?.some(p => !p.desk)) actions.push({
    name: '缩起或张开画中画', alias: '隐藏画中画', icon: Minimize2, apart: !float?.desk, run() { setLayout(toggleFloats); focusPane() },
  })
  if (!t || !t.nativeAgent && t.state !== 'stopped') {
    actions.push(
      { name: '聚焦输入框', icon: TextCursorInput, inside: true, run: () => (float?.desk ? pageOf(placeKey(float)) : document).querySelector<HTMLElement>('.pane[data-focused=true] .cm-content')?.focus({ preventScroll: true }) },
      // A float has one line to answer with and no settings.
      ...floating ? [] : [{ name: '切换模型', icon: Cpu, run: picker('model') },
      { name: '切换推理强度', icon: Gauge, run: picker('effort') },
      { name: '切换权限', icon: Shield, run: picker('permission') }],
    )
    if (!t) actions.push({ name: '选择工作目录', icon: Folder, run: picker('cwd') })
  }
  if (!floating && tabs(panes[layout.focused]).length > 1) for (const [name, icon, direction] of [['上一个标签页', ArrowLeft, -1], ['下一个标签页', ArrowRight, 1]] as const) {
    actions.push({ name, icon, run() { setLayout(current => turn(current, direction)); focusPane() } })
  }
  for (const [name, icon, direction] of [['聚焦左窗格', ArrowLeft, -1], ['聚焦右窗格', ArrowRight, 1]] as const) {
    const next = step(from ? raise(layout, from) : layout, direction)
    if (next) actions.push({ name, icon, run() {
      if (!activeFloat(next)?.desk) surface()
      setLayout(current => step(current, direction) ?? current)
      focusPane()
    } })
  }
  if (t) {
    const thread = t.id, online = machine.connection.state === 'online'
    actions.push({ name: '在当前会话中搜索', icon: Search, inside: true, run: () => window.dispatchEvent(new Event('lumi-find')) })
    if (online && !t.nativeAgent) actions.push({
      name: '新建侧聊', icon: MessageSquarePlus, deliberate: true, run: () => store.fork(threadRef(machine, t), undefined, 'side'),
    })
    if (online && t.canFork) actions.push({
      name: '从上个完整回合分叉', icon: GitFork, deliberate: true, run: () => store.fork(threadRef(machine, t)),
    })
    if (online && !t.nativeAgent && t.state === 'running' && t.turn > 0) actions.push({
      name: '打断当前回合', icon: Square, deliberate: true,
      run: () => store.bridge.command(host, 'thread.interrupt', { thread, turn: t.turn }).catch(fail),
    })
    if (online && !t.nativeAgent && working(t)) actions.push({
      name: '停止会话', icon: Square, deliberate: true, run: () => store.send({ host, thread, op: 'thread.stop' }),
    })
    if (online) actions.push(
      { name: '改名', icon: Pencil, inside: true, run: () => window.dispatchEvent(new Event('lumi-rename')) },
      { name: t.pinned ? '取消置顶' : '置顶', deliberate: true, icon: t.pinned ? PinOff : Pin, run: () => store.pin(threadRef(machine, t), !t.pinned) },
      { name: t.archived ? '恢复会话' : '搞定', alias: t.archived ? '取消归档' : '归档', icon: Archive, deliberate: true,
        run: () => store.archive(threadRef(machine, t), !t.archived) },
    )
    actions.push({ name: '复制 ID', icon: Copy, deliberate: true, run: () => inUse().navigator.clipboard.writeText(thread).catch(fail) })
  }
  function fail(e: Error) {
    window.dispatchEvent(new CustomEvent('lumi-error', { detail: e.message }))
  }
  const getArchive = useMemo(archiveCatalog, [archive])
  const done = archive ? getArchive(machines, library) : []
  const archived = useMemo(() => archive ? match(done, q) : undefined, [archive, done, q])
  // Names answer at once. Messages and places follow when the machines do,
  // below everything that is already on screen.
  const settled = search.stale ? search.query.toLowerCase() : q
  const terms = useMemo(() => query.trim().split(/\s+/), [query])
  const named = useMemo(() => {
    const hits = new Map<string, Ranked>()
    if (!q || !finding) return hits
    const rank = ranker(q)
    for (const entry of split ? items.threads : [...items.threads, ...items.inbox]) {
      const value = rank(entry)
      if (value < ranks.name) continue
      const key = identity(entry.index, entry.thread.id)
      if (value > (hits.get(key)?.rank ?? 0)) hits.set(key, { entry, rank: value })
    }
    return hits
  }, [q, finding, split, items])
  const below = useMemo(() => {
    const hits = new Map<string, Ranked & { found?: Found }>()
    if (!finding || !searchable(settled)) return hits
    const known = new Map<string, Entry>(), rank = ranker(settled)
    for (const entry of items.threads) {
      const key = identity(entry.index, entry.thread.id)
      known.set(key, entry)
      if (rank(entry) === ranks.place) hits.set(key, { entry, rank: ranks.place })
    }
    for (const found of search.found) {
      const key = (found.machine || '@' + found.host) + '/' + found.hit.thread, entry = known.get(key)
      if (entry) hits.set(key, { entry, found, rank: Math.max(found.score, hits.get(key)?.rank ?? 0) })
    }
    return hits
  }, [settled, finding, items, search.found])
  const rows = useMemo(() => {
    const rows: Result[] = []
    const entries = (list: Entry[], heading?: string) => list.forEach((entry, i) =>
      rows.push({ key: heading + identity(entry.index, entry.thread.id) + (entry.request ?? ''), name: entry.name, entry, heading: i ? undefined : heading }))
    if (!q) {
      // The one on screen needs no switching to.
      const here = (e: Entry) => same(selected, { host: e.index.host, machine: e.index.connection.machine?.id, thread: e.thread.id })
      if (finding) entries(items.latest.filter(e => !here(e)), '最近会话')
      else if (mode === 'recent') entries(visited, '最近会话')
      if (finding && !split) entries(items.inbox, '等你处理')
      return rows
    }
    for (const { entry } of [...named.values()].sort(compare)) {
      const key = identity(entry.index, entry.thread.id)
      rows.push({ key, name: entry.name, entry, found: below.get(key)?.found })
    }
    return rows
  }, [q, finding, mode, split, items, visited, named, below, selected.host, selected.thread])
  const exact: Result[] = [], offered: Result[] = [], unlikely: Result[] = []
  if (finding) for (const action of split ? actions.slice(0, 1) : actions) {
    const value = Math.max(score(action.name, q), action.alias ? score(action.alias, q) : 0)
    if (!value) continue
    const list = action.name.toLowerCase() === q ? exact : !q || value > 1 ? offered : unlikely
    list.push({ ...action, key: action.name, heading: q || list.length ? undefined : '命令', shortcut: actionKey(action.name, mac),
      run: split ? () => compose({ split: true }) : () => perform(action) })
  }
  // The name of a project also means starting something in it.
  if (q && finding && !split) for (const index of distinctMachines(machines)) {
    for (const [cwd, { name, short }] of projectTitles(index, library)) {
      if (Math.max(score(name, q), score(short, q)) < 2) continue
      const at = projectRef({ id: projectKey(index, cwd), name, cwd, index })
      offered.push({ key: at.id, name: '在 ' + short + ' 新建会话', icon: Plus, run: () => compose({ at }) })
    }
  }
  const messages = useMemo(() => [...below].filter(([key]) => !named.has(key)).map(([key, hit]) => ({ key, ...hit })).sort(compare)
    .map(({ key, entry, found }): Result => ({ key, name: entry.name, entry, found })), [below, named])
  const results = [...exact, ...rows, ...offered, ...messages, ...unlikely]
  const extra = useMemo(() => results.map(row => (row.heading ? heading : 0) +
    (row.entry?.title || row.found && !named.has(row.key) ? second : 0)), [rows, messages, results.length, exact.length])
  const first = q && results[0]?.deliberate ? results.findIndex(row => !row.deliberate) : 0

  // Search never starts a paid turn. Keep sending out of the selection
  // model altogether, including while the first page is still in flight.
  const canCreate = !!q && finding
  const dest = canCreate && destination ? destinationIndex(machines, destination) : undefined
  const instance = dest?.status?.instances.find(i => i.id === (destination?.instance || dest.status?.default))
  const cwd = destination?.cwd || dest?.connection.machine?.home
  const ready = !!(cwd && instance && destination?.machine && dest?.connection.state === 'online')
  const destinationName = dest ? [dest.host || '本机', instance ? instance.name || harnessName(instance.id) : '选择实例',
    cwd || '选择目录'].join(' · ') : '选择目标机器'
  function draft(right = false) {
    dismiss()
    compose({ text: query, split: split || right })
  }
  async function create(right: boolean) {
    if (!cwd || !instance || !destination?.machine || dest?.connection.state !== 'online') return
    dismiss()
    let busy = false
    const moved = () => { busy = true }
    for (const type of ['keydown', 'pointerdown']) window.addEventListener(type, moved, true)
    try {
      const thread = await store.bridge.command<string>(dest.host, 'thread.create', {
        harness: instance.id, cwd, ...destination.settings, parts: [{ kind: 'text', text: query }],
      }, { machine: destination.machine })
      const item = { host: dest.host, machine: destination.machine, thread }
      setLayout(current => {
        // The sidebar can list it first. Leave it where the user has put it.
        if (everything(current).some(p => same(p, item))) return current
        if (!busy) {
          focusPane()
          return open(current, item, split || right)
        }
        // They are busy elsewhere by now. Open it beside without taking over.
        const { focused, active } = current
        return { ...open(current, item, true), focused, active }
      })
    } catch (e) {
      // An unconfirmed command may already have created a remote thread.
      if (!(e as { uncertain?: boolean }).uncertain) compose({ text: query, split: split || right, project: library.project ?? null, quietly: busy })
      fail(e as Error)
    } finally {
      for (const type of ['keydown', 'pointerdown']) window.removeEventListener(type, moved, true)
    }
  }
  const selection = useResultSelection({
    count: archived?.length ?? results.length,
    key: i => archived ? identity(archived[i].index, archived[i].thread.id) : results[i].key,
    first, pending: search.pending, settled: search.stale ? exact.length + rows.length + offered.length : Infinity, choose: execute,
  })
  const { dialog, input, active } = selection
  const wide = usePreviewSpace() && mode !== 'recent'
  const current = archived ? archived[active] && { entry: archived[active], found: undefined } : results[active]
  const any = (archived ?? results).length > 0
  function execute(i: number, how: Opening) {
    if (archived) return archived[i] && openThread(archived[i], how)
    const row = results[i]
    if (!row) return
    // A name says which conversation, not where to read it.
    const found = named.has(row.key) ? undefined : row.found
    if (row.entry) return openThread(row.entry, how, found?.hit, found?.terms)
    dismiss()
    row.run?.(how)
  }
  useLayoutEffect(() => {
    if (!panel) return
    dialog.current!.showModal()
    input.current?.focus()
  }, [panel])

  const key = useEffectEvent((e: KeyboardEvent) => {
    if (composing.current || e.isComposing || e.keyCode === 229) return
    const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
    const cycle = e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab'
    const stop = () => { e.preventDefault(); e.stopPropagation() }
    if (dialog.current?.open) {
      if (e.key === 'Escape') { stop(); dismiss() }
      else if (e.target instanceof HTMLButtonElement) return
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || mode === 'recent' && cycle) {
        stop()
        selection.step(e.key === 'ArrowUp' || cycle && e.shiftKey ? -1 : 1)
      } else if (e.key === 'Enter') { stop(); if (!e.repeat) selection.confirm(intent(e)) }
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
    if (!e.repeat || e.altKey) perform(action)
  })
  const release = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === 'Control' && dialog.current?.open && mode === 'recent' && !composing.current && !e.isComposing) execute(active, 'here')
  })
  const begin = useEffectEvent((e: Event) => show((e as CustomEvent).detail === 'archive' ? 'archive' : 'all'))
  const blur = useEffectEvent(() => {
    // Losing window focus can suspend an IME mid-phrase. Only a commit
    // or a new, non-composing edit may make that text searchable.
    composing.current = false
    selection.cancel()
    if (mode === 'recent') dismiss()
  })
  useEffect(() => {
    const events = new AbortController()
    const options = { capture: true, signal: events.signal }
    window.addEventListener('lumi-search', begin, options)
    window.addEventListener('keydown', key, options)
    window.addEventListener('keyup', release, options)
    window.addEventListener('compositionstart', () => { composing.current = true }, options)
    window.addEventListener('compositionend', () => { composing.current = false }, options)
    window.addEventListener('blur', blur, { signal: events.signal })
    return () => events.abort()
  }, [])

  function option(i: number) {
    const { name, entry, found, shortcut, icon: Icon, key, heading } = results[i]
    const thread = entry?.thread
    const state = entry && status(entry.thread, now, isUnread(library, identity(entry.index, entry.thread.id), entry.thread))
    const text = !entry ? '' : entry.index.connection.state !== 'online' ? '离线' : entry.thread.archived ? '已搞定'
      : snoozed(entry.thread, now) ? '稍后 · ' + reminderLabel(entry.thread.snoozedUntil!, now) : state!.text
    const snippet = named.has(key) ? undefined : found
    const where = entry && [entry.group || entry.project, entry.index.host && entry.machine].filter(Boolean).join(' · ')
    return <>
      {heading && <div className="command-group">{heading}</div>}
      <div role="option" aria-selected={active === i} id={'command-' + i} data-thread={thread?.id} data-seq={snippet?.hit.seq}
        onPointerMove={e => { if (e.movementX || e.movementY) selection.reset(i) }}
        onMouseDown={e => e.preventDefault()} onClick={e => execute(i, intent(e))}>
        {Icon ? <Icon /> : <StatusIcon icon={state!.icon} size={15} rest={<MessageSquare />} />}
        <span className="command-name">{q && entry ? <Marked text={name} terms={terms} /> : name}</span>
        {entry && findFloat(layout, { host: entry.index.host, machine: entry.index.connection.machine?.id, thread: entry.thread.id }) &&
          <PictureInPicture2 size={13} aria-label="已在画中画" />}
        {shortcut ? <kbd>{shortcut}</kbd> : entry && <small title={entry.thread.cwd}>
          {where && <><Marked text={where} terms={q ? terms : []} /> · </>}<span data-icon={state!.icon}>{text}</span></small>}
        {entry?.title ? <div className="command-second command-request">{entry.title}</div>
          : snippet && <div className="command-second"><span><Snippet hit={snippet.hit} terms={snippet.terms} line /></span>
            {snippet.count > 1 && <small>{snippet.count} 条</small>}</div>}
      </div>
    </>
  }
  const label = archive ? '已搞定' : mode === 'recent' ? '最近会话' : split ? '并排打开' : '搜索或新建…'
  return <dialog className="command-bar" ref={dialog} data-mode={mode} aria-label={label}
    onCancel={e => { e.preventDefault(); if (!composing.current) dismiss() }}
    onPointerDown={e => { if (e.target === dialog.current) dismiss() }}>
    {panel && <>
      {mode !== 'recent' && <div className="command-input">
        {archive ? <><Archive size={18} /><span className="command-scope">已搞定 · {done.length}</span></>
          : split ? <Columns2 size={18} /> : <Search size={18} />}
        <input ref={input} role="combobox" aria-label={label} placeholder={archive ? '搜索标题、来源或目录…' : label} autoComplete="off"
          aria-expanded="true" aria-controls="commands" aria-activedescendant={active >= 0 ? 'command-' + active : undefined}
          onCompositionStart={() => { setPreedit(true); selection.cancel() }}
          onCompositionEnd={() => setPreedit(false)}
          onBlur={selection.cancel}
          value={query} onChange={e => {
            setPreedit((e.nativeEvent as InputEvent).isComposing ?? composing.current)
            setQuery(e.target.value)
            selection.reset()
          }} />
      </div>}
      <div className="command-body">
        {archived ? <ArchiveResults entries={archived} machines={machines} store={store} now={now} query={q}
          active={active} move={selection.reset} scroll={selection.cancel} intent={intent} open={openThread} />
          : <div className="command-results" id="commands" role="listbox" aria-label={label}
            onWheel={selection.cancel} onPointerDown={selection.cancel}>
            <WindowedOptions extra={extra} cursor={active} name={i => results[i].key}>{option}</WindowedOptions>
            {q && finding && !results.length && !search.pending && <div className="command-empty">没有匹配的会话</div>}
            {search.notices.map(notice => <div key={notice} className="command-notice">{notice}</div>)}
          </div>}
        {wide && any && <Preview store={store} mac={mac} entry={current?.entry} found={current?.found} terms={terms} now={now} open={openThread} />}
      </div>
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
