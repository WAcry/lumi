import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type Dispatch, type PointerEvent, type RefObject, type SetStateAction } from 'react'
import { Maximize2, PanelBottomClose, X } from 'lucide-react'
import { color, status, threadRef, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { BlockMemory } from '../pane/blockState'
import { NameField, Pane, useRename } from '../pane/Pane'
import type { Target } from '../threadStore'
import { glance } from '../preview/hover'
import { StatusIcon } from '../StatusIcon'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { anchor, covers, margins, resolve, snap, squeeze, stack, stretch, unfold, type Area, type Desk, type Rect } from './floating'
import { activeFloat, anchorKey, dismissFloat, dismissStowed, dock, float, frontmost, key, minWidth, open, same, setBoxes, shelve, type Address, type Float, type Layout } from './layout'
import type { useLayout } from './useLayout'
import './floats.css'

const handles = ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw']

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  state: ReturnType<typeof useLayout>
  target?: Target & Address
  // Look again at where the columns are.
  survey: RefObject<(() => void) | undefined>
}

// The place above the shelf, with the height there would be without it.
interface Place extends Desk, Area { full: number }

// Picture-in-picture windows over the columns. Each one is a live pane in a
// small frame, so a reply or an approval works the same way in both.
export function Floats({ store, machines, state, target, survey }: Props) {
  const { layout, setLayout } = state
  const { floats, stowed, panes } = layout
  const layer = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<Place>()
  function measure() {
    const { clientWidth: width, clientHeight: height } = layer.current!
    const frame = layer.current!.parentElement!, origin = frame.getBoundingClientRect()
    if (!width || !height) return
    const all = (selector: string) => Array.from(frame.querySelectorAll('.strip > .tile' + selector), el => {
      const { left, right, top } = el.getBoundingClientRect()
      return { left: Math.round(left - origin.left), right: Math.round(right - origin.left), top: Math.round(top - origin.top) }
    })
    const next = { width, height, full: frame.clientHeight, focused: layout.focused, columns: all(''), inputs: all(' .composer') }
    setPlace(old => JSON.stringify(old) === JSON.stringify(next) ? old : next)
  }
  const watching = useRef<(() => void)>(undefined)
  useLayoutEffect(() => {
    const seen = new WeakSet<Element>()
    const sizes = new ResizeObserver(() => survey.current?.())
    // An input box is replaced once its draft has loaded.
    const swaps = new MutationObserver(watch)
    function watch() {
      for (const el of layer.current!.parentElement!.querySelectorAll('.floats, .tile, .tile > .pane, .tile .composer')) {
        if (seen.has(el)) continue
        seen.add(el)
        if (el.matches('.pane')) swaps.observe(el, { childList: true })
        else sizes.observe(el)
      }
    }
    watching.current = watch
    return () => { sizes.disconnect(); swaps.disconnect() }
  }, [])
  useLayoutEffect(() => {
    survey.current = measure
    watching.current!()
  })
  const active = activeFloat(layout)
  const order = floats?.toSorted((a, b) => a.z - b.z)
  // Where the windows nobody has moved were last, to keep them there.
  const last = useRef({ place, at: new Map<string, number>() })
  const { rects, at } = useMemo(() => {
    const rects = new Map<string, Rect>(), at = new Map<string, number>()
    if (!place || !floats) return { rects, at }
    const { width, height, full, columns, focused } = place
    const area = { width, height: full }, before = last.current
    const inputs = place.inputs.map(i => ({ ...i, top: squeeze({ x: 0, y: i.top, width: 0, height: 0 }, height, full).y }))
    const fixed = floats.flatMap(p => p.box && !p.box.auto ? [resolve(p.box, area)] : [])
    const beside = stack([undefined], [], area)
    const scale = width / (before.place?.width ?? width)
    const desk = { columns, focused, inputs, resized: scale !== 1,
      roomy: margins([...fixed, ...beside], area, panes.map(p => p.width), minWidth).right > 0 }
    for (const p of floats) {
      const rect = p.box && resolve(p.box, area)
      if (rect && (!p.box!.auto || !before.at.has(key(p)) && !covers(rect, area, desk))) rects.set(key(p), rect)
    }
    const loose = floats.filter(p => !rects.has(key(p)))
    const x = (p: Float) => before.at.has(key(p)) ? before.at.get(key(p))! * scale : p.box && resolve(p.box, area).x
    stack(loose.map(x), [...rects.values()], area, desk).forEach((rect, i) => {
      rects.set(key(loose[i]), rect)
      at.set(key(loose[i]), rect.x)
    })
    // Ones put away together come back to the same lanes.
    for (const p of stowed ?? []) if (p.float && before.at.has(key(p))) at.set(key(p), before.at.get(key(p))! * scale)
    return { rects: new Map([...rects].map(([id, rect]) => [id, squeeze(rect, full, height)])), at }
  }, [place, floats, stowed, panes])
  // Let them glide to a new lane, but keep up with the edge of the app window.
  const resized = last.current.place?.width !== place?.width || last.current.place?.full !== place?.full
  useLayoutEffect(() => { last.current = { place, at } }, [place, at])
  const { left, right } = place ? margins([...rects.values()], place, panes.map(p => p.width), minWidth) : { left: 0, right: 0 }
  useLayoutEffect(() => {
    const strip = layer.current!.parentElement!
    strip.toggleAttribute('data-room', left + right > 0)
    strip.style.setProperty('--left', Math.max(20, left) + 'px')
    strip.style.setProperty('--right', Math.max(20, right) + 'px')
  }, [left, right])
  // A tag on the shelf unfolds under the pointer and folds again after it. It
  // keeps its place in the layout, and only stays once the user goes in.
  const hover = useSyncExternalStore(glance.subscribe, glance.getSnapshot)
  const tag = hover?.side === 'shelf' ? stowed?.find(p => p.host === hover.spot.host && p.thread === hover.spot.thread) : undefined
  useEffect(() => { if (hover?.side === 'shelf' && !tag) glance.hide() }, [hover, tag])
  const peek: Float | undefined = tag && { ...tag, z: 0 }
  // It lies over everything for a moment. Nothing makes room for it.
  const unfolded = peek && place && unfold(hover!.anchor.getBoundingClientRect().left - layer.current!.getBoundingClientRect().left,
    peek.box && resolve(peek.box, place), place)
  return <div className="floats" ref={layer} data-resized={resized || undefined}>
    {place && [...floats ?? [], ...peek ? [peek] : []].map(item => {
      const index = machines.find(m => m.host === item.host)
      const rect = item === peek ? unfolded : rects.get(key(item))
      if (!index?.threads.has(item.thread) || !rect) return null
      const others = () => floats?.flatMap(p => p === item ? [] : rects.get(key(p)) ?? []) ?? []
      // Moving one window must not move the rest, so the ones still placed
      // automatically keep their spot until they are in the way. The moved one
      // keeps the size it was given, even while it doesn't fit.
      function drop(next: Rect) {
        const { height, full } = place!, whole = { ...place!, height: full }
        const box = (r: Rect) => anchor(resolve(anchor(squeeze(r, height, full), whole), whole), whole)
        const own = box(next)
        const settled = squeeze(resolve(own, whole), full, height)
        if (item.box && next.width === rect!.width) own.width = item.box.width
        if (item.box && next.height === rect!.height) own.height = item.box.height
        const loose = (floats ?? []).flatMap(p => at.has(key(p)) ? [[key(p), { ...box(rects.get(key(p))!), auto: true }]] as const : [])
        for (const [id] of loose) last.current.at.delete(id)
        setLayout(layout => setBoxes(item === peek ? float(layout, item, true) : layout, new Map([...loose, [key(item), own]])))
        return settled
      }
      return <FloatWindow key={key(item)} {...{ store, state, item, index, rect, area: place, others, drop, setLayout }}
        target={target && same(target, item) ? target : undefined}
        depth={item === peek ? order?.length ?? 0 : order!.indexOf(item)} focused={item === active} peek={item === peek} />
    })}
  </div>
}

function FloatWindow({ store, state, item, index, rect, area, others, drop, depth, focused, peek, target, setLayout }: {
  store: IndexStore, state: ReturnType<typeof useLayout>, item: Float, index: MachineIndex, rect: Rect, area: Area
  others(): Rect[], drop(rect: Rect): Rect, depth: number, focused: boolean, peek: boolean, target?: Target, setLayout: Dispatch<SetStateAction<Layout>>
}) {
  const box = useRef<HTMLElement>(null)
  const gesture = useRef<{ x: number, y: number, from: Rect, handle?: string, next?: Rect, stow?: boolean }>(undefined)
  const [menu, setMenu] = useState<MenuState>()
  const { bar, editing, setEditing } = useRename()
  const thread = index.threads.get(item.thread)!
  const name = thread.name || thread.id
  const online = index.connection.state === 'online'
  const current = online ? status(thread, Date.now()) : { icon: '', text: '' }
  const accent = color(thread, index.status)
  const close = () => setLayout(layout => peek ? dismissStowed(layout, item) : dismissFloat(layout, item))
  const expand = () => setLayout(layout => peek ? open(layout, item) : dock(layout, item))
  const raise = () => setLayout(layout => layout.active === anchorKey(item) && frontmost(layout)!.z === item.z ? layout : float(layout, item, true))
  // Going into a folded one means it should stay, right where it is. Deciding
  // takes a single press. It leaves the window on the shelf, and the keyboard
  // in whatever box the user is writing in.
  const deciding = (target: Element) => !!target.closest('.decision :is(button, [type=radio], [type=checkbox]), .approval-bar')
  function enter(target: Element) {
    if (target.closest('.float-actions')) return
    if (!peek) return raise()
    if (deciding(target)) return
    glance.hide()
    drop(rect)
  }

  // The window can go away under the pointer, by a shortcut for example.
  useEffect(() => () => { if (gesture.current) aim() }, [])
  function aim(near = false, over = false) {
    document.documentElement.toggleAttribute('data-moving-float', near)
    document.documentElement.toggleAttribute('data-over-shelf', over)
  }
  // Write the geometry straight to the element while it moves. Committing
  // every step to the layout would render each open conversation again.
  const style = ({ x, y, width, height }: Rect) => ({ translate: x + 'px ' + y + 'px', width: width + 'px', height: height + 'px' })
  const draw = (rect: Rect) => Object.assign(box.current!.style, style(rect))
  function start(e: PointerEvent, handle?: string) {
    if (e.button || !e.isPrimary || (e.target as Element).closest('button, input')) return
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
    // Settle a window that was let go outside onto the nearest edge.
    else draw(drop(g.next))
  }
  return <section className="card pane float" ref={box} tabIndex={-1} aria-label={'画中画 · ' + name}
    data-host={item.host} data-thread={item.thread} data-focused={focused} data-peek={peek}
    {...peek && { onPointerEnter: glance.stay, onPointerLeave: glance.leave }}
    style={{ ...style(rect), zIndex: depth, '--accent': accent } as CSSProperties}
    onPointerDownCapture={e => { if (!peek && !(e.target as Element).closest('.float-actions')) raise() }}
    onMouseDown={e => { if (peek && deciding(e.target as Element)) e.preventDefault() }}
    onFocusCapture={e => enter(e.target)}>
    <BlockMemory><Pane compact host={item.host} threadId={item.thread} store={store} focused={focused} target={target} close={close}
      anchor={state.anchors.get(anchorKey(item))} remember={value => { if (!peek) state.remember(anchorKey(item), value) }}
      bar={<div className="float-bar" ref={bar} tabIndex={0} role="group" aria-label={'移动画中画 ' + name}
        title={[name, current.text, '拖动可移动，双击放回窗格'].filter(Boolean).join('\n')}
        onPointerDown={start} onPointerMove={move} onPointerUp={() => end()} onLostPointerCapture={() => end(true)}
        onDoubleClick={e => { if (!(e.target as Element).closest('button, input')) expand() }}
        onContextMenu={e => {
          if (editing) return
          e.preventDefault()
          setMenu({ index, thread, x: e.clientX, y: e.clientY, place: { dock: expand, stow: () => setLayout(layout => shelve(layout, item)) } })
        }}
        onKeyDown={e => {
          if (e.target !== e.currentTarget || !e.key.startsWith('Arrow') || e.ctrlKey || e.metaKey || e.altKey) return
          e.preventDefault()
          const step = e.shiftKey ? 64 : 16
          const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0
          const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0
          drop({ ...rect, x: rect.x + dx, y: rect.y + dy })
        }}>
        <StatusIcon icon={current.icon} />
        {editing ? <NameField host={item.host} thread={thread} store={store} close={() => setEditing(false)} /> : <bdi>{name}</bdi>}
        {(item.host || !online) && <span className="pane-status">{[item.host, !online && '离线'].filter(Boolean).join(' · ')}</span>}
        <div className="float-actions">
          {!peek && <button title="收纳到底部" aria-label={'收纳 ' + name} onClick={() => setLayout(layout => shelve(layout, item))}>
            <PanelBottomClose size={14} /></button>}
          <button title="放回窗格" aria-label={'放回窗格 ' + name} onClick={expand}><Maximize2 size={13} /></button>
          <button title="关闭" aria-label={'关闭画中画 ' + name} onClick={close}><X size={15} /></button>
        </div>
      </div>} /></BlockMemory>
    {handles.map(handle => <div key={handle} className="float-edge" data-edge={handle}
      onPointerDown={e => start(e, handle)} onPointerMove={move} onPointerUp={() => end()} onLostPointerCapture={() => end(true)} />)}
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </section>
}
