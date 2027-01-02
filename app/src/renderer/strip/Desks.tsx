import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { PictureInPicture2 } from 'lucide-react'
import { identity, isUnread } from '../../shared/library'
import type { Bounds } from '../../shared/messages'
import { commandKey, commandKeys } from '../../shared/shortcuts'
import { color, status, type MachineIndex } from '../../shared/sidebar'
import { frameStyle } from '../appearance'
import { Reading } from '../density'
import type { IndexStore } from '../indexStore'
import { StatusIcon } from '../StatusIcon'
import type { Target } from '../threadStore'
import { closeSmall, fadeSmall, focusSmall, movedSmall, openSmall, origin, placeSmall, workArea } from '../windows'
import { anchor, corner, floatMin, resolve, snap, tagged, tagSize, unfold, type Area, type Rect } from './floating'
import { FloatWindow, type Shown } from './FloatWindow'
import { activeFloat, dismissFloat, float, focus, fold, key, raise, same, setDesk, type Address, type Float, type Layout } from './layout'
import { useDragged, type Beyond } from './useDragged'
import type { useLayout } from './useLayout'

// Places on a screen come in its own pixels. The rest counts in those of the
// page, from the corner of the free area.
const inside = ({ width, height }: Bounds, zoom: number): Area => ({ width: width / zoom, height: height / zoom })
const local = (r: Rect, desk: Bounds, zoom: number): Rect => ({ x: (r.x - desk.x) / zoom, y: (r.y - desk.y) / zoom, width: r.width / zoom, height: r.height / zoom })
const onScreen = (r: Rect, desk: Bounds, zoom: number): Rect => ({ x: desk.x + r.x * zoom, y: desk.y + r.y * zoom, width: r.width * zoom, height: r.height * zoom })

// Past the edge of Lumi, what is being dragged goes on as a window on the
// desktop. Until it is let go that only holds a picture of it.
export function beyond(id: string, zoom: number, commit: (at: Rect, desk: Bounds, area: Area) => void): Beyond {
  let view: Window | undefined, at: Rect
  return {
    over({ screenX, screenY }, el, grip) {
      if (!view) {
        view = openSmall(id)
        const page = view.document, picture = page.createElement('div')
        picture.className = 'desk'
        picture.style.cssText = document.querySelector<HTMLElement>('.frame')!.style.cssText
        picture.append(page.importNode(el, true))
        page.body.replaceChildren(picture)
        const from = el.querySelector('.transcript'), to = picture.querySelector('.transcript')
        if (from && to) void page.defaultView!.requestAnimationFrame(() => { to.scrollTop = from.scrollTop })
        el.dataset.out = ''
      }
      at = { x: screenX - grip.x * zoom, y: screenY - grip.y * zoom, width: el.offsetWidth * zoom, height: el.offsetHeight * zoom }
      placeSmall(id, at)
    },
    back(el) {
      if (!view) return
      view = undefined
      closeSmall(id)
      delete el?.dataset.out
    },
    drop() {
      if (!view) return
      const desk = workArea(view), area = inside(desk, zoom)
      commit(resolve(anchor(local(at, desk, zoom), area), area), desk, area)
    },
  }
}

// Where one goes that is asked for by a button or a key. A window or its tag
// stays right where it is, any other conversation gets the next spot from the
// corner.
export function spotOnDesk({ floats = [] }: Layout, zoom: number, item?: Address) {
  const own = item?.thread && '[data-host="' + CSS.escape(item.host) + '"][data-thread="' + CSS.escape(item.thread) + '"]'
  const from = own && (document.querySelector('.float' + own) ?? document.querySelector('.float-tag' + own))
  const others = floats.filter(p => p.desk), desk = from ? workArea() : others.at(-1)?.desk ?? workArea(), area = inside(desk, zoom)
  if (from) {
    const { x, y } = origin(zoom), { left, top, width, height } = from.getBoundingClientRect()
    const at = resolve(anchor(local({ x: x + left * zoom, y: y + top * zoom, width: width * zoom, height: height * zoom }, desk, zoom), area), area)
    return from.matches('.float') ? { desk, box: anchor(at, area) } : { desk, tag: anchor(at, area), box: anchor(unfold(at, corner([], area), area), area) }
  }
  const taken = others.flatMap(({ desk: screen, box, tag, folded }) => screen!.x !== desk.x || screen!.y !== desk.y ? [] : [
    folded ? tag ? resolve(tag, area) : tagged(resolve(box!, area), area) : resolve(box!, area)])
  return { desk, box: anchor(corner(taken, area), area) }
}

// The conversations that have a window on the desktop.
export function Desks({ store, machines, state, target, zoom, travel }: {
  store: IndexStore, machines: MachineIndex[], state: ReturnType<typeof useLayout>, target?: Target & Address, zoom: number
  travel(change: (layout: Layout) => Layout): void
}) {
  const { layout, setLayout } = state
  const library = useSyncExternalStore(store.library.subscribe, store.library.getSnapshot)
  useEffect(() => {
    store.bridge.onDesk(({ name, bounds, area }) => {
      const id = movedSmall(name, bounds)
      setLayout(layout => {
        const item = layout.floats?.find(p => p.desk && key(p) === id)
        if (!item) return layout
        if (!bounds || !area) return dismissFloat(layout, item)
        const rect = local(bounds, area, zoom), size = inside(area, zoom)
        if (rect.width > tagSize.width * 1.3) return setDesk(layout, item, { desk: area, box: anchor(rect, size), tag: item.tag })
        return setDesk(layout, item, { desk: area, tag: anchor({ ...rect, ...tagSize }, size), box: anchor(unfold(rect, resolve(item.box!, size), size), size) })
      })
    })
    return () => store.bridge.onDesk(undefined)
  }, [store, setLayout, zoom])
  return layout.floats?.map(item => {
    const index = item.desk && machines.find(m => m.host === item.host), thread = index?.threads.get(item.thread)
    if (!index || !thread) return
    const online = index.connection.state === 'online'
    return <DeskWindow key={key(item)} {...{ store, state, item, index, zoom, travel }} focused={item === activeFloat(layout)}
      now={online ? status(thread, Date.now(), !!item.folded && isUnread(library, identity(index, thread.id), thread)) : { icon: '', text: '离线' }}
      target={target && same(target, item) ? target : undefined} />
  })
}

// Keys that Lumi has a use for work in here too, as long as they aren't about
// the text being written. They mean this conversation, also while it is folded.
// Whatever else is typed is part of the message.
function pass(e: KeyboardEvent, take: () => void) {
  const el = e.target as Element, page = el.ownerDocument, writing = !!el.closest('input, textarea, [contenteditable=true]')
  if (e.isComposing || page.querySelector('dialog[open], :popover-open')) return
  const { key, code, ctrlKey, metaKey, altKey, shiftKey, repeat } = e
  if (ctrlKey || metaKey || key === 'F2') {
    if (writing && /^[zy]$/i.test(key)) return
    const command = commandKey(e, metaKey), folded = page.querySelector('.desk-tag')
    // A key that is held down has done its part.
    if ((command || key === 'F2' || /^k$/i.test(key)) && (!repeat || altKey)) flushSync(take)
    if (folded && command === commandKeys.缩起或张开画中画) return e.preventDefault()
    const copy = new KeyboardEvent('keydown', { key, code, ctrlKey, metaKey, altKey, shiftKey, repeat, bubbles: true, cancelable: true })
    if (document.body.dispatchEvent(copy)) return
    e.preventDefault()
    e.stopPropagation()
  } else if (!writing && !altKey && key.length === 1 && key !== ' ') page.querySelector<HTMLElement>('.cm-content')?.focus({ preventScroll: true })
}

function DeskWindow({ store, state, item, index, now, zoom, focused, target, travel }: {
  store: IndexStore, state: ReturnType<typeof useLayout>, item: Float, index: MachineIndex, now: Shown, zoom: number, focused: boolean, target?: Target
  travel(change: (layout: Layout) => Layout): void
}) {
  const { setLayout } = state
  const id = key(item), desk = item.desk!, area = inside(desk, zoom), thread = index.threads.get(item.thread)!
  const name = thread.name || thread.id
  const { frame, density } = useSyncExternalStore(store.subscribe, store.getPreferences)
  const reading = useContext(Reading)
  const [view, setView] = useState<ReturnType<typeof openSmall>>()
  useLayoutEffect(() => {
    const own = openSmall(id)
    own.document.body.replaceChildren()
    setView(own)
    return () => closeSmall(id)
  }, [id])

  const rect = resolve(item.box!, area), tag = item.tag ? resolve(item.tag, area) : tagged(rect, area)
  // It opens under the pointer, like a tag inside of Lumi. One that has just
  // been folded there waits until the pointer comes back.
  const [peek, setPeek] = useState(false)
  const timer = useRef<number>(undefined), spent = useRef(false)
  useEffect(() => () => clearTimeout(timer.current), [])
  const opened = !item.folded || focused || peek
  const draw = (next: Rect) => placeSmall(id, onScreen(next, desk, zoom), opened ? { width: floatMin.width * zoom, height: floatMin.height * zoom } : undefined)
  const place = opened ? rect : tag
  useLayoutEffect(() => { if (view) draw(place) }, [view, opened, zoom, ...Object.values(place), ...Object.values(desk)])
  // A tag with nothing to say lets through some of what it lies on.
  const faint = !opened && !['unread', 'attention', 'error'].includes(now.icon)
  useEffect(() => { if (view) fadeSmall(id, faint ? .8 : 1) }, [view, id, faint])
  // What it holds follows the size that the window really has by now.
  const [wide, setWide] = useState(opened)
  useEffect(() => {
    if (!view) return
    const events = new AbortController(), { signal } = events
    view.addEventListener('resize', () => setWide(view.innerWidth > tagSize.width * 1.3), { signal })
    view.addEventListener('focus', () => {
      // Pressing a tag brings the focus first, and it may only be moved. It
      // opens with a click or Enter.
      const tag = view.document.querySelector<HTMLElement>('.desk-tag')
      if (tag) tag.focus({ preventScroll: true })
      else setLayout(layout => raise(layout, item))
    }, { signal })
    view.addEventListener('blur', () => setLayout(layout => activeFloat(layout) && same(activeFloat(layout)!, item) ? focus(layout, layout.focused) : layout), { signal })
    view.addEventListener('keydown', e => pass(e, () => setLayout(layout => raise(layout, item))), { signal, capture: true })
    return () => events.abort()
  }, [view, id, setLayout])
  useLayoutEffect(() => {
    if (!view) return
    view.document.title = name
    view.document.documentElement.dataset.density = density
  }, [view, name, density])
  // The keyboard goes where the conversation in use is. What is asked of it
  // while it unfolds waits until it has.
  const asked = useRef<string>(undefined)
  useEffect(() => {
    if (!view || !focused) { asked.current = undefined; return }
    if (!wide) {
      const events = new AbortController()
      for (const type of ['lumi-find', 'lumi-rename']) window.addEventListener(type, () => { asked.current = type }, { signal: events.signal })
      return () => events.abort()
    }
    const page = view.document, pane = page.querySelector<HTMLElement>('.pane')
    if (!page.hasFocus()) focusSmall(id)
    if (pane && !pane.contains(page.activeElement)) (pane.querySelector<HTMLElement>('.cm-content') ?? pane).focus({ preventScroll: true })
    const type = asked.current
    asked.current = undefined
    // The find bar can't draw itself at once in the middle of an effect.
    if (type) queueMicrotask(() => window.dispatchEvent(new Event(type)))
  }, [view, focused, wide])
  const [error, setError] = useState('')
  useEffect(() => {
    if (!view) return
    let timer: number
    function notify(event: Event) {
      if (!view!.document.hasFocus()) return
      clearTimeout(timer)
      setError((event as CustomEvent<string>).detail)
      timer = window.setTimeout(() => setError(''), 4500)
    }
    window.addEventListener('lumi-error', notify)
    return () => { clearTimeout(timer); window.removeEventListener('lumi-error', notify) }
  }, [view])

  function enter() {
    clearTimeout(timer.current)
    setLayout(layout => raise(layout, item))
    focusSmall(id)
  }
  // Let go somewhere, maybe on another screen.
  function settle(next: Rect, change: (rect: Rect, area: Area) => Pick<Float, 'box' | 'tag'>) {
    const there = workArea(view), size = inside(there, zoom)
    const at = resolve(anchor(local(onScreen(next, desk, zoom), there, zoom), size), size)
    setLayout(layout => setDesk(layout, item, { desk: there, ...change(at, size) }))
    return local(onScreen(at, there, zoom), desk, zoom)
  }
  const carry = (next: Rect) => settle(next, (at, size) => ({ tag: anchor(at, size), box: anchor(unfold(at, rect, size), size) }))
  function drop(next: Rect, loose = next) {
    const same = next.width === rect.width && next.height === rect.height
    if (!item.folded || !same) return settle(next, (at, size) => ({ box: anchor(at, size), tag: undefined }))
    carry(snap(tagged(loose, area), [], area))
    return loose
  }
  function pin(on: boolean) {
    clearTimeout(timer.current)
    setPeek(false)
    spent.current = !on
    setLayout(layout => on ? float(layout, item) : fold(layout, item))
  }
  function over() {
    clearTimeout(timer.current)
    if (!opened && !spent.current) timer.current = window.setTimeout(() => setPeek(true), 130)
  }
  function out() {
    clearTimeout(timer.current)
    spent.current = false
    timer.current = window.setTimeout(function close() {
      // Something is being pressed in it, or has opened.
      if (view?.document.querySelector(':active, dialog[open], :popover-open')) timer.current = window.setTimeout(close, 200)
      else setPeek(false)
    }, 220)
  }
  return view && createPortal(<div className="desk" style={{ '--accent': color(thread, index.status), ...frameStyle(frame, reading) } as CSSProperties}
    onPointerEnter={e => { if (!e.buttons) over() }} onPointerLeave={e => { if (!e.buttons) out() }}>
    {wide ? <FloatWindow {...{ store, state, item, index, rect, area, now, drop, draw, zoom, pin, enter, focused, target, travel }}
      leave={() => pin(false)} />
      : <DeskTag {...{ item, name, now, tag, area, draw, zoom, enter }} hold={() => clearTimeout(timer.current)} drop={carry} />}
    {error && <div className="error" role="alert">{error}</div>}
  </div>, view.document.body)
}

function DeskTag({ item, name, now, tag, area, enter, hold, ...drags }: {
  item: Float, name: string, now: Shown, tag: Rect, area: Area, enter(): void, hold(): void
} & Parameters<typeof useDragged>[3]) {
  const el = useRef<HTMLButtonElement>(null)
  const drag = useDragged(el, tag, area, drags)
  // Folded by a key, the same window can open it again.
  useEffect(() => {
    const page = el.current!.ownerDocument
    if (page.hasFocus() && page.activeElement === page.body) el.current!.focus({ preventScroll: true })
  }, [])
  return <button className="desk-tag" ref={el} data-host={item.host} data-thread={item.thread} data-icon={now.icon || undefined}
    aria-label={'画中画 · ' + name} aria-description={[now.text, '已缩起，指向或点按可展开'].filter(Boolean).join(' · ')} {...drag.on}
    onPointerDown={e => { hold(); drag.on.onPointerDown(e) }} onClick={() => { if (!drag.moved()) enter() }}
    onContextMenu={e => { e.preventDefault(); enter() }}>
    <StatusIcon icon={now.icon} size={12} rest={<PictureInPicture2 size={12} />} /><bdi>{name}</bdi>
  </button>
}
