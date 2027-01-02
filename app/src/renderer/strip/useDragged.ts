import { useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react'
import { snap, stretch, type Area, type Rect } from './floating'

// Write the geometry straight to the element while it moves. Committing
// every step to the layout would render each open conversation again.
export const style = ({ x, y, width, height }: Rect) => ({ translate: x + 'px ' + y + 'px', width: width + 'px', height: height + 'px' })

// Takes over what is dragged out of Lumi. grip is where it is held.
export interface Beyond {
  over(e: PointerEvent, el: HTMLElement, grip: { x: number, y: number }): void
  back(el?: HTMLElement): void
  drop(): void
}

interface Options {
  // loose is where the pointer has taken it, without regard to the edges.
  drop(next: Rect, loose?: Rect): Rect
  others?(): Rect[]
  beyond?(): Beyond
  // A window on the desktop moves under the pointer, which only has a place on
  // the screen then.
  draw?(next: Rect): void
  zoom?: number
}

const outside = ({ clientX: x, clientY: y }: PointerEvent, by = 10) => x < -by || y < -by || x > innerWidth + by || y > innerHeight + by

// Move an element by the pointer, or by one of its edges.
export function useDragged(box: RefObject<HTMLElement | null>, rect: Rect, area: Area, { drop, others = () => [], beyond, draw, zoom }: Options) {
  const gesture = useRef<{ x: number, y: number, from: Rect, grip: { x: number, y: number }, handle?: string, next?: Rect, loose?: Rect, out?: Beyond }>(undefined)
  const moved = useRef(false)
  // Closed or docked by a key while it was being dragged.
  useLayoutEffect(() => () => {
    gesture.current?.out?.back()
    gesture.current = undefined
  }, [])
  draw ??= next => Object.assign(box.current!.style, next.width === rect.width && next.height === rect.height ? { translate: style(next).translate } : style(next))
  const point = (e: PointerEvent) => zoom ? { x: e.screenX / zoom, y: e.screenY / zoom } : { x: e.clientX, y: e.clientY }
  function start(e: PointerEvent, handle?: string) {
    moved.current = false
    if (e.button || !e.isPrimary || (e.target as Element).closest('button, input') !== (e.currentTarget.matches('button') ? e.currentTarget : null)) return
    const { left, top } = box.current!.getBoundingClientRect()
    gesture.current = { ...point(e), from: rect, handle, grip: { x: e.clientX - left, y: e.clientY - top } }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  function move(e: PointerEvent) {
    const g = gesture.current
    if (!g || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const { x, y } = point(e), dx = x - g.x, dy = y - g.y
    if (!g.next && Math.hypot(dx, dy) < 4) return
    moved.current = true
    box.current!.dataset.moving = ''
    if (beyond && !g.handle && outside(e, g.out ? 0 : undefined)) {
      g.out ??= beyond()
      return g.out.over(e, box.current!, g.grip)
    }
    g.out?.back(box.current!)
    g.out = undefined
    g.loose = g.handle ? undefined : { ...g.from, x: g.from.x + dx, y: g.from.y + dy }
    g.next = g.loose ? snap(g.loose, others(), area) : stretch(g.from, g.handle!, dx, dy, area)
    draw!(g.next)
  }
  function end(cancelled = false) {
    const g = gesture.current
    gesture.current = undefined
    if (!g) return
    delete box.current!.dataset.moving
    if (g.out && !cancelled) return g.out.drop()
    g.out?.back(box.current!)
    if (g.next) draw!(cancelled ? g.from : drop(g.next, g.loose))
  }
  const on = (handle?: string) => ({
    onPointerDown: (e: PointerEvent) => start(e, handle), onPointerMove: move,
    onPointerUp: () => end(), onLostPointerCapture: () => end(true),
  })
  return { on: on(), edge: on, moving: () => !!gesture.current, moved: () => moved.current }
}
