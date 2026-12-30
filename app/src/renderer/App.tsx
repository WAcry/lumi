import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { PanelLeftClose, PanelLeftOpen, Plus, Search, Settings } from 'lucide-react'
import { color } from '../shared/sidebar'
import type { IndexStore } from './indexStore'
import { Density } from './density'
import { SettingsDialog } from './settings/SettingsDialog'
import { ThreadTree } from './ThreadTree'
import { Strip } from './strip/Strip'
import { blank, insert, open, restore, view, type Address, type Pane } from './strip/layout'
import { useLayout } from './strip/useLayout'
import type { Target } from './threadStore'
import { CommandBar } from './commands/CommandBar'
import { draftKey, type Destination } from './composer/Composer'

type Navigation = Target & Address & { newPane?: boolean, view?: Pane['view'], command?: { text: string } }

interface Props {
  store: IndexStore
  mac: boolean
}

export function App({ store, mac }: Props) {
  const preferences = useSyncExternalStore(store.subscribe, store.getPreferences)
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const state = useLayout(store, machines[0].connection.state === 'online')
  const { layout, setLayout } = state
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
  const [width, setWidth] = useState(240)
  const [collapsed, setCollapsed] = useState(false)
  const [peek, setPeek] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [error, setError] = useState('')
  const peekTimer = useRef<number>(undefined)
  const visible = !collapsed || peek

  const online = machines[0].connection.state === 'online'
  useEffect(() => {
    if (!online || destination) return
    store.bridge.command<Destination | null>('', 'prefs.get', { key: draftKey }).then(value => {
      if (value) setDestination(current => current ?? value)
    }, () => setError('读取新建线程设置失败'))
  }, [store, online, destination])

  function compose(text?: string, split = false) {
    setPrefill(text ? { text, done: () => setPrefill(undefined) } : undefined)
    setLayout(current => split ? insert(current, current.focused + 1, blank) : open(current, blank))
    setTarget(undefined)
    setPeek(false)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane[data-new] .cm-content')?.focus({ preventScroll: true }))
  }

  useEffect(() => {
    // Terminal text belongs to this view change only, never to a later remount.
    if (target?.command) setTarget(undefined)
  }, [target])

  function toggle() {
    clearTimeout(peekTimer.current)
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
      setLayout(current => {
        const layout = open(current, item, item.newPane)
        if (item.request || item.message || item.seq) return view(layout, 'chat')
        return item.view ? view(layout, item.view) : layout
      })
      setTarget(item.message || item.seq || item.request || item.command ? item : undefined)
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
    '--accent': accent, '--default-accent': fallback, '--frame-color': accent, '--width': width + 'px',
  } as CSSProperties
  return <Density value={preferences.density}><div className="frame" style={style} data-mac={mac} data-collapsed={collapsed}
    data-peek={peek} data-resizing={resizing}>
    <div className="drag-region" />
    {collapsed && !peek && <>
      <div className="edge" onPointerEnter={() => {
        peekTimer.current = window.setTimeout(() => setPeek(true), 160)
      }} onPointerLeave={() => clearTimeout(peekTimer.current)} />
      <button className="toggle reveal" aria-label="展开侧边栏" onClick={toggle}><PanelLeftOpen /></button>
    </>}
    <aside aria-label="侧边栏" inert={!visible} onPointerLeave={() => { if (!resizing) setPeek(false) }}>
      <header>
        <button className="toggle" aria-label={collapsed ? '固定侧边栏' : '折叠侧边栏'}
          title={mac ? '⌘S' : 'Ctrl+S'} onClick={toggle}>
          {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
        </button>
      </header>
      <button className="search" onClick={() => window.dispatchEvent(new Event('lumi-search'))}>
        <Search size={15} />搜索或新建…<kbd>{mac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <ThreadTree store={store} selected={selected} />
      <footer>
        <button aria-label="新建线程" title={'新建线程（' + (mac ? '⌘N' : 'Ctrl N') + '）'} onClick={() => compose()}><Plus size={18} /></button>
        <button aria-label="设置" title={mac ? '⌘,' : 'Ctrl+,'} onClick={showSettings}><Settings /></button>
      </footer>
      <div className="resize" role="separator" aria-orientation="vertical" aria-label="调整侧边栏宽度"
        aria-valuemin={200} aria-valuemax={400} aria-valuenow={width}
        onPointerDown={e => {
          if (e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          setResizing(true)
        }}
        onPointerMove={e => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(Math.max(200, Math.min(400, e.clientX - 6)))
        }}
        onLostPointerCapture={() => setResizing(false)}
      />
    </aside>
    <main>{state.loading ? <div className="card">正在读取布局…</div> :
      <Strip store={store} machines={machines} state={state} target={target}
        newColor={newColor || fallback} onNewColor={setNewColor} prefill={prefill}
        onDestination={setDestination} />}</main>
    <CommandBar store={store} machines={machines} mac={mac} layout={layout} setLayout={setLayout}
      compose={compose} toggle={toggle} destination={destination} settings={showSettings} />
    <SettingsDialog store={store} machines={machines} mac={mac} open={settings} close={() => setSettings(false)} />
    {error && <div className="error" role="alert">{error}</div>}
  </div></Density>
}
