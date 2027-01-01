import type { Box } from './layout'

// Where picture-in-picture windows go. Pure geometry, in the coordinates of
// the area above the shelf.
export interface Area { width: number, height: number }
export interface Rect { x: number, y: number, width: number, height: number }

export const edge = 10, gutter = 8
// Leave the pane headers and their buttons reachable.
const headroom = 48
export const floatMin = { width: 260, height: 150 }
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(n, high))

// Three fit down the side of a normal window, each tall enough for a short
// paragraph and the reply field.
function standard(area: Area) {
  const room = area.height - headroom - edge
  const rows = Math.max(1, Math.floor((room + gutter) / (230 + gutter)))
  return {
    width: Math.min(348, area.width - 2 * edge),
    height: clamp(Math.floor((room - (rows - 1) * gutter) / rows), Math.min(floatMin.height, area.height - 2 * edge), 340),
  }
}

// The window may have shrunk since the box was saved. Keep the saved size
// and show as much of it as fits.
export function resolve(box: Box, area: Area): Rect {
  const width = clamp(box.width, 0, area.width - 2 * edge)
  const height = clamp(box.height, 0, area.height - 2 * edge)
  const x = box.right ? area.width - box.x - width : box.x
  const y = box.bottom ? area.height - box.y - height : box.y
  return { x: clamp(x, edge, area.width - width - edge), y: clamp(y, edge, area.height - height - edge), width, height }
}

// Measure from the nearer edges, so a window in a corner stays there.
export function anchor({ x, y, width, height }: Rect, area: Area): Box {
  const right = x + width / 2 > area.width / 2, bottom = y + height / 2 > area.height / 2
  return { x: right ? area.width - x - width : x, y: bottom ? area.height - y - height : y, width, height, right, bottom }
}

// The space windows take at either side. The outer columns move their text
// out of the way while every column keeps a comfortable line. Otherwise the
// windows cover them. Automatic columns have no width of their own.
export function margins(rects: Rect[], area: Area, columns: (number | null)[], minWidth: number) {
  const n = columns.length, gaps = 6 * (n - 1)
  const total = columns.reduce<number>((sum, w) => sum + (w ?? 0), gaps)
  const fits = (left: number, right: number) => n === 1 || columns.every(w => w === null)
    ? area.width - left - right >= (n === 1 ? 480 : n * minWidth + gaps)
    : !columns.includes(null) && total <= area.width + 1 &&
      columns[0]! - left >= minWidth && columns[n - 1]! - right >= minWidth
  let left = 0, right = 0
  for (const r of rects) {
    if (r.x + r.width >= area.width - 2 * edge) right = Math.max(right, area.width - r.x + 2 * edge)
    else if (r.x <= 2 * edge) left = Math.max(left, r.x + r.width + 2 * edge)
  }
  return [{ left, right }, { left: 0, right }, { left, right: 0 }].find(m => fits(m.left, m.right)) ?? { left: 0, right: 0 }
}

const overlap = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))

// Fill a column from the top, then the next one inward. Older messages are
// up there. The latest reply and the composer at the bottom stay readable.
export function vacancy(others: Rect[], area: Area): Rect {
  const { width, height } = standard(area)
  const left = others.length > 0 && others.every(o => o.x + o.width / 2 < area.width / 2)
  const columns = Math.max(1, Math.floor((area.width - 2 * edge + gutter) / (width + gutter)))
  const rows = Math.max(1, Math.floor((area.height - headroom - edge + gutter) / (height + gutter)))
  const top = Math.min(headroom, Math.max(edge, area.height - height - edge))
  let best: Rect | undefined, least = Infinity
  for (let column = 0; column < columns; column++) {
    const inset = edge + column * (width + gutter)
    for (let row = 0; row < rows; row++) {
      const slot = { x: left ? inset : area.width - inset - width, y: top + row * (height + gutter), width, height }
      const covered = others.reduce((sum, o) => sum + overlap(slot, o), 0)
      if (!covered) return slot
      if (covered < least) { best = slot; least = covered }
    }
  }
  // Everything is taken. Stagger, so each title stays visible.
  const step = 26 * (others.length % 5 + 1)
  return { ...best!, x: clamp(best!.x + (left ? step : -step), edge, area.width - width - edge),
    y: clamp(best!.y + step, edge, area.height - height - edge) }
}

// Pull a dragged window onto the area's edges or flush with its neighbours.
export function snap(rect: Rect, others: Rect[], area: Area, distance = 10): Rect {
  function nearest(value: number, size: number, limit: number, start: 'x' | 'y', extent: 'width' | 'height', extra: number[]) {
    const stops = [edge, limit - size - edge, ...extra]
    for (const o of others) {
      const from = o[start], to = from + o[extent]
      stops.push(from, to - size, to + gutter, from - gutter - size)
    }
    const stop = stops.reduce((a, b) => Math.abs(b - value) < Math.abs(a - value) ? b : a)
    return Math.abs(stop - value) <= distance ? stop : value
  }
  return { ...rect, x: nearest(rect.x, rect.width, area.width, 'x', 'width', []),
    y: nearest(rect.y, rect.height, area.height, 'y', 'height', [headroom]) }
}

// A handle names the edges it moves, such as 'n' or 'se'.
export function stretch(rect: Rect, handle: string, dx: number, dy: number, area: Area): Rect {
  const next = { ...rect }
  const narrowest = Math.min(floatMin.width, area.width - 2 * edge), shortest = Math.min(floatMin.height, area.height - 2 * edge)
  const right = rect.x + rect.width, bottom = rect.y + rect.height
  if (handle.includes('e')) next.width = clamp(rect.width + dx, narrowest, area.width - edge - rect.x)
  if (handle.includes('s')) next.height = clamp(rect.height + dy, shortest, area.height - edge - rect.y)
  if (handle.includes('w')) {
    next.x = clamp(rect.x + dx, edge, right - narrowest)
    next.width = right - next.x
  }
  if (handle.includes('n')) {
    next.y = clamp(rect.y + dy, edge, bottom - shortest)
    next.height = bottom - next.y
  }
  return next
}
