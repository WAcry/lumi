import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject, type WheelEvent as Wheel } from 'react'
import { PictureInPicture2 } from 'lucide-react'
import { identity, isUnread } from '../../shared/library'
import type { Summary } from '../../shared/messages'
import { color, status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Target } from '../threadStore'
import { StatusIcon } from '../StatusIcon'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { beyond, Desks } from './Desks'
import { anchor, aside, covers, gather, margins, overlaps, resolve, room, snap, stack, tagged, tagSize, unfold, type Area, type Desk, type Rect } from './floating'
import { FloatWindow, type Shown } from './FloatWindow'
import { activeFloat, dismissFloat, dock, float, focus, fold, key, minWidth, raise, same, setBoxes, toDesk, type Address, type Box, type Float, type Layout } from './layout'
import { style, useDragged } from './useDragged'
import type { useLayout } from './useLayout'
import './floats.css'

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
  const { panes } = layout
  const floats = useMemo(() => layout.floats?.filter(p => !p.desk), [layout.floats])
  const zoom = useSyncExternalStore(store.subscribe, () => store.getPreferences().zoom) / 100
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
      // Dragged out of Lumi, with its tag or without.
      const leaving = (folded: boolean) => beyond(id, zoom, (at, desk, area) => setLayout(layout => toDesk(layout, item, folded
        ? { desk, tag: anchor(at, area), box: anchor(unfold(at, home, area), area) } : { desk, box: anchor(at, area) })))
      const label = (!opened || beside) && tag && <FloatTag key={id + ' tag'} {...{ item, index, thread, now, tag, opened, area: place }}
        depth={opened ? 2 * floats.length : floats.length} from={ready.current ? home : undefined}
        dismiss={() => setLayout(layout => dismissFloat(layout, item))} open={enter} over={() => over(id)} {...{ hold, out }}
        pin={() => setLayout(layout => float(setBoxes(layout, settle([[id, anchor(home, place)]])), item))}
        dock={() => travel(layout => dock(layout, item))} store={store} drop={carry} beyond={() => leaving(true)} />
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
      return [label, <FloatWindow key={id} {...{ store, state, item, index, rect, area: place, others, drop, pin, enter, now, travel }} beyond={() => leaving(false)}
        target={target && same(target, item) ? target : undefined}
        leave={() => { unpeek(id); travel(layout => focus(layout, layout.focused)) }}
        depth={item.folded ? 2 * floats.length : order!.indexOf(item)} focused={item === active}
        {...item.folded && { over: () => over(id), out }} />]
    })}
    <Desks {...{ store, machines, state, target, zoom, travel }} />
  </div>
}

function FloatTag({ store, item, index, thread, now, area, tag, opened, depth, from, open, pin, dock, dismiss, over, hold, out, drop, beyond }: {
  store: IndexStore, item: Float, index: MachineIndex, thread: Summary, now: Shown, area: Area, tag: Rect, opened: boolean, depth: number
  // The window that has just been folded.
  from?: Rect
  open(): void, pin(): void, dock(): void, dismiss(): void, over(): void, hold(): void, out(): void, drop(tag: Rect): void, beyond: Parameters<typeof useDragged>[3]['beyond']
}) {
  const el = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<MenuState>()
  // Settle it on the nearest edge if it was let go outside.
  const drag = useDragged(el, tag, area, { beyond, drop(next) {
    const spot = resolve(anchor(next, area), area)
    drop(spot)
    return spot
  } })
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
