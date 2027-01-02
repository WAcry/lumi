import type { Bridge } from './bridge'
import type { Rect } from './strip/floating'
import { reportLeaving } from './pointer'
import { watchDrags } from './strip/drag'

type View = Window & typeof globalThis
interface Small { name: string, view: View, styled: Promise<unknown>, at?: Rect, least?: Size }
interface Size { width: number, height: number }

// A conversation can have a small window of its own on the desktop. Lumi's page
// opens it and renders into it, so everything in it is the same conversation,
// with the same stores and the same draft.
const open = new Map<string, Small>()
let port: Pick<Bridge, 'desk' | 'front'> | undefined
let count = 0
let used: View = window

export const pageOf = (id: string) => open.get(id)?.view.document ?? document
export const viewOf = (node: Node) => node.ownerDocument!.defaultView!
// The window the user is working in.
export const inUse = () => !used.closed && used.document.hasFocus() ? used : window
function watch(view: View) {
  // A key that is passed on was pressed elsewhere.
  for (const type of ['focus', 'pointerdown', 'keydown']) view.addEventListener(type, e => { if (e.isTrusted) used = view }, true)
}

export function connectWindows(bridge: Bridge) {
  port = bridge
  watch(window)
}

// Something they asked for in a small window is in the big one.
export function surface() {
  if (inUse() !== window) port?.front()
}

export function openSmall(id: string): View {
  const known = open.get(id)
  if (known) return known.view
  const name = 'desk-' + ++count, view = window.open('about:blank', name) as View, page = view.document
  page.documentElement.lang = document.documentElement.lang
  // Ask for the address, which a relative one wouldn't have there.
  const styled = [...document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel=stylesheet], head style')].map(el => {
    const copy = page.importNode(el, true)
    if (!('href' in copy)) return page.head.append(copy)
    copy.href = (el as HTMLLinkElement).href
    return new Promise(done => {
      copy.onload = copy.onerror = done
      page.head.append(copy)
    })
  })
  watch(view)
  reportLeaving(page)
  watchDrags(page)
  open.set(id, { name, view, styled: Promise.all(styled) })
  return view
}

// In the pixels of the screen. It appears with its first place. The user can
// resize it down to the least size, or not at all without one.
export function placeSmall(id: string, { x, y, width, height }: Rect, least?: Size) {
  const small = open.get(id)
  if (!small) return
  const bounds = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }, { at } = small
  if (at && !small.least === !least && Math.max(...(['x', 'y', 'width', 'height'] as const).map(side => Math.abs(at[side] - bounds[side]))) <= 1) return
  Object.assign(small, { at: bounds, least })
  port!.desk({ name: small.name, bounds, least: least && { width: Math.round(least.width), height: Math.round(least.height) } })
  if (!at) void small.styled.then(() => port!.desk({ name: small.name, show: true }))
}

// The system or the user has moved it.
export function movedSmall(name: string, bounds?: Rect) {
  const [id, small] = [...open].find(([, small]) => small.name === name) ?? []
  if (small && bounds) small.at = bounds
  return id
}

export function focusSmall(id: string) {
  const small = open.get(id)
  // Not before it can be seen.
  void small?.styled.then(() => port!.desk({ name: small.name, focus: true }))
}

export function fadeSmall(id: string, opacity: number) {
  const small = open.get(id)
  if (small) port!.desk({ name: small.name, opacity })
}

export function closeSmall(id: string) {
  const small = open.get(id)
  open.delete(id)
  if (small) port!.desk({ name: small.name, close: true })
}

// Where the page is on the screen, and where new windows can go.
export function origin(zoom: number) {
  const side = Math.max(0, (outerWidth - innerWidth * zoom) / 2)
  return { x: screenX + side, y: screenY + Math.max(0, outerHeight - innerHeight * zoom - side) }
}

export function workArea(view: Window = window): Rect {
  const { availLeft: x, availTop: y, availWidth: width, availHeight: height } = view.screen as Screen & { availLeft: number, availTop: number }
  return { x, y, width, height }
}
