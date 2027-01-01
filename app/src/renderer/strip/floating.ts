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
  const n = columns.length, auto = columns.filter(w => w === null).length
  const first = columns[0], last = columns[n - 1]
  const spare = columns.reduce<number>((rest, w) => rest - (w ?? 0), area.width - 6 * (n - 1))
  function fits(left: number, right: number) {
    if (n === 1) return area.width - left - right >= 480
    // Without automatic columns, the last one takes the spare width.
    if (first !== null && first - left < minWidth || last !== null && last + (auto ? 0 : spare) - right < minWidth) return false
    // More than three automatic columns scroll instead of sharing it.
    return auto ? n < 4 && spare - (first === null ? left : 0) - (last === null ? right : 0) >= auto * minWidth : spare >= -1
  }
  let left = 0, right = 0
  for (const r of rects) {
    if (r.x + r.width >= area.width - 2 * edge) right = Math.max(right, area.width - r.x + 2 * edge)
    else if (r.x <= 2 * edge) left = Math.max(left, r.x + r.width + 2 * edge)
  }
  return [{ left, right }, { left: 0, right }, { left, right: 0 }].find(m => fits(m.left, m.right)) ?? { left: 0, right: 0 }
}

// The longest stretch of a column that no other window reaches into.
function free(x: number, width: number, others: Rect[], top: number, bottom: number) {
  const taken = others.filter(o => o.x < x + width && o.x + o.width > x).sort((a, b) => a.y - b.y)
  let from = top, best = { from, room: 0 }
  for (const o of [...taken, { y: bottom + gutter, height: 0 }]) {
    const room = o.y - gutter - from
    if (room > best.room) best = { from, room }
    from = Math.max(from, o.y + o.height + gutter)
  }
  return best
}

// Windows nobody has moved share the right side and its height. One more or
// one less makes the others shrink or grow, so the text beside them stays
// clear. They start below the pane header, around the ones in fixed spots.
export function stack(count: number, others: Rect[], area: Area): Rect[] {
  const width = Math.min(348, area.width - 2 * edge)
  const top = area.height < 300 ? edge : headroom
  const slots: Rect[] = []
  for (let x = area.width - edge - width; x >= edge && slots.length < count; x -= width + gutter) {
    const { from, room } = free(x, width, others, top, area.height - edge)
    const rows = Math.min(count - slots.length, Math.floor((room + gutter) / (180 + gutter)))
    const height = Math.min(340, Math.floor((room - (rows - 1) * gutter) / rows))
    for (let row = 0; row < rows; row++) slots.push({ x, y: from + row * (height + gutter), width, height })
  }
  // No room left. Stagger the rest from the first one, so each title shows.
  const from = Math.min(1, slots.length), last = count - slots.length + from - 1
  const room = area.height - edge - top, step = Math.min(26, Math.max(0, room - 90) / Math.max(1, last))
  for (let i = from; slots.length < count; i++) {
    slots.push({ x: Math.max(edge, area.width - edge - width - i * step), y: top + i * step, width, height: Math.min(230, room - last * step) })
  }
  return slots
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
