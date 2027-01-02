import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent, type RefObject, type WheelEvent as Wheel } from 'react'
import { Maximize2, Minimize2, PictureInPicture2, Pin, X } from 'lucide-react'
import { identity, isUnread } from '../../shared/library'
import type { Summary } from '../../shared/messages'
import { color, status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { BlockMemory } from '../pane/blockState'
import { NameField, Pane, useRename } from '../pane/Pane'
import type { Target } from '../threadStore'
import { StatusIcon } from '../StatusIcon'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { anchor, aside, covers, gather, margins, overlaps, resolve, room, snap, stack, stretch, tagged, tagSize, unfold, type Area, type Desk, type Rect } from './floating'
import { activeFloat, anchorKey, dismissFloat, dock, float, focus, fold, key, minWidth, raise, same, setBoxes, type Address, type Box, type Float, type Layout } from './layout'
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
  // Change the layout and take the keyboard to what is then in use.
  travel(change: (layout: Layout) => Layout): void
}

interface Place extends Desk, Area {}
const pair = (a: string, b: string) => a < b ? a + ' ' + b : b + ' ' + a

// A window that opens and closes under the pointer, without a click. It stays
// while something in it is being pressed or a menu is open.
function usePeek() {
  const [peek, setPeek] = useState<string>()
  const timer = useRef<number>(undefined)
  // Just folded under the pointer. That isn't a wish to open it again.
  const spent = useRef<string>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return {
    peek,
    over(id: string) {
      clearTimeout(timer.current)
      if (id !== spent.current && id !== peek) timer.current = window.setTimeout(() => setPeek(id), 130)
    },
    // A tag that is pressed may be dragged, so it must not open meanwhile.
    hold() {
      clearTimeout(timer.current)
      setPeek(undefined)
    },
    out() {
      clearTimeout(timer.current)
      spent.current = undefined
      if (!peek) return
      timer.current = window.setTimeout(function settle() {
        // What is pressed counts as under the pointer until after it is let go.
        if (document.querySelector('.float[data-folded]:is(:hover, :active), dialog[open], :popover-open')) timer.current = window.setTimeout(settle, 200)
        else setPeek(undefined)
      }, 220)
    },
    fold(id: string) {
      clearTimeout(timer.current)
      spent.current = id
      setPeek(undefined)
      timer.current = window.setTimeout(() => { if (!document.querySelector('.float-tag:hover')) spent.current = undefined }, 250)
    },
  }
}

// Picture-in-picture windows over the columns. Each one is a live pane in a
// small frame, so a reply or an approval works the same way in both. Folded,
// it leaves a tag in its place and gives the space back.
export function Floats({ store, machines, state, target, survey, travel }: Props) {
  const { layout, setLayout } = state
  const { floats, panes } = layout
  const library = useSyncExternalStore(store.library.subscribe, store.library.getSnapshot)
  const { peek, over, hold, out, fold: unpeek } = usePeek()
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
    const next = { width, height, focused: layout.focused, columns: all(''), inputs: all(' .composer') }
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
  // Where the windows nobody has moved were last, to keep them there, and
  // which ones the user has seen lying over each other.
  const last = useRef({ place, at: new Map<string, number>(), rects: new Map<string, Rect>(), open: new Set<string>(), over: new Set<string>() })
  const { rects, tags, at, moved } = useMemo(() => {
    const rects = new Map<string, Rect>(), tags = new Map<string, Rect>(), at = new Map<string, number>()
    // What the layout doesn't know yet: new places, and tags that have moved.
    const moved = new Map<string, Rect | undefined>()
    if (!place || !floats) return { rects, tags, at, moved }
    const { columns, focused, inputs } = place, before = last.current
    const box = (p: Float) => p.box && resolve(p.box, place)
    const over = (a: string, b: string) => before.over.has(pair(a, b))
    // Where the user has put them. Of two that open again on top of each other
    // and never were like that, the last one used keeps its place.
    const own = new Map(floats.toSorted((a, b) => a.z - b.z).flatMap(p => !p.folded && p.box && !p.box.auto ? [[key(p), resolve(p.box, place)]] : []))
    if (before.place) for (const [id, rect] of own) {
      if (before.open.has(id) || ![...own].some(([other, o]) => other !== id && overlaps(o, rect) && !over(id, other))) continue
      own.delete(id)
      moved.set(id, undefined)
    }
    const fixed = [...own.values()]
    const beside = stack([undefined], [], place)
    const scale = place.width / (before.place?.width ?? place.width)
    const desk = { columns, focused, inputs, resized: scale !== 1,
      roomy: margins([...fixed, ...beside], place, panes.map(p => p.width), minWidth).right > 0 }
    const tag = (p: Float, rect: Rect) => {
      rects.set(key(p), rect)
      tags.set(key(p), p.tag ? resolve(p.tag, place) : tagged(rect, place))
    }
    for (const [id, rect] of own) rects.set(id, rect)
    for (const p of floats) if (p.folded) {
      const id = key(p), rect = before.at.has(id) || !p.box ? before.rects.get(id) : box(p)
      if (rect) tag(p, rect)
      if (!p.box || before.at.has(id)) moved.set(id, undefined)
    }
    const taken = () => [...floats.flatMap(p => !p.folded && rects.get(key(p)) || []), ...tags.values()]
    // Those that stay keep their spots. Those that open again go back to
    // theirs, unless one of them would now lie over another window.
    const auto = floats.flatMap(p => !p.folded && p.box?.auto && !before.at.has(key(p)) ? [{ id: key(p), rect: resolve(p.box, place) }] : [])
    const back = before.place ? auto.filter(p => !before.open.has(p.id)) : []
    const clash = back.some(p => [...rects].some(([id, o]) => !tags.has(id) && overlaps(o, p.rect) && !over(id, p.id)) ||
      auto.some(o => o !== p && overlaps(o.rect, p.rect) && !over(o.id, p.id)))
    for (const p of auto) if (!covers(p.rect, place, desk) && !(clash && back.includes(p))) rects.set(p.id, p.rect)
    const loose = floats.filter(p => !p.folded && !rects.has(key(p)))
    // Tags nobody has moved close ranks when they keep a window off the edge.
    const spread = floats.filter(p => p.folded && tags.has(key(p)) && (p.tag ?? p.box ?? { auto: true }).auto && tags.get(key(p))!.x + tagSize.width >= place.width - 20)
      .sort((a, b) => tags.get(key(a))!.y - tags.get(key(b))!.y)
    if (desk.roomy && spread.length && room(taken(), place) < loose.length) {
      const others = taken().filter(rect => !spread.some(p => tags.get(key(p)) === rect))
      const next = gather(spread.map(p => tags.get(key(p))!), others, place)
      if (room([...others, ...next], place) > room(taken(), place)) spread.forEach((p, i) => {
        moved.set(key(p), next[i])
        tags.set(key(p), next[i])
        rects.set(key(p), unfold(next[i], rects.get(key(p))!, place))
      })
    }
    const x = (p: Float) => before.at.has(key(p)) ? before.at.get(key(p))! * scale : box(p)?.x
    stack(loose.map(x), taken(), place, desk).forEach((rect, i) => {
      rects.set(key(loose[i]), rect)
      at.set(key(loose[i]), rect.x)
    })
    // Folded before it ever was a window.
    const fresh = floats.filter(p => !rects.has(key(p)))
    stack(fresh.map(() => undefined), taken(), place, desk).forEach((rect, i) => tag(fresh[i], rect))
    return { rects, tags, at, moved }
  }, [place, floats, panes])
  // Let them glide to a new lane, but keep up with the edge of the app window.
  const resized = last.current.place?.width !== place?.width || last.current.place?.height !== place?.height
  useLayoutEffect(() => {
    const open = new Set(floats?.flatMap(p => p.folded || !rects.has(key(p)) ? [] : [key(p)])), { over } = last.current
    for (const a of open) for (const b of open) {
      if (a < b) overlaps(rects.get(a)!, rects.get(b)!) ? over.add(pair(a, b)) : over.delete(pair(a, b))
    }
    last.current = { place, at, rects, open, over }
  }, [place, at, rects])
  const auto = (rect: Rect): Box => ({ ...anchor(rect, place!), auto: true })
  // A tag stays where its window was, whatever happens to the others.
  useLayoutEffect(() => {
    if (moved.size) setLayout(layout => setBoxes(layout, new Map([...moved.keys()].map(id => [id, auto(rects.get(id)!)])),
      new Map([...moved].flatMap(([id, tag]) => tag ? [[id, auto(tag)]] : []))))
  }, [moved])
  const ready = useRef(false)
  useEffect(() => { if (place) ready.current = true }, [place])
  const shown = (p: Float) => !p.folded || p === active || peek === key(p)
  const { left, right } = place ? margins((floats ?? []).flatMap(p => !p.folded && rects.get(key(p)) || []), place, panes.map(p => p.width), minWidth) : { left: 0, right: 0 }
  useLayoutEffect(() => {
    const strip = layer.current!.parentElement!
    strip.toggleAttribute('data-room', left + right > 0)
    strip.style.setProperty('--left', Math.max(20, left) + 'px')
    strip.style.setProperty('--right', Math.max(20, right) + 'px')
  }, [left, right])
  // Moving or folding one window must not move the rest, so the ones still
  // placed automatically keep their spot until they are in the way.
  function settle(boxes: [string, Box][] = []) {
    const loose = (floats ?? []).flatMap(p => at.has(key(p)) ? [[key(p), auto(rects.get(key(p))!)]] as const : [])
    for (const [id] of loose) last.current.at.delete(id)
    return new Map([...loose, ...boxes])
  }
  return <div className="floats" ref={layer} data-resized={resized || undefined}>
    {place && floats?.flatMap(item => {
      const id = key(item), home = rects.get(id), tag = tags.get(id)
      const index = machines.find(m => m.host === item.host), thread = index?.threads.get(item.thread)
      if (!index || !thread || !home) return []
      // Where it opens from its tag, and whether the tag stays in view.
      const nearby = floats.flatMap(p => p !== item && p.folded && tags.get(key(p)) || [])
      const spot = (rect: Rect, tag?: Rect) => tag ? aside(rect, tag, nearby, place) : rect
      const rect = spot(home, tag), opened = shown(item), beside = rect !== home
      const online = index.connection.state === 'online'
      const now = online ? status(thread, Date.now(), !!item.folded && isUnread(library, identity(index, thread.id), thread)) : { icon: '', text: '离线' }
      const enter = () => travel(layout => raise(layout, item))
      const others = () => floats.flatMap(p => p !== item && !p.folded && rects.get(key(p)) || [])
      const label = (!opened || beside) && tag && <FloatTag key={id + ' tag'} {...{ item, index, thread, now, tag, opened, area: place }}
        depth={opened ? 2 * floats.length : floats.length} from={ready.current ? home : undefined}
        dismiss={() => setLayout(layout => dismissFloat(layout, item))} open={enter} over={() => over(id)} {...{ hold, out }}
        pin={() => setLayout(layout => float(setBoxes(layout, settle([[id, anchor(home, place)]])), item))}
        dock={() => travel(layout => dock(layout, item))} store={store} drop={carry} />
      if (!opened) return [label]
      // Take a tag along, and the window that opens from it.
      function carry(tag: Rect) {
        const next = unfold(tag, home!, place!)
        setLayout(layout => setBoxes(layout, new Map([[id, anchor(next, place!)]]), new Map([[id, anchor(tag, place!)]])))
        return spot(next, tag)
      }
      // The moved one keeps the size it was given, even while it doesn't fit.
      // Moving one that is only open for now moves its tag, which can go where
      // the window has no room.
      function drop(next: Rect, loose = next) {
        if (item.folded && next.width === rect.width && next.height === rect.height) {
          const to = beside ? { ...tag!, x: tag!.x + loose.x - rect.x, y: tag!.y + loose.y - rect.y } : tagged(loose, place!)
          return carry(resolve(snap(to, [], place!), place!))
        }
        const own = anchor(resolve(anchor(next, place!), place!), place!), settled = resolve(own, place!)
        if (item.box && next.width === rect.width) own.width = item.box.width
        if (item.box && next.height === rect.height) own.height = item.box.height
        setLayout(layout => setBoxes(layout, settle([[id, own]]), new Map([[id, undefined]])))
        return settled
      }
      // Open for now, or for good.
      function pin(on: boolean) {
        if (!on) unpeek(id)
        const change = (layout: Layout) => on ? float(setBoxes(layout, settle([[id, anchor(rect, place!)]])), item) : fold(setBoxes(layout, settle()), item)
        // The keyboard goes back to the column if it was in here.
        if (!on && item === active) travel(change)
        else setLayout(change)
      }
      return [label, <FloatWindow key={id} {...{ store, state, item, index, rect, area: place, others, drop, pin, enter, now }}
        target={target && same(target, item) ? target : undefined}
        leave={() => { unpeek(id); travel(layout => focus(layout, layout.focused)) }}
        depth={item.folded ? 2 * floats.length : order!.indexOf(item)} focused={item === active}
        {...item.folded && { over: () => over(id), out }} />]
    })}
  </div>
}

interface Shown { text: string, icon: string }

function FloatTag({ store, item, index, thread, now, area, tag, opened, depth, from, open, pin, dock, dismiss, over, hold, out, drop }: {
  store: IndexStore, item: Float, index: MachineIndex, thread: Summary, now: Shown, area: Area, tag: Rect, opened: boolean, depth: number
  // The window that has just been folded.
  from?: Rect
  open(): void, pin(): void, dock(): void, dismiss(): void, over(): void, hold(): void, out(): void, drop(tag: Rect): void
}) {
  const el = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<MenuState>()
  // Settle it on the nearest edge if it was let go outside.
  const drag = useDragged(el, tag, area, () => [], next => {
    const spot = resolve(anchor(next, area), area)
    drop(spot)
    return spot
  })
  const [ghost] = useState(from)
  const name = thread.name || thread.id
  const right = tag.x + tag.width / 2 > area.width / 2
  // Whoever is scrolling means the text below.
  function scroll(e: Wheel) {
    hold()
    const below = document.elementsFromPoint(e.clientX, e.clientY).find(el => !el.closest('.float-tag'))
    if (below?.dispatchEvent(new WheelEvent('wheel', e.nativeEvent))) below.closest('.transcript')?.scrollBy(0, e.deltaY)
  }
  return <>
    {ghost && <i className="float-ghost" style={{ ...style(ghost), zIndex: depth,
      '--to': tag.x + 'px ' + tag.y + 'px', '--size': tagSize.width / ghost.width + ' ' + tagSize.height / ghost.height } as CSSProperties} />}
    <button className="float-tag" ref={el} data-host={item.host} data-thread={item.thread} data-icon={now.icon || undefined} data-right={right || undefined}
      aria-expanded={opened} onWheel={scroll} style={{ translate: style(tag).translate, zIndex: depth, '--accent': color(thread, index.status) } as CSSProperties} aria-label={'画中画 · ' + name}
      aria-description={[now.text, '已缩起，指向或点按可展开'].filter(Boolean).join(' · ')}
      onPointerEnter={e => { if (e.pointerType === 'mouse' && !e.buttons) over() }} onPointerLeave={() => { if (!drag.moving()) out() }}
      {...drag.on} onPointerDown={e => { hold(); drag.on.onPointerDown(e) }} onClick={() => { if (!drag.moved()) { out(); open() } }}
      onMouseDown={e => e.preventDefault()}
      onContextMenu={e => {
        e.preventDefault()
        out()
        setMenu({ index, thread, x: e.clientX, y: e.clientY, place: { dock, pin, close: dismiss } })
      }}>
      <span><StatusIcon icon={now.icon} size={12} rest={<PictureInPicture2 size={12} />} /><bdi>{name}</bdi></span>
    </button>
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </>
}

// Write the geometry straight to the element while it moves. Committing
// every step to the layout would render each open conversation again.
const style = ({ x, y, width, height }: Rect) => ({ translate: x + 'px ' + y + 'px', width: width + 'px', height: height + 'px' })

// Move an element by the pointer, or by one of its edges.
// loose is where the pointer has taken it, without regard to the edges.
function useDragged(box: RefObject<HTMLElement | null>, rect: Rect, area: Area, others: () => Rect[], drop: (next: Rect, loose?: Rect) => Rect) {
  const gesture = useRef<{ x: number, y: number, from: Rect, handle?: string, next?: Rect, loose?: Rect }>(undefined)
  const moved = useRef(false)
  const draw = (next: Rect) => Object.assign(box.current!.style, next.width === rect.width && next.height === rect.height ? { translate: style(next).translate } : style(next))
  function start(e: PointerEvent, handle?: string) {
    moved.current = false
    if (e.button || !e.isPrimary || (e.target as Element).closest('button, input') !== (e.currentTarget.matches('button') ? e.currentTarget : null)) return
    gesture.current = { x: e.clientX, y: e.clientY, from: rect, handle }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  function move(e: PointerEvent) {
    const g = gesture.current
    if (!g || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const dx = e.clientX - g.x, dy = e.clientY - g.y
    if (!g.next && Math.hypot(dx, dy) < 4) return
    moved.current = true
    box.current!.dataset.moving = ''
    g.loose = g.handle ? undefined : { ...g.from, x: g.from.x + dx, y: g.from.y + dy }
    g.next = g.loose ? snap(g.loose, others(), area) : stretch(g.from, g.handle!, dx, dy, area)
    draw(g.next)
  }
  function end(cancelled = false) {
    const g = gesture.current
    gesture.current = undefined
    if (!g) return
    delete box.current!.dataset.moving
    if (g.next) draw(cancelled ? g.from : drop(g.next, g.loose))
  }
  const on = (handle?: string) => ({
    onPointerDown: (e: PointerEvent) => start(e, handle), onPointerMove: move,
    onPointerUp: () => end(), onLostPointerCapture: () => end(true),
  })
  return { on: on(), edge: on, moving: () => !!gesture.current, moved: () => moved.current }
}

function FloatWindow({ store, state, item, index, rect, area, now, others, drop, pin, enter, leave, over, out, depth, focused, target }: {
  store: IndexStore, state: ReturnType<typeof useLayout>, item: Float, index: MachineIndex, rect: Rect, area: Area, now: Shown
  others(): Rect[], drop(rect: Rect, loose?: Rect): Rect, pin(on: boolean): void, enter(): void, leave(): void, over?(): void, out?(): void
  depth: number, focused: boolean, target?: Target
}) {
  const { setLayout } = state
  const box = useRef<HTMLElement>(null)
  const [menu, setMenu] = useState<MenuState>()
  const { bar, editing, setEditing } = useRename()
  const drag = useDragged(box, rect, area, others, drop)
  const thread = index.threads.get(item.thread)!
  const name = thread.name || thread.id
  const online = index.connection.state === 'online'
  const close = () => setLayout(layout => dismissFloat(layout, item))
  const expand = () => setLayout(layout => dock(layout, item))
  const raised = () => setLayout(layout => raise(layout, item))
  // A folded one that is only open under the pointer. Deciding takes a single
  // press, and leaves the keyboard in whatever box the user is writing in.
  // So does its title, which can be dragged.
  const passing = !!item.folded && !focused
  // The second of two clicks on a tag means the same as the first.
  const [born] = useState(() => performance.now())
  const again = () => !!item.folded && performance.now() - born < 600
  const light = (target: Element) => again() || passing && !!target.closest('.float-bar, .float-edge, .decision :is(button, [type=radio], [type=checkbox]), .approval-bar')
  return <section className="card pane float" ref={box} tabIndex={-1} aria-label={'画中画 · ' + name}
    data-host={item.host} data-thread={item.thread} data-focused={focused} data-folded={!!item.folded || undefined}
    data-right={rect.x + rect.width / 2 > area.width / 2 || undefined}
    onPointerEnter={over} onPointerLeave={out}
    style={{ ...style(rect), zIndex: depth, '--accent': color(thread, index.status) } as CSSProperties}
    onPointerDownCapture={e => { if (!light(e.target as Element) && !(e.target as Element).closest('.float-actions')) raised() }}
    onMouseDown={e => { if (light(e.target as Element)) e.preventDefault() }}
    onFocusCapture={e => { if (!e.target.closest('.float-actions')) raised() }}
    onKeyDown={e => {
      if (e.key !== 'Escape' || !item.folded || e.defaultPrevented || e.nativeEvent.isComposing) return
      e.preventDefault()
      leave()
    }}>
    <BlockMemory><Pane compact host={item.host} threadId={item.thread} store={store} focused={focused} target={target} close={close}
      anchor={state.anchors.get(anchorKey(item))} remember={value => state.remember(anchorKey(item), value)}
      bar={<div className="float-bar" ref={bar} tabIndex={0} role="group" aria-label={'移动画中画 ' + name}
        title={[name, now.text, '拖动可移动，双击放回窗格'].filter(Boolean).join('\n')} {...drag.on}
        onClick={e => { if (passing && !drag.moved() && !(e.target as Element).closest('button, input')) enter() }}
        onDoubleClick={e => { if (!(e.target as Element).closest('button, input') && !again()) expand() }}
        onContextMenu={e => {
          if (editing) return
          e.preventDefault()
          setMenu({ index, thread, x: e.clientX, y: e.clientY, place: { dock: expand, ...item.folded ? { pin: () => pin(true) } : { fold: () => pin(false) }, close } })
        }}
        onKeyDown={e => {
          if (e.target !== e.currentTarget || !e.key.startsWith('Arrow') || e.ctrlKey || e.metaKey || e.altKey) return
          e.preventDefault()
          const step = e.shiftKey ? 64 : 16
          const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0
          const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0
          drop({ ...rect, x: rect.x + dx, y: rect.y + dy })
        }}>
        <StatusIcon icon={now.icon} />
        {editing ? <NameField host={item.host} thread={thread} store={store} close={() => setEditing(false)} /> : <bdi>{name}</bdi>}
        {(item.host || !online) && <span className="pane-status">{[item.host, !online && '离线'].filter(Boolean).join(' · ')}</span>}
        <div className="float-actions">
          {item.folded
            ? <button title="固定张开" aria-label={'固定 ' + name} onClick={() => pin(true)}><Pin size={13} /></button>
            : <button title="缩在原地，指向时张开" aria-label={'缩起 ' + name} onClick={() => pin(false)}><Minimize2 size={13} /></button>}
          <button title="放回窗格" aria-label={'放回窗格 ' + name} onClick={expand}><Maximize2 size={13} /></button>
          <button title="关闭" aria-label={'关闭画中画 ' + name} onClick={close}><X size={15} /></button>
        </div>
      </div>} /></BlockMemory>
    {handles.map(handle => <div key={handle} className="float-edge" data-edge={handle}
      {...drag.edge(handle)} />)}
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </section>
}
