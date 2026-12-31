import { due } from '../shared/reminders'
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { PanelLeftClose, PanelLeftOpen, Plus, Search, Settings, Undo2 } from 'lucide-react'
import { color, threadRef } from '../shared/sidebar'
import type { IndexStore } from './indexStore'
import { Reading } from './density'
import { frameStyle, useReading } from './appearance'
import { Zoom } from './Zoom'
import { SettingsDialog } from './settings/SettingsDialog'
import { ThreadTree } from './ThreadTree'
import { Strip } from './strip/Strip'
import { blank, insert, open, replace, restore, type Address } from './strip/layout'
import { useLayout, fitSidebar, sidebarWidth } from './strip/useLayout'
import { ResizeHandle } from './strip/ResizeHandle'
import type { Target } from './threadStore'
import { CommandBar } from './commands/CommandBar'
import type { Destination } from './composer/drafts'

// At higher zoom levels the sidebar floats over the conversation. Keep
// the saved width and pinned state for when there is space again.
function subscribeWidth(update: () => void) {
  window.addEventListener('resize', update)
  return () => window.removeEventListener('resize', update)
}

// Leave room for one 360px pane, the gap and both window margins.
function sidebarLimit() {
  return Math.min(window.innerWidth - 378, sidebarWidth.max)
}

type Navigation = Target & Address & { newPane?: boolean, replace?: string }

interface Props {
  store: IndexStore
  mac: boolean
}

export function App({ store, mac }: Props) {
  const preferences = useSyncExternalStore(store.subscribe, store.getPreferences)
  const reading = useReading(preferences)
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const state = useLayout(store, machines[0].connection.state === 'online')
  const { layout, setLayout, setWidth, setCollapsed } = state
  const limit = useSyncExternalStore(subscribeWidth, sidebarLimit)
  const narrow = limit < sidebarWidth.min
  const width = narrow || state.collapsed ? state.width : Math.min(limit, state.width)
  const collapsed = narrow || state.collapsed
  const [settings, setSettings] = useState(false)
  const showSettings = () => { setPeek(false); setSettings(true) }
  const [target, setTarget] = useState<Navigation>()
  const [prefill, setPrefill] = useState<{ text: string, done(): void }>()
  const [destination, setDestination] = useState<Destination>()
  const [newColor, setNewColor] = useState('')
  const selected = layout.panes[layout.focused]
  const machine = machines.find(m => m.host === selected.host) ?? machines[0]
  const fallback = color(undefined, machines[0].status, '#d97a4a')
  const accent = selected.thread ? color(machine.threads.get(selected.thread), machine.status) : newColor || fallback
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
      <span title={done.name}>已归档 {done.name}</span>
      <button onClick={() => store.archive(archive, false)}><Undo2 size={14} />撤销</button>
    </div>

  const online = machines[0].connection.state === 'online'
  useEffect(() => {
    if (!online || destination) return
    store.drafts.open('').then(draft => {
      setDestination(current => current ?? draft.data)
    }, () => setError('读取新建线程设置失败'))
  }, [store, online, destination])

  function compose(text?: string, split = false) {
    setPrefill(text ? { text, done: () => setPrefill(undefined) } : undefined)
    setLayout(current => split ? insert(current, current.focused + 1, blank) : open(current, blank))
    setTarget(undefined)
    setPeek(false)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane[data-new] .cm-content')?.focus({ preventScroll: true }))
  }

  function toggle() {
    clearTimeout(peekTimer.current)
    if (narrow) return setPeek(value => !value)
    setPeek(false)
    setCollapsed(prev => !prev)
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
    function navigate(event: Event) {
      const item = (event as CustomEvent<Navigation>).detail
      const index = store.getSnapshot().find(machine => machine.host === item.host)
      const thread = item.thread && index?.threads.get(item.thread)
      if (thread && index?.connection.state === 'online' && due(thread, Date.now())) {
        store.send({ ...threadRef(index, thread), op: 'thread.snooze', until: '' })
      }
      setLayout(current => {
        if (!item.replace) return open(current, item, item.newPane)
        const i = current.panes.findIndex(p => p.host === item.host && p.thread === item.replace)
        return i < 0 ? open(current, item, true) : replace(current, i, item)
      })
      setTarget(item.message || item.seq !== undefined || item.request ? item : undefined)
      setPeek(false)
    }
    window.addEventListener('lumi-open', navigate)
    window.addEventListener('keydown', key, true)
    window.addEventListener('lumi-error', notify)
    return () => {
      window.removeEventListener('lumi-open', navigate)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('lumi-error', notify)
      clearTimeout(timer)
      clearTimeout(peekTimer.current)
    }
  }, [])

  if (layout.panes.some(p => !machines.some(m => m.host === p.host))) {
    setLayout(restore(layout, machines.map(m => m.host)))
    return null
  }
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
    <aside aria-label="侧边栏" inert={!visible} onPointerLeave={() => { if (!resizing) setPeek(false) }}>
      <header>
        <button className="toggle" aria-label={collapsed && !narrow ? '固定侧边栏' : '折叠侧边栏'}
          title={mac ? '⌘B' : 'Ctrl+B'} onClick={toggle}>
          {collapsed && !narrow ? <PanelLeftOpen /> : <PanelLeftClose />}
        </button>
      </header>
      <button className="search" onClick={() => window.dispatchEvent(new Event('lumi-search'))}>
        <Search size={15} />搜索或新建…<kbd>{mac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <ThreadTree store={store} layout={layout} mac={mac} />
      {visible && notice}
      <footer>
        <button aria-label="新建线程" title={'新建线程（' + (mac ? '⌘N' : 'Ctrl N') + '）'} onClick={() => compose()}><Plus size={18} /></button>
        <button aria-label="设置" title={mac ? '⌘,' : 'Ctrl+,'} onClick={showSettings}><Settings /></button>
      </footer>
      {!collapsed && <ResizeHandle className="resize" label="调整侧边栏宽度" min={sidebarWidth.min} max={limit}
        width={width} onDragging={setResizing} measure={() => delta => setWidth(Math.min(limit, fitSidebar(width + delta)))}
        reset={() => setWidth(sidebarWidth.initial)} />}
    </aside>
    {!visible && notice}
    <main>{state.loading ? <div className="card">正在读取布局…</div> :
      <Strip store={store} machines={machines} state={state} target={target}
        newColor={newColor || fallback} onNewColor={setNewColor} prefill={prefill}
        onDestination={setDestination} />}</main>
    <CommandBar store={store} machines={machines} mac={mac} layout={layout} setLayout={setLayout}
      compose={compose} toggle={toggle} destination={destination} settings={showSettings} />
    <SettingsDialog store={store} machines={machines} mac={mac} open={settings} close={() => setSettings(false)} />
    {error && <div className="error" role="alert">{error}</div>}
  </div></Reading>
}
