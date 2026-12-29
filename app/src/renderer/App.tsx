import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { PanelLeftClose, PanelLeftOpen, Plus, Search, Settings } from 'lucide-react'
import { color } from '../shared/sidebar'
import type { IndexStore } from './indexStore'
import { ThreadTree } from './ThreadTree'
import { Strip } from './strip/Strip'
import { blank, focus, open, type Address } from './strip/layout'
import { useLayout } from './strip/useLayout'
import type { Target } from './threadStore'

interface Props {
  store: IndexStore
  mac: boolean
}

export function App({ store, mac }: Props) {
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const state = useLayout(store, machines[0].connection.state === 'online')
  const { layout, setLayout } = state
  const [target, setTarget] = useState<Target & Address>()
  const [newColor, setNewColor] = useState('')
  const selected = layout.panes[layout.focused]
  const machine = machines.find(m => m.host === selected.host)!
  const fallback = color(undefined, machines[0].status, '#d97a4a')
  const accent = selected.thread ? color(machine.threads.get(selected.thread), machine.status) : newColor || fallback
  const [width, setWidth] = useState(240)
  const [collapsed, setCollapsed] = useState(false)
  const [peek, setPeek] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [error, setError] = useState('')
  const peekTimer = useRef<number>(undefined)
  const visible = !collapsed || peek

  function compose() {
    setLayout(current => open(current, blank))
    setTarget(undefined)
    setPeek(false)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane[data-new] .cm-content')?.focus({ preventScroll: true }))
  }

  function toggle() {
    clearTimeout(peekTimer.current)
    setPeek(false)
    setCollapsed(prev => !prev)
  }

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.ctrlKey && e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault()
        e.stopPropagation()
        setLayout(current => focus(current, current.focused + (e.key === 'ArrowLeft' ? -1 : 1)))
        requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane[data-focused=true]')?.focus({ preventScroll: true }))
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (!e.repeat) toggle()
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n' && !e.repeat) {
        e.preventDefault()
        compose()
      }
      if (e.key === 'Escape') setPeek(false)
    }
    let timer: number
    function notify(event: Event) {
      clearTimeout(timer)
      setError((event as CustomEvent<string>).detail)
      timer = window.setTimeout(() => setError(''), 4500)
    }
    function navigate(event: Event) {
      const item = (event as CustomEvent<Address & Target & { newPane?: boolean }>).detail
      setLayout(current => open(current, item, item.newPane))
      setTarget(item.message || item.request ? item : undefined)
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

  const style = {
    '--accent': accent, '--default-accent': fallback, '--frame-color': accent, '--width': width + 'px',
  } as CSSProperties
  return <div className="frame" style={style} data-mac={mac} data-collapsed={collapsed}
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
      <button className="search" aria-disabled="true">
        <Search size={15} />搜索或新建…<kbd>{mac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <ThreadTree store={store} selected={selected} />
      <footer>
        <button aria-label="新建线程" title={'新建线程（' + (mac ? '⌘N' : 'Ctrl N') + '）'} onClick={compose}><Plus size={18} /></button>
        <button aria-label="设置" aria-disabled="true"><Settings /></button>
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
        newColor={newColor || fallback} onNewColor={setNewColor} />}</main>
    {error && <div className="error" role="alert">{error}</div>}
  </div>
}
