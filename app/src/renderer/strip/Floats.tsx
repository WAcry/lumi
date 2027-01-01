import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type PointerEvent, type SetStateAction } from 'react'
import { Maximize2, PanelBottomClose, X } from 'lucide-react'
import { color, status, threadRef, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { BlockMemory } from '../pane/blockState'
import { Pane } from '../pane/Pane'
import type { Target } from '../threadStore'
import { StatusIcon } from '../StatusIcon'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { anchor, margins, resolve, snap, stack, stretch, type Area, type Rect } from './floating'
import { activeFloat, anchorKey, dismissFloat, dock, float, frontmost, key, minWidth, same, setBoxes, shelve, type Address, type Float, type Layout } from './layout'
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
  const active = activeFloat(layout)
  const order = floats?.toSorted((a, b) => a.z - b.z)
  const rects = useMemo(() => {
    const rects = new Map<string, Rect>()
    if (!area) return rects
    for (const p of floats ?? []) if (p.box) rects.set(key(p), resolve(p.box, area))
    const loose = floats?.filter(p => !p.box) ?? []
    stack(loose.length, [...rects.values()], area).forEach((rect, i) => rects.set(key(loose[i]), rect))
    return rects
  }, [area, floats])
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
      // Moving one window must not move the rest, so the ones still placed
      // automatically settle too. The others keep the size they were given,
      // even while it doesn't fit.
      function place(next: Rect) {
        const box = anchor(next, area!)
        if (item.box && next.width === rect!.width) box.width = item.box.width
        if (item.box && next.height === rect!.height) box.height = item.box.height
        const loose = floats!.flatMap(p => p.box ? [] : [[key(p), anchor(rects.get(key(p))!, area!)] as const])
        setLayout(layout => setBoxes(layout, new Map([...loose, [key(item), box]])))
      }
      return <FloatWindow key={key(item)} {...{ store, state, item, index, rect, area, others, place, setLayout }}
        target={target && same(target, item) ? target : undefined}
        depth={order!.indexOf(item)} focused={item === active} />
    })}
  </div>
}

function FloatWindow({ store, state, item, index, rect, area, others, place, depth, focused, target, setLayout }: {
  store: IndexStore, state: ReturnType<typeof useLayout>, item: Float, index: MachineIndex, rect: Rect, area: Area
  others(): Rect[], place(rect: Rect): void, depth: number, focused: boolean, target?: Target, setLayout: Dispatch<SetStateAction<Layout>>
}) {
  const box = useRef<HTMLElement>(null)
  const gesture = useRef<{ x: number, y: number, from: Rect, handle?: string, next?: Rect, stow?: boolean }>(undefined)
  const [menu, setMenu] = useState<MenuState>()
  const thread = index.threads.get(item.thread)!
  const name = thread.name || thread.id
  const online = index.connection.state === 'online'
  const current = online ? status(thread, Date.now()) : { icon: '', text: '' }
  const accent = color(thread, index.status)
  const close = () => setLayout(layout => dismissFloat(layout, item))
  const expand = () => setLayout(layout => dock(layout, item))
  const raise = () => setLayout(layout => layout.active === anchorKey(item) && frontmost(layout)!.z === item.z ? layout : float(layout, item, true))

  // The window can go away under the pointer, by a shortcut for example.
  useEffect(() => () => { if (gesture.current) aim() }, [])
  function aim(near = false, over = false) {
    document.documentElement.toggleAttribute('data-moving-float', near)
    document.documentElement.toggleAttribute('data-over-shelf', over)
  }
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
    const near = box.current!.parentElement!.getBoundingClientRect().bottom - e.clientY < 120
    aim(near)
    const { left, right, top } = document.querySelector('.lift-targets')!.getBoundingClientRect()
    g.stow = near && e.clientX >= left && e.clientX <= right && e.clientY >= top
    aim(near, g.stow)
  }
  function end(cancelled = false) {
    const g = gesture.current
    gesture.current = undefined
    delete box.current!.dataset.moving
    aim()
    if (!g?.next) return
    if (cancelled) draw(g.from)
    else if (g.stow) setLayout(layout => shelve(layout, item))
    else {
      // Settle a window that was let go outside onto the nearest edge.
      const next = resolve(anchor(g.next, area), area)
      draw(next)
      place(next)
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
        title={[name, current.text, '拖动可移动，双击放回窗格'].filter(Boolean).join('\n')}
        onPointerDown={start} onPointerMove={move} onPointerUp={() => end()} onLostPointerCapture={() => end(true)}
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
          place(resolve({ ...rect, x: rect.x + dx, y: rect.y + dy }, area))
        }}>
        <StatusIcon icon={current.icon} />
        <bdi>{name}</bdi>
        {(item.host || !online) && <span className="pane-status">{[item.host, !online && '离线'].filter(Boolean).join(' · ')}</span>}
        <div className="float-actions">
          <button title="收纳到底部" aria-label={'收纳 ' + name} onClick={() => setLayout(layout => shelve(layout, item))}>
            <PanelBottomClose size={14} /></button>
          <button title="放回窗格" aria-label={'放回窗格 ' + name} onClick={expand}><Maximize2 size={13} /></button>
          <button title="关闭" aria-label={'关闭画中画 ' + name} onClick={close}><X size={15} /></button>
        </div>
      </div>} /></BlockMemory>
    {handles.map(handle => <div key={handle} className="float-edge" data-edge={handle}
      onPointerDown={e => start(e, handle)} onPointerMove={move} onPointerUp={() => end()} onLostPointerCapture={() => end(true)} />)}
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </section>
}
