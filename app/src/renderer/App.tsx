import { attentionItems, due } from '../shared/reminders'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { PanelLeftOpen, Undo2 } from 'lucide-react'
import { color, threadRef } from '../shared/sidebar'
import type { IndexStore } from './indexStore'
import { Reading } from './density'
import { useReminderClock } from './useReminderClock'
import { frameStyle, useReading } from './appearance'
import { Zoom } from './Zoom'
import { SettingsDialog } from './settings/SettingsDialog'
import { Sidebar } from './library/Sidebar'
import { ConversationMap } from './map/ConversationMap'
import { useMap } from './map/useMap'
import { Glance } from './preview/Glance'
import { glance } from './preview/hover'
import { Strip } from './strip/Strip'
import { blank, findFloat, float, focus, insert, open, openTab, replace, tab, same, selected, splitWidth, columnGap, minWidth, toDesk, type Address } from './strip/layout'
import { spotOnDesk } from './strip/Desks'
import { inUse, surface } from './windows'
import { useLayout, fitSidebar, sidebarWidth } from './strip/useLayout'
import { ResizeHandle } from './strip/ResizeHandle'
import type { Target } from './threadStore'
import { CommandBar } from './commands/CommandBar'
import { distinctMachines } from '../shared/library'
import { inProject, type Destination, type Place, type Prefill, type Start } from './composer/drafts'

// At higher zoom levels the sidebar floats over the conversation. Keep
// the saved width and pinned state for when there is space again.
function subscribeWidth(update: () => void) {
  window.addEventListener('resize', update)
  return () => window.removeEventListener('resize', update)
}

const viewportWidth = () => window.innerWidth

type Navigation = Target & Address & { newPane?: boolean, tab?: boolean, replace?: string, type?: boolean }

const editable = (node: EventTarget | null) => node instanceof Element && !!node.closest('input, textarea, select, [contenteditable=true]')

interface Props {
  store: IndexStore
  mac: boolean
}

export function App({ store, mac }: Props) {
  const library = useSyncExternalStore(store.library.subscribe, store.library.getSnapshot)
  const preferences = useSyncExternalStore(store.subscribe, store.getPreferences)
  const reading = useReading(preferences)
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const state = useLayout(store, machines[0].connection.state === 'online')
  const { layout, setLayout, setWidth, setCollapsed } = state
  const map = useMap(store, layout)
  const viewport = useSyncExternalStore(subscribeWidth, viewportWidth)
  // Leave room for one pane, the gap and both window margins.
  const limit = Math.min(viewport - minWidth - 3 * columnGap, sidebarWidth.max)
  const narrow = limit < sidebarWidth.min
  const width = narrow || state.collapsed ? state.width : Math.min(limit, state.width)
  // On a small laptop, a newly opened pair can fit by borrowing the
  // sidebar's space. Leave manual preferences and later resizes alone.
  const [fitted, setFitted] = useState(false)
  const count = layout.panes.length
  const prior = useRef<number>(undefined)
  const canFit = count > 1 && viewport >= splitWidth && viewport < splitWidth + width + columnGap && !state.collapsed
  useLayoutEffect(() => {
    if (state.loading) return
    if (!canFit) setFitted(false)
    else if (prior.current !== undefined && count > prior.current) setFitted(true)
    prior.current = count
  }, [count, canFit, state.loading])
  const collapsed = narrow || state.collapsed || (canFit && fitted)
  const [settings, setSettings] = useState(false)
  // Opening a conversation is the start of writing to it. A pane that isn't
  // ready yet passes the focus on to its input box.
  const [opened, setOpened] = useState(0)
  const openedAt = useRef(0)
  const write = () => setOpened(n => n + 1)
  useLayoutEffect(() => {
    if (!opened) return
    const pane = document.querySelector<HTMLElement>('.pane[data-focused=true]')
    const target = pane?.querySelector<HTMLElement>('.cm-content') ?? pane
    target?.focus({ preventScroll: true })
  }, [opened])
  const showSettings = () => { surface(); setPeek(false); setSettings(true) }
  const [target, setTarget] = useState<Navigation>()
  const [prefill, setPrefill] = useState<Prefill>()
  const { project } = library
  const [starter, setStarter] = useState<{ scope?: string, where: Destination }>()
  const setDestination = useCallback((where: Destination) => setStarter({ scope: project?.id, where }), [project?.id])
  const [newColor, setNewColor] = useState('')
  const active = selected(layout)
  const machine = machines.find(m => m.host === active.host) ?? machines[0]
  // New work starts where the user is, unless the sidebar is set to a project.
  const here = active.thread ? machine.threads.get(active.thread) : undefined
  const from = !project && here?.cwd && machine.connection.machine
    ? { host: machine.host, machine: machine.connection.machine.id, cwd: here.cwd } : undefined
  const where = starter?.scope === project?.id ? starter?.where : undefined
  const destination = where && inProject(where, from)
  const fallback = color(undefined, machines[0].status, '#d97a4a')
  const accent = active.thread ? color(machine.threads.get(active.thread), machine.status) : newColor || fallback
  const [peek, setPeek] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [error, setError] = useState('')
  const peekTimer = useRef<number>(undefined)
  const visible = !collapsed || peek
  const undo = useSyncExternalStore(store.subscribe, store.getUndo)
  const notice = undo?.valid() && <div className="undo" role="status" key={undo.id}>
    <span title={undo.label}>{undo.label}</span>
    <button title={mac ? '⌘Z' : 'Ctrl+Z'} onClick={() => store.undo(undo)}><Undo2 size={14} />撤销</button>
  </div>
  // With the sidebar out of sight, its button says who is waiting.
  const now = useReminderClock(visible ? undefined : machines)
  const waiting = useMemo(() => visible ? 0 : distinctMachines(machines).reduce((sum, m) => {
    if (m.connection.state === 'online') for (const t of m.threads.values()) sum += attentionItems(t, now).length
    return sum
  }, 0), [machines, visible, now])

  const online = machines[0].connection.state === 'online'
  useEffect(() => {
    if (!online || destination) return
    let active = true
    store.drafts.open('', undefined, project).then(draft => {
      if (active) setStarter(current => current && current.scope === project?.id
        ? current : { scope: project?.id, where: draft.data })
    }, () => { if (active) setError('读取新建会话设置失败') })
    return () => { active = false }
  }, [store, online, destination, project])

  function compose({ text, split, tab: inTab = store.getPreferences().tabs, at, quietly, project: scope }: Start = {}) {
    const shown = store.library.getSnapshot()
    // Someone who is busy elsewhere keeps the keyboard, the columns and the
    // project they are in.
    if (quietly) scope = undefined
    // A project with an unfinished draft opens it.
    else if (at && (shown.project || shown.drafts.has(at.id))) scope = at
    const project = scope === undefined ? shown.project : scope ?? undefined
    // An unsuccessful remote command may come back after a project switch.
    if (project?.id !== shown.project?.id) store.library.update(prev => ({ ...prev, project }))
    const place: Place | undefined = project ? undefined : at ?? from
    setPrefill(text || place ? { text, from: place, move: !!at, project, quietly, done: () => setPrefill(undefined),
      // What is written for one machine doesn't move to another. The project
      // has a draft of its own.
      apart: at && (() => compose({ text, project: at })),
    } : undefined)
    // In a column of its own, unless it is in view already. As a tab it would
    // take the place of the conversation that someone is writing in.
    if (quietly) return setLayout(current => current.panes.some(p => !p.thread) ? current
      : { ...insert(current, current.focused + 1, blank), focused: current.focused, active: current.active })
    setLayout(current => split ? insert(current, current.focused + 1, blank)
      : inTab ? tab(current, current.focused, blank) : open(current, blank))
    surface()
    setTarget(undefined)
    setPeek(false)
    map.close()
    openedAt.current = performance.now()
    write()
  }

  function toggle() {
    surface()
    clearTimeout(peekTimer.current)
    if (narrow) return setPeek(value => !value)
    setPeek(false)
    if (fitted) setFitted(false)
    else setCollapsed(prev => !prev)
  }

  useEffect(() => {
    let entered = 0
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing) setPeek(false)
      // Opening with Enter can put the caret in a box with a draft in it. A
      // second Enter right after still meant the list, so it must not send.
      if (e.key !== 'Enter') entered = 0
      else if (!(e.target as Element).closest('.cm-content')) entered = e.timeStamp
      else if (entered && openedAt.current >= entered && e.timeStamp - entered < 400) {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      // Outside of an input box, Chromium would undo the last edit in any of
      // them. Here it means the last change to the list.
      const k = e.key.toLowerCase()
      if ((mac ? e.metaKey : e.ctrlKey) && !e.altKey && (k === 'z' || k === 'y') && !editable(e.target)) {
        e.preventDefault()
        if (k === 'z' && !e.shiftKey && !e.repeat && !document.querySelector('dialog[open]')) store.undo()
      }
    }
    // Typing goes to the conversation in use, wherever the focus is.
    function type(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1 || e.key === ' ' ||
        editable(e.target) || document.querySelector('dialog[open], .map')) return
      document.querySelector<HTMLElement>('.pane[data-focused=true] .cm-content')?.focus({ preventScroll: true })
    }
    let timer: number
    function notify(event: Event) {
      clearTimeout(timer)
      setError((event as CustomEvent<string>).detail)
      timer = window.setTimeout(() => setError(''), 4500)
    }
    function locate(event: Event) {
      const target = (event as CustomEvent<Navigation>).detail
      const index = store.getSnapshot().find(machine => machine.host === target.host)
      if (!index || target.machine && target.machine !== index.connection.machine?.id) return
      glance.hide()
      return { index, item: { ...target, machine: index.connection.machine?.id } }
    }
    const zoom = () => store.getPreferences().zoom / 100
    function lift(event: Event) {
      const item = locate(event)?.item
      if (!item) return
      openedAt.current = performance.now()
      // Asked for in a window on the desktop, where Lumi may be out of sight.
      const apart = inUse() !== window
      setLayout(current => apart && !findFloat(current, item) ? toDesk(current, item, spotOnDesk(current, zoom())) : float(current, item, item.type))
      if (item.seq !== undefined || item.request) setTarget(item)
    }
    function detach(event: Event) {
      const item = locate(event)?.item
      if (item) setLayout(current => toDesk(current, item, spotOnDesk(current, zoom(), item)))
    }
    function navigate(event: Event) {
      const found = locate(event)
      if (!found) return
      surface()
      const { index, item } = found
      const thread = item.thread && index.threads.get(item.thread)
      if (thread && index.connection.state === 'online' && due(thread, Date.now())) {
        store.acknowledge(threadRef(index, thread))
      }
      setLayout(current => {
        if (!item.replace) return !item.newPane && (item.tab || store.getPreferences().tabs)
          ? openTab(current, item, store.drafts.unfinished(store.library.getSnapshot().project)) : open(current, item, item.newPane)
        const i = current.panes.findIndex(p => same(p, { ...item, thread: item.replace! }))
        return i < 0 ? open(current, item, true) : replace(current, i, item)
      })
      setTarget(item.message || item.seq !== undefined || item.request ? item : undefined)
      setPeek(false)
      map.close()
      openedAt.current = performance.now()
      if (item.type && !item.request) write()
    }
    window.addEventListener('lumi-open', navigate)
    window.addEventListener('lumi-float', lift)
    window.addEventListener('lumi-desk', detach)
    window.addEventListener('keydown', key, true)
    window.addEventListener('keydown', type)
    window.addEventListener('lumi-error', notify)
    return () => {
      window.removeEventListener('lumi-open', navigate)
      window.removeEventListener('lumi-float', lift)
      window.removeEventListener('lumi-desk', detach)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('keydown', type)
      window.removeEventListener('lumi-error', notify)
      clearTimeout(timer)
      clearTimeout(peekTimer.current)
    }
  }, [])

  const style = {
    '--accent': accent, '--default-accent': fallback, '--width': width + 'px',
    ...frameStyle(preferences.frame, reading),
  } as CSSProperties
  return <Reading value={reading}><div className="frame" data-frame={preferences.frame} style={style} data-mac={mac} data-collapsed={collapsed}
    data-peek={peek} data-resizing={resizing}>
    <div className="drag-region" />
    <Zoom store={store} mac={mac} />
    {collapsed && !peek && <>
      <div className="edge" onPointerEnter={() => {
        peekTimer.current = window.setTimeout(() => setPeek(true), 160)
      }} onPointerLeave={() => clearTimeout(peekTimer.current)} />
      <button className="toggle reveal" aria-label={'展开侧边栏' + (waiting ? '，' + waiting + ' 个等你处理' : '')}
        title={(mac ? '⌘B' : 'Ctrl+B') + (waiting ? ' · ' + waiting + ' 个等你处理' : '')} onClick={toggle}>
        <PanelLeftOpen />{waiting > 0 && <span className="badge">{waiting}</span>}
      </button>
    </>}
    <aside aria-label="侧边栏" inert={!visible} onPointerLeave={e => {
      if (!resizing && !e.currentTarget.querySelector('dialog[open]')) setPeek(false)
    }}>
      <Sidebar store={store} machines={machines} layout={layout} mac={mac} collapsed={collapsed && !narrow}
        toggle={toggle} settings={showSettings} map={!!map.target} compose={compose} notice={visible && notice} />
      {!collapsed && <ResizeHandle className="resize" label="调整侧边栏宽度" min={sidebarWidth.min} max={limit}
        width={width} onDragging={setResizing} measure={() => delta => setWidth(Math.min(limit, fitSidebar(width + delta)))}
        reset={() => setWidth(sidebarWidth.initial)} />}
    </aside>
    {!visible && notice}
    <main>{state.loading ? <div className="card">正在读取布局…</div> :
      <Strip store={store} machines={machines} state={state} target={target}
        newColor={newColor || fallback} onNewColor={setNewColor} project={project} prefill={prefill}
        onDestination={setDestination}>
        {map.target && <ConversationMap key={JSON.stringify(map.target)} store={store} machines={machines} target={map.target}
          layout={layout} close={map.close} ground={() => setLayout(current => focus(current, current.focused))} />}
      </Strip>}</main>
    <CommandBar store={store} machines={machines} mac={mac} layout={layout} setLayout={setLayout}
      compose={compose} toggle={toggle} uncover={map.target && map.close} destination={destination} settings={showSettings} />
    <Glance store={store} machines={machines} />
    <SettingsDialog store={store} machines={machines} mac={mac} open={settings} close={() => setSettings(false)} />
    {error && <div className="error" role="alert">{error}</div>}
  </div></Reading>
}
