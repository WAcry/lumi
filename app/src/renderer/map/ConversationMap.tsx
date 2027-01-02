import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react'
import { Bell, X } from 'lucide-react'
import { related, status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { glance } from '../preview/hover'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { clearing, type Rect } from '../strip/floating'
import { activeFloat, type Layout } from '../strip/layout'
import { useSplitLabel } from '../strip/useSplitLabel'
import { useReminderClock } from '../useReminderClock'
import { Card } from './Card'
import { alternate, ancestors, connector, connectors, fit, height, layout as arrange, margin, toward, width, type Folds, type MapNode } from './layout'
import type { Target } from './useMap'
import './map.css'

// Below this a digest is too small to read. Show titles instead.
const readable = .8
// The zoom steps at which the cards are laid out again.
const level = (scale: number) => Math.round(Math.log(scale) / .25) + (scale < readable ? -.5 : 0)
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(n, high))
// How much of the family stays on screen, however far the canvas is moved.
const grip = 120
// Opening a conversation leaves the map. Remember what was folded.
let folding: Folds = new Map()
const waits = (n: MapNode) => !!n.thread.inbox?.some(item => item.request)
const directions: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
}

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  target: Target
  layout: Layout
  // Take the focus back from a picture-in-picture window.
  ground(): void
  close(): void
}

export function ConversationMap({ store, machines, target, layout, ground, close }: Props) {
  const floating = !!activeFloat(layout)
  const index = machines.find(m => m.host === target.host && m.connection.machine?.id === target.machine)
  const viewport = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const split = useSplitLabel()
  const now = useReminderClock(machines)
  const [area, setArea] = useState<{ width: number, height: number }>()
  const { columns, rows } = fit(area ?? { width: 0, height: 0 })
  const [folds, setFolds] = useState(folding)
  const graph = useMemo(() => index && arrange(index, target.thread, related, { columns, rows }, folds),
    [index, target.thread, columns, rows, folds])
  // The zoom the cards are laid out for, and the one on screen.
  const [scale, setScale] = useState<number>()
  const live = useRef(1)
  const [id, setId] = useState(target.thread)
  const [hover, setHover] = useState<string>()
  const [menu, setMenu] = useState<MenuState>()
  const [view, setView] = useState({ left: 0, top: 0, right: 0, bottom: 0 })
  // Points on the canvas and where they must stay on screen through the next
  // change of zoom, size or arrangement. The first one still there counts.
  const pin = useRef<{ id?: string, x: number, y: number, left: number, top: number }[]>([])
  const sized = useRef<typeof area>(undefined)
  // Where to go once the next arrangement is on screen.
  const wanted = useRef<string>(target.thread)
  let selected = graph && (graph.byId.get(id) ?? graph.origin)
  while (selected && !selected.shown) selected = selected.parent
  const whole = graph && area ? Math.min((area.width - 2 * margin) / graph.width, (area.height - 2 * margin) / graph.height, 1) : 1

  useLayoutEffect(() => { if (!graph) close() }, [graph])
  useLayoutEffect(() => {
    const el = viewport.current!
    function measure() {
      const { clientWidth: width, clientHeight: height } = el
      if (width && height) setArea(old => old?.width === width && old.height === height ? old : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  // Open on the current conversation. Show the whole family if its text
  // stays readable, and full-size cards otherwise.
  if (area && scale === undefined) setScale(live.current = whole >= .88 ? whole : 1)

  function look() {
    const box = viewport.current!.getBoundingClientRect(), at = surface.current!.getBoundingClientRect()
    return { left: at.left - box.left, top: at.top - box.top }
  }
  function measure() {
    if (!graph || !area || !surface.current) return
    const at = look(), scale = live.current
    const cell = (n: number, size: number) => Math.floor(n / size) * size
    const next = {
      left: cell(-at.left / scale, width / 2) - width, top: cell(-at.top / scale, height / 2) - height,
      right: cell((area.width - at.left) / scale, width / 2) + width, bottom: cell((area.height - at.top) / scale, height / 2) + height,
    }
    setView(old => Object.entries(next).every(([k, v]) => old[k as keyof typeof old] === v) ? old : next)
    // Hold on to the card being read, or to the one in the middle.
    const x = (area.width / 2 - at.left) / scale - width / 2, y = (area.height / 2 - at.top) / scale - height / 2
    const onscreen = (n: MapNode) => n.x + width > -at.left / scale && n.y + height > -at.top / scale &&
      n.x < (area.width - at.left) / scale && n.y < (area.height - at.top) / scale
    keep(onscreen(selected!) ? selected! : graph.nodes.reduce((a, b) =>
      Math.hypot(b.x - x, b.y - y) < Math.hypot(a.x - x, a.y - y) ? b : a))
  }
  function keep(node: MapNode) {
    const at = look(), scale = live.current
    pin.current = [...ancestors(node)].map(({ id, x, y }) => ({ id, x, y, left: x * scale + at.left, top: y * scale + at.top }))
  }
  // Picture-in-picture windows hide a part of the map. Bring cards to the
  // part beside them, if it's wide enough for one.
  function windows(): Rect[] {
    const { left, top } = viewport.current!.getBoundingClientRect()
    return Array.from(document.querySelectorAll('.float'), el => {
      const r = el.getBoundingClientRect()
      return { x: r.left - left, y: r.top - top, width: r.width, height: r.height }
    })
  }
  function open() {
    const space = clearing(windows(), area!)
    return space.right - space.left >= width * live.current + 2 * margin ? space : { left: 0, right: area!.width }
  }
  function reveal(node: MapNode) {
    const at = look(), edge = 14, scale = live.current
    const left = node.x * scale + at.left, top = node.y * scale + at.top
    const right = left + width * scale, bottom = top + height * scale
    const covered = windows().some(w => w.x < right && w.x + w.width > left && w.y < bottom && w.y + w.height > top)
    const space = covered || left < edge || right > area!.width - edge ? open() : { left: 0, right: area!.width }
    viewport.current!.scrollBy(left < space.left + edge ? left - space.left - edge : Math.max(0, right + edge - space.right),
      top < edge ? top - edge : Math.max(0, bottom + edge - area!.height))
    measure()
  }
  // Put a card in the middle, without leaving one side empty while there is
  // more of the family on the other. Center a family that fits.
  function center(node: MapNode) {
    const at = look(), scale = live.current, space = open()
    const place = (middle: number, size: number, room: number) => {
      const free = room - size * scale - margin
      return free >= margin ? (free + margin) / 2 : clamp(room / 2 - middle * scale, free, margin)
    }
    viewport.current!.scrollBy(at.left - space.left - place(node.x + width / 2, graph!.width, space.right - space.left),
      at.top - place(node.y + height / 2, graph!.height, area!.height))
    measure()
  }
  function fold(next: Map<string, 'all' | 'none'>) { setFolds(folding = next) }
  function show(node: MapNode) {
    const next = new Map(folds)
    for (const n of ancestors(node)) if (n.parent && !n.parent.children.includes(n)) next.set(n.parent.id, 'none')
    fold(next)
  }
  function hold() {
    const now = ({ id }: { id?: string }) => {
      const node = id ? graph!.byId.get(id) : undefined
      return node?.shown ? node : undefined
    }
    const p = pin.current.find(now) ?? pin.current[0], { x, y } = now(p) ?? p, at = look()
    viewport.current!.scrollBy(x * live.current + at.left - p.left, y * live.current + at.top - p.top)
  }
  // Paint each new level of detail at its own size.
  useLayoutEffect(() => { delete surface.current?.dataset.zooming }, [scale])
  useLayoutEffect(() => {
    if (!graph || !area || !scale) return
    const resized = sized.current !== area
    sized.current = area
    const next = wanted.current && graph.byId.get(wanted.current)
    if (next) {
      if (!next.shown) return show(next)
      wanted.current = ''
      center(next)
      return focus()
    }
    hold()
    // A card in view stays in view in a smaller window.
    if (resized && pin.current[0].id === selected!.id) reveal(selected!)
    else measure()
    // The card with the keyboard may be gone. Its parent takes over.
    if (selected!.id !== id && document.activeElement === document.body) focus()
  }, [graph, scale, area])
  // Hold on to the newly selected card from now on.
  useLayoutEffect(measure, [id])

  function focus() {
    surface.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus({ preventScroll: true })
  }
  const ready = !!graph && !!area
  useLayoutEffect(() => {
    if (!ready) return
    // The columns come back with the keyboard in the conversation on show.
    return () => void requestAnimationFrame(() => {
      if (document.activeElement !== document.body || document.querySelector('.map')) return
      const pane = document.querySelector<HTMLElement>('.pane[data-focused=true]')
      ;(pane?.querySelector<HTMLElement>('.cm-content') ?? pane)?.focus({ preventScroll: true })
    })
  }, [ready])
  function select(node: MapNode) {
    setId(node.id)
    reveal(node)
    requestAnimationFrame(focus)
  }
  function jump(node: MapNode) {
    setId(node.id)
    if (node.shown) center(node)
    else {
      wanted.current = node.id
      show(node)
    }
    requestAnimationFrame(focus)
  }
  function toggle(node: MapNode) {
    if (!node.folded && !node.children.length) return
    setId(node.id)
    keep(node)
    const next = new Map(folds)
    // Bring back what was there before, and those that are done after that.
    if (next.get(node.id) === 'all' && node.active) next.delete(node.id)
    else next.set(node.id, node.folded ? 'none' : 'all')
    fold(next)
    requestAnimationFrame(focus)
  }

  // The zoom before it settles on 100%, so that a slow pinch can leave it.
  const raw = useRef<number>(undefined)
  const settle = useRef<number>(undefined)
  // Scale the picture at once and lay out the cards again in larger steps.
  // Doing both on every notch can't keep up with a pinch.
  function zoom(next: number, x = area!.width / 2, y = area!.height / 2) {
    glance.hide()
    raw.current = clamp(next, .4, 1.5)
    const value = Math.abs(raw.current - 1) < .05 ? 1 : raw.current
    if (value === live.current) return
    const at = look(), box = surface.current!, canvas = box.parentElement!
    pin.current = [{ x: (x - at.left) / live.current, y: (y - at.top) / live.current, left: x, top: y }]
    live.current = value
    box.dataset.zooming = ''
    box.style.transform = 'scale(' + value + ')'
    Object.assign(canvas.style, { width: graph!.width * value + 'px', height: graph!.height * value + 'px' })
    hold()
    clearTimeout(settle.current)
    settle.current = window.setTimeout(() => {
      delete box.dataset.zooming
      setScale(value)
    }, 140)
    if (level(value) !== level(scale!)) setScale(value)
  }
  useEffect(() => () => clearTimeout(settle.current), [])
  function overview() {
    clearTimeout(settle.current)
    wanted.current = selected!.id
    setScale(raw.current = live.current = scale === 1 ? Math.max(whole, .4) : 1)
  }
  const wheel = useEffectEvent((e: WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    const box = viewport.current!.getBoundingClientRect()
    // A pinch sends many small steps, a mouse wheel a few large ones.
    zoom((raw.current ?? live.current) * Math.exp(-e.deltaY * (Math.abs(e.deltaY) < 40 ? .01 : .0022)), e.clientX - box.left, e.clientY - box.top)
  })
  const escape = useEffectEvent((e: globalThis.KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || (e.target as Element).closest?.('.float, dialog, aside')) return
    close()
  })
  useEffect(() => {
    const el = viewport.current!
    el.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('keydown', escape)
    return () => {
      el.removeEventListener('wheel', wheel)
      window.removeEventListener('keydown', escape)
    }
  }, [])

  function go(node: MapNode, to: 'open' | 'beside' | 'float' | 'fold') {
    if (to === 'fold') return toggle(node)
    const { host, connection } = index!
    const detail = { host, machine: connection.machine?.id, thread: node.id }
    if (to === 'float') {
      select(node)
      window.dispatchEvent(new CustomEvent('lumi-float', { detail }))
    } else window.dispatchEvent(new CustomEvent('lumi-open', { detail: { ...detail,
      newPane: to === 'beside', request: node.thread.inbox?.find(item => item.request)?.request!.id } }))
  }
  const how = (e: { shiftKey: boolean, ctrlKey: boolean, metaKey: boolean }) =>
    e.shiftKey ? 'float' : e.ctrlKey || e.metaKey ? 'beside' : 'open'
  function cardAt(target: EventTarget) {
    const card = (target as Element).closest<HTMLElement>('.map-card')
    return card ? graph?.byId.get(card.dataset.thread!) : undefined
  }
  // Nobody answers a request they can only see a part of. Bring it into view
  // first, or open it if a picture-in-picture window is in the way.
  function guard(e: MouseEvent) {
    const ask = (e.target as Element).closest('.map-ask')
    if (!ask || !(e.target as Element).closest('button')) return
    function seen() {
      const r = ask!.getBoundingClientRect(), box = viewport.current!.getBoundingClientRect()
      return r.left >= box.left && r.top >= box.top && r.right <= box.right && r.bottom <= box.bottom &&
        ![...document.querySelectorAll('.float')].some(el => {
          const f = el.getBoundingClientRect()
          return f.left < r.right && f.right > r.left && f.top < r.bottom && f.bottom > r.top
        })
    }
    if (seen()) return
    e.preventDefault()
    e.stopPropagation()
    const node = cardAt(e.target)!
    reveal(node)
    if (!seen()) go(node, 'open')
  }
  function click(e: MouseEvent) {
    const node = cardAt(e.target)
    const act = (e.target as Element).closest<HTMLElement>('[data-act]')?.dataset.act as Parameters<typeof go>[1] | undefined
    if (node && (act || !(e.target as Element).closest('.map-ask :is(button, input, label)'))) go(node, act ?? how(e))
  }
  function key(e: KeyboardEvent) {
    const from = e.target as HTMLElement
    if (e.nativeEvent.isComposing || e.altKey || !selected) return
    if (from.matches('input')) {
      if (e.key !== 'Escape') return
      focus()
    } else if (e.key in directions && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const next = toward(graph!.nodes, selected, ...directions[e.key])
      if (next) select(next)
    } else if (e.key === 'Home') jump(graph!.origin)
    else if (e.key === ' ' && from.matches('.map-card')) toggle(selected)
    else if (e.key === 'Enter' && from.matches('.map-card')) { if (!e.repeat) go(selected, how(e)) }
    else return
    e.preventDefault()
  }

  const drag = useRef<{ x: number, y: number, left: number, top: number }>(undefined)
  function start(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || e.pointerType === 'touch' || (e.target as Element).closest('button, input, label')) return
    const { scrollLeft: left, scrollTop: top } = e.currentTarget
    drag.current = { x: e.clientX, y: e.clientY, left, top }
  }
  function pan(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current, el = e.currentTarget
    if (!d) return
    // Capturing on the first real movement also keeps the release from
    // clicking the card under it.
    if (!el.hasPointerCapture(e.pointerId)) {
      if (!e.buttons) { drag.current = undefined; return }
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return
      el.setPointerCapture(e.pointerId)
      el.dataset.panning = ''
    }
    el.scrollTo(d.left + d.x - e.clientX, d.top + d.y - e.clientY)
  }
  function stop(e: PointerEvent<HTMLDivElement>) {
    drag.current = undefined
    delete e.currentTarget.dataset.panning
  }

  const lines = useMemo(() => graph && <g>{connectors(graph.nodes).map(({ link, d }, i) => <path key={i} data-link={link} d={d} />)}</g>, [graph])
  const active = hover ? graph?.byId.get(hover) : selected
  const trail = useMemo(() => active && {
    path: [...ancestors(active)].map(connector).join(''), others: active.others.map(p => alternate(active, p)).join(''),
  }, [active])

  const compact = !!scale && scale < readable
  const waiting = [...graph?.byId.values() ?? []].filter(waits)
  const online = index?.connection.state === 'online'
  return <section className="map" aria-label="Agent 地图"
    onFocusCapture={() => { if (floating) ground() }} onPointerDownCapture={() => { if (floating) ground() }}>
    <nav className="strip-nav" aria-label="地图" onMouseDown={e => e.preventDefault()}>
      <button aria-label="关闭地图" title="关闭地图 · Esc" onClick={close}><X size={15} /></button>
      <span>Agent 地图<small>{graph?.byId.size}</small></span>
      {waiting.length > 0 && <button className="map-waiting" title="下一个等你处理的会话"
        onClick={() => jump(waiting[(waiting.indexOf(selected!) + 1) % waiting.length])}>
        <Bell size={13} />等你处理 {waiting.length}
      </button>}
      {scale && (scale !== 1 || whole < 1) && <button title={scale === 1 ? '总览' : '还原到 100%'}
        onClick={overview}>{Math.round(scale * 100)}%</button>}
    </nav>
    <div className="map-viewport" ref={viewport} role="tree" aria-label="会话关系图" tabIndex={-1}
      onKeyDown={key} onScroll={() => { glance.hide(); measure() }} onClickCapture={guard} onClick={click}
      onMouseDown={e => { if (e.button === 1 || (e.target as Element).closest('[data-act]')) e.preventDefault() }}
      onAuxClick={e => { const node = cardAt(e.target); if (node && e.button === 1) go(node, 'beside') }}
      onPointerDown={start} onPointerMove={pan} onPointerUp={stop} onLostPointerCapture={stop}
      onPointerOver={e => setHover(cardAt(e.target)?.id)} onPointerLeave={() => setHover(undefined)}
      onFocus={e => { const node = cardAt(e.target); if (node) setId(node.id) }}
      onContextMenu={e => {
        const node = cardAt(e.target)
        if (!node) return
        e.preventDefault()
        glance.hide()
        setMenu({ index: index!, thread: node.thread, x: e.clientX, y: e.clientY, map: true, beside: () => go(node, 'beside') })
      }}>
      {graph && area && scale && <div className="map-canvas" style={{ width: graph.width * scale, height: graph.height * scale,
        padding: (area.height - grip) + 'px ' + (area.width - grip) + 'px' }}>
        <div className="map-surface" ref={surface} data-compact={compact || undefined}
          style={{ width: graph.width, height: graph.height, transform: 'scale(' + scale + ')', '--scale': scale } as React.CSSProperties}>
          <svg className="map-lines" aria-hidden="true">
            {lines}
            {trail && <g className="map-trail"><path d={trail.path} /><path data-link="fork" d={trail.others} /></g>}
          </svg>
          {graph.nodes.map(n => {
            if (n !== selected && (n.x + width < view.left || n.x > view.right || n.y + height < view.top || n.y > view.bottom)) return null
            const state = n.thread.archived ? { icon: '', text: '已搞定' } : online ? status(n.thread, now) : { icon: '', text: '离线' }
            return <Card key={n.id} store={store} index={index!} thread={n.thread} x={n.x} y={n.y} level={n.depth + 1}
              icon={state.icon} state={state.icon === 'running' ? '' : state.text} current={n === graph.origin}
              selected={n === selected} compact={compact}
              folded={n.folded ? n.folded.count : n.children.length ? 0 : undefined} open={n.children.length > 0}
              urgent={n.folded?.waiting ? 'waiting' : n.folded?.running ? 'running' : undefined} beside={split.title} />
          })}
        </div>
      </div>}
    </div>
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </section>
}
