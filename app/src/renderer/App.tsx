import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { PanelLeftClose, PanelLeftOpen, Plus, Search, Settings } from 'lucide-react'
import type { Appearance } from '../shared/messages'
import type { IndexStore } from './indexStore'
import { ThreadTree } from './ThreadTree'
import { color, NewPane, Pane } from './pane/Pane'
import type { Target } from './threadStore'

interface Props {
  store: IndexStore
  appearance: Appearance
  mac: boolean
}

export function App({ store, appearance, mac }: Props) {
  const [selected, select] = useState<Target & { host: string, thread: string }>()
  const accent = useSyncExternalStore(store.subscribe, () => selected
    ? color(appearance, selected.host, store.getSnapshot().find(m => m.host === selected.host)?.threads.get(selected.thread))
    : appearance.accent)
  const [width, setWidth] = useState(240)
  const [collapsed, setCollapsed] = useState(false)
  const [peek, setPeek] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [error, setError] = useState('')
  const peekTimer = useRef<number>(undefined)
  const visible = !collapsed || peek

  // With nothing open, the main area is the new-thread pane.
  function compose() {
    select(undefined)
    setPeek(false)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane[data-new] .cm-content')?.focus())
  }

  function toggle() {
    clearTimeout(peekTimer.current)
    setPeek(false)
    setCollapsed(prev => !prev)
  }

  useEffect(() => {
    function key(e: KeyboardEvent) {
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
    function open(event: Event) {
      select((event as CustomEvent).detail)
      setPeek(false)
    }
    window.addEventListener('lumi-open', open)
    window.addEventListener('keydown', key)
    window.addEventListener('lumi-error', notify)
    return () => {
      window.removeEventListener('lumi-open', open)
      window.removeEventListener('keydown', key)
      window.removeEventListener('lumi-error', notify)
      clearTimeout(timer)
      clearTimeout(peekTimer.current)
    }
  }, [])

  const style = { '--accent': accent, '--width': width + 'px' } as CSSProperties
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
      <ThreadTree store={store} appearance={appearance} selected={selected} />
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
    <main>{selected
      ? <Pane key={selected.host + '/' + selected.thread} store={store} appearance={appearance}
          host={selected.host} threadId={selected.thread} target={selected} close={() => select(undefined)} />
      : <NewPane store={store} created={(host, thread) => select({ host, thread })} />}</main>
    {error && <div className="error" role="alert">{error}</div>}
  </div>
}
