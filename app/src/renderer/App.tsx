import { due } from '../shared/reminders'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { PanelLeftOpen, Undo2 } from 'lucide-react'
import { color, threadRef } from '../shared/sidebar'
import type { IndexStore } from './indexStore'
import { Reading } from './density'
import { frameStyle, useReading } from './appearance'
import { Zoom } from './Zoom'
import { SettingsDialog } from './settings/SettingsDialog'
import { Sidebar } from './library/Sidebar'
import { ConversationMap } from './map/ConversationMap'
import { useMap } from './map/useMap'
import { Glance } from './preview/Glance'
import { glance } from './preview/hover'
import { Strip } from './strip/Strip'
import { blank, float, focus, insert, open, replace, same, selected, splitWidth, type Address } from './strip/layout'
import { useLayout, fitSidebar, sidebarWidth } from './strip/useLayout'
import { ResizeHandle } from './strip/ResizeHandle'
import type { Target } from './threadStore'
import { CommandBar } from './commands/CommandBar'
import type { ProjectRef } from '../shared/library'
import { inProject, type Destination, type Prefill } from './composer/drafts'

// At higher zoom levels the sidebar floats over the conversation. Keep
// the saved width and pinned state for when there is space again.
function subscribeWidth(update: () => void) {
  window.addEventListener('resize', update)
  return () => window.removeEventListener('resize', update)
}

const viewportWidth = () => window.innerWidth

type Navigation = Target & Address & { newPane?: boolean, replace?: string }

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
  // Leave room for one 360px pane, the gap and both window margins.
  const limit = Math.min(viewport - 378, sidebarWidth.max)
  const narrow = limit < sidebarWidth.min
  const width = narrow || state.collapsed ? state.width : Math.min(limit, state.width)
  // On a small laptop, a newly opened pair can fit by borrowing the
  // sidebar's space. Leave manual preferences and later resizes alone.
  const [fitted, setFitted] = useState(false)
  const count = layout.panes.length
  const prior = useRef<number>(undefined)
  const canFit = count > 1 && viewport >= splitWidth && viewport < splitWidth + width + 6 && !state.collapsed
  useLayoutEffect(() => {
    if (state.loading) return
    if (!canFit) setFitted(false)
    else if (prior.current !== undefined && count > prior.current) setFitted(true)
    prior.current = count
  }, [count, canFit, state.loading])
  const collapsed = narrow || state.collapsed || (canFit && fitted)
  const [settings, setSettings] = useState(false)
  const showSettings = () => { setPeek(false); setSettings(true) }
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
  const archive = useSyncExternalStore(store.subscribe, store.getLastArchive)
  const owner = archive && machines.find(m => m.host === archive.host && m.connection.machine?.id === archive.machine)
  const done = archive && owner?.threads.get(archive.thread)
  const notice = archive && done?.archived && done.triageVersion === archive.expected &&
    <div className="archive-undo" role="status">
      <span title={done.name}>已搞定 {done.name}</span>
      <button onClick={() => store.archive(archive, false)}><Undo2 size={14} />撤销</button>
    </div>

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

  function compose(text?: string, split = false, scope?: ProjectRef | null, quietly = false) {
    // Someone who is busy elsewhere keeps the keyboard, the columns and the
    // project they are in.
    if (quietly) scope = undefined
    const project = scope === undefined ? store.library.getSnapshot().project : scope ?? undefined
    // An unsuccessful remote command may come back after a project switch.
    if (scope !== undefined && project?.id !== store.library.getSnapshot().project?.id) {
      store.library.update(prev => ({ ...prev, project }))
    }
    const place = project ? undefined : from
    setPrefill(text || place ? { text, from: place, project, quietly, done: () => setPrefill(undefined) } : undefined)
    if (quietly) return setLayout(current => ({ ...open(current, blank, true), focused: current.focused, active: current.active }))
    setLayout(current => split ? insert(current, current.focused + 1, blank) : open(current, blank))
    setTarget(undefined)
    setPeek(false)
    map.close()
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane[data-new] .cm-content')?.focus({ preventScroll: true }))
  }

  function toggle() {
    clearTimeout(peekTimer.current)
    if (narrow) return setPeek(value => !value)
    setPeek(false)
    if (fitted) setFitted(false)
    else setCollapsed(prev => !prev)
  }

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing) setPeek(false)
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
    function lift(event: Event) {
      const item = locate(event)?.item
      if (!item) return
      setLayout(current => float(current, item))
      if (item.seq !== undefined) setTarget(item)
    }
    function navigate(event: Event) {
      const found = locate(event)
      if (!found) return
      const { index, item } = found
      const thread = item.thread && index.threads.get(item.thread)
      if (thread && index.connection.state === 'online' && due(thread, Date.now())) {
        store.send({ ...threadRef(index, thread), op: 'thread.snooze', until: '' })
      }
      setLayout(current => {
        if (!item.replace) return open(current, item, item.newPane)
        const i = current.panes.findIndex(p => same(p, { ...item, thread: item.replace! }))
        return i < 0 ? open(current, item, true) : replace(current, i, item)
      })
      setTarget(item.message || item.seq !== undefined || item.request ? item : undefined)
      setPeek(false)
      map.close()
    }
    window.addEventListener('lumi-open', navigate)
    window.addEventListener('lumi-float', lift)
    window.addEventListener('keydown', key, true)
    window.addEventListener('lumi-error', notify)
    return () => {
      window.removeEventListener('lumi-open', navigate)
      window.removeEventListener('lumi-float', lift)
      window.removeEventListener('keydown', key, true)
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
      <button className="toggle reveal" aria-label="展开侧边栏" onClick={toggle}><PanelLeftOpen /></button>
    </>}
    <aside aria-label="侧边栏" inert={!visible} onPointerLeave={e => {
      if (!resizing && !e.currentTarget.querySelector('dialog[open]')) setPeek(false)
    }}>
      <Sidebar store={store} machines={machines} layout={layout} mac={mac} collapsed={collapsed && !narrow}
        toggle={toggle} settings={showSettings} map={!!map.target} compose={() => compose()} notice={visible && notice} />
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
