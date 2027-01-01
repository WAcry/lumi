import { useLayoutEffect, useRef, useState, type CSSProperties, type Dispatch, type PointerEvent, type SetStateAction } from 'react'
import { Maximize2, PanelBottomClose, X } from 'lucide-react'
import { color, status, threadRef, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { BlockMemory } from '../pane/blockState'
import { Pane } from '../pane/Pane'
import type { Target } from '../threadStore'
import { StatusIcon } from '../StatusIcon'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { anchor, margins, resolve, snap, stretch, vacancy, type Area, type Rect } from './floating'
import { anchorKey, dismissFloat, dock, float, frontmost, key, minWidth, same, setBox, shelve, type Address, type Float, type Layout } from './layout'
import type { useLayout } from './useLayout'
import './floats.css'

const handles = ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw']

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  state: ReturnType<typeof useLayout>
  target?: Target & Address
}

// Picture-in-picture windows over the columns. Each one is a live pane in a
// small frame, so a reply or an approval works the same way in both.
export function Floats({ store, machines, state, target }: Props) {
  const { layout, setLayout } = state
  const { floats } = layout
  const layer = useRef<HTMLDivElement>(null)
  const [area, setArea] = useState<Area>()
  useLayoutEffect(() => {
    const el = layer.current!
    function measure() {
      const width = el.clientWidth, height = el.clientHeight
      if (width && height) setArea(old => old?.width === width && old.height === height ? old : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  // A new window takes a free spot before the first paint, and keeps it
  // when others come and go.
  useLayoutEffect(() => {
    if (!area || !floats?.some(p => !p.box)) return
    setLayout(current => {
      const placed = (current.floats ?? []).flatMap(p => p.box ? [resolve(p.box, area)] : [])
      return { ...current, floats: current.floats?.map(p => {
        if (p.box) return p
        const spot = vacancy(placed, area)
        placed.push(spot)
        return { ...p, box: anchor(spot, area) }
      }) }
    })
  }, [area, floats, setLayout])

  const front = frontmost(layout)
  const order = floats?.toSorted((a, b) => a.z - b.z)
  const rects = new Map(area && floats?.flatMap(p => p.box ? [[key(p), resolve(p.box, area)] as const] : []))
  const { left, right } = area ? margins([...rects.values()], area, layout.panes.map(p => p.width), minWidth) : { left: 0, right: 0 }
  useLayoutEffect(() => {
    const strip = layer.current!.parentElement!
    strip.toggleAttribute('data-room', left + right > 0)
    strip.style.setProperty('--left', Math.max(20, left) + 'px')
    strip.style.setProperty('--right', Math.max(20, right) + 'px')
  }, [left, right])
  return <div className="floats" ref={layer}>
    {area && floats?.map(item => {
      const index = machines.find(m => m.host === item.host)
      const rect = rects.get(key(item))
      if (!index?.threads.has(item.thread) || !rect) return null
      const others = () => floats.flatMap(p => p === item ? [] : rects.get(key(p)) ?? [])
      return <FloatWindow key={key(item)} {...{ store, state, item, index, rect, area, others, setLayout }}
        target={target && same(target, item) ? target : undefined}
        depth={order!.indexOf(item)} focused={!!layout.floating && item === front} />
    })}
  </div>
}

function FloatWindow({ store, state, item, index, rect, area, others, depth, focused, target, setLayout }: {
  store: IndexStore, state: ReturnType<typeof useLayout>, item: Float, index: MachineIndex, rect: Rect, area: Area
  others(): Rect[], depth: number, focused: boolean, target?: Target, setLayout: Dispatch<SetStateAction<Layout>>
}) {
  const box = useRef<HTMLElement>(null)
  const gesture = useRef<{ x: number, y: number, from: Rect, handle?: string, next?: Rect, stow?: boolean }>(undefined)
  const [menu, setMenu] = useState<MenuState>()
  const thread = index.threads.get(item.thread)!
  const name = thread.name || thread.id
  const online = index.connection.state === 'online'
  const current = online ? status(thread, Date.now()) : { icon: '', text: '离线' }
  const accent = color(thread, index.status)
  const close = () => setLayout(layout => dismissFloat(layout, item))
  const expand = () => setLayout(layout => dock(layout, item))
  const raise = () => setLayout(layout => layout.floating && same(frontmost(layout)!, item) ? layout : float(layout, item, true))

  // Write the geometry straight to the element while it moves. Committing
  // every step to the layout would render each open conversation again.
  function draw({ x, y, width, height }: Rect) {
    Object.assign(box.current!.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' })
  }
  function start(e: PointerEvent, handle?: string) {
    if (e.button || !e.isPrimary || (e.target as Element).closest('button')) return
    gesture.current = { x: e.clientX, y: e.clientY, from: rect, handle }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  function move(e: PointerEvent) {
    const g = gesture.current
    if (!g || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const dx = e.clientX - g.x, dy = e.clientY - g.y
    if (!g.next && Math.hypot(dx, dy) < 4) return
    box.current!.dataset.moving = ''
    g.next = g.handle ? stretch(g.from, g.handle, dx, dy, area)
      : snap({ ...g.from, x: g.from.x + dx, y: g.from.y + dy }, others(), area)
    draw(g.next)
    if (g.handle) return
    // The shelf is right below. Show it as a target on the way there.
    const room = box.current!.parentElement!.getBoundingClientRect().bottom - e.clientY
    g.stow = room < 14
    const root = document.documentElement
    root.toggleAttribute('data-moving-float', room < 120)
    root.toggleAttribute('data-over-shelf', g.stow)
  }
  function end(cancelled = false) {
    const g = gesture.current
    gesture.current = undefined
    delete box.current!.dataset.moving
    document.documentElement.removeAttribute('data-moving-float')
    document.documentElement.removeAttribute('data-over-shelf')
    if (!g?.next) return
    if (cancelled) draw(g.from)
    else if (g.stow) setLayout(layout => shelve(layout, item))
    else {
      // Settle a window that was let go outside onto the nearest edge.
      const next = anchor(g.next, area)
      draw(resolve(next, area))
      setLayout(layout => setBox(layout, item, next))
    }
  }
  return <section className="card pane float" ref={box} tabIndex={-1} aria-label={'画中画 · ' + name}
    data-host={item.host} data-thread={item.thread} data-focused={focused}
    style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height, zIndex: depth, '--accent': accent } as CSSProperties}
    onPointerDownCapture={e => { if (!(e.target as Element).closest('.float-actions')) raise() }}
    onFocusCapture={e => { if (!e.target.closest('.float-actions')) raise() }}>
    <BlockMemory><Pane compact host={item.host} threadId={item.thread} store={store} focused={focused} target={target} close={close}
      anchor={state.anchors.get(anchorKey(item))} remember={value => state.remember(anchorKey(item), value)}
      bar={<div className="float-bar" tabIndex={0} role="group" aria-label={'移动画中画 ' + name}
        title={name + '\n拖动可移动，双击放回窗格'}
        onPointerDown={start} onPointerMove={move} onPointerUp={() => end()} onPointerCancel={() => end(true)}
        onDoubleClick={e => { if (!(e.target as Element).closest('button')) expand() }}
        onContextMenu={e => {
          e.preventDefault()
          setMenu({ index, thread, x: e.clientX, y: e.clientY, place: { dock: expand, stow: () => setLayout(layout => shelve(layout, item)) } })
        }}
        onKeyDown={e => {
          if (e.target !== e.currentTarget || !e.key.startsWith('Arrow') || e.ctrlKey || e.metaKey || e.altKey) return
          e.preventDefault()
          const step = e.shiftKey ? 64 : 16
          const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0
          const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0
          setLayout(layout => setBox(layout, item, anchor(resolve({ ...rect, x: rect.x + dx, y: rect.y + dy }, area), area)))
        }}>
        <StatusIcon icon={current.icon} />
        <bdi>{name}</bdi>
        <span className="pane-status" data-icon={current.icon}>{[item.host, current.icon === 'running' ? '' : current.text].filter(Boolean).join(' · ')}</span>
        <div className="float-actions">
          <button title="收纳到底部" aria-label={'收纳 ' + name} onClick={() => setLayout(layout => shelve(layout, item))}>
            <PanelBottomClose size={14} /></button>
          <button title="放回窗格" aria-label={'放回窗格 ' + name} onClick={expand}><Maximize2 size={13} /></button>
          <button title="关闭" aria-label={'关闭画中画 ' + name} onClick={close}><X size={15} /></button>
        </div>
      </div>} /></BlockMemory>
    {handles.map(handle => <div key={handle} className="float-edge" data-edge={handle}
      onPointerDown={e => start(e, handle)} onPointerMove={move} onPointerUp={() => end()} onPointerCancel={() => end(true)} />)}
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </section>
}
