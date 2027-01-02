import type { Box } from './layout'

// Where picture-in-picture windows go. Pure geometry, in the coordinates of
// the workspace.
export interface Area { width: number, height: number }
export interface Rect { x: number, y: number, width: number, height: number }

// The gutter is also the one between the columns.
export const edge = 10, gutter = 8
// Leave the pane headers and their buttons reachable.
const headroom = 48
export const floatMin = { width: 260, height: 150 }
// Below this, automatic windows need another lane.
const shortest = 180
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
  const spare = columns.reduce<number>((rest, w) => rest - (w ?? 0), area.width - gutter * (n - 1))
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

// What the windows lie over: every column and input box, also those out of
// view, and the column in use.
export interface Desk {
  columns: { left: number, right: number }[]
  focused: number
  inputs: { left: number, right: number, top: number }[]
  // The text makes room for windows at the right edge.
  roomy?: boolean
  // The app window was wider or narrower when the windows took their places.
  resized?: boolean
}

// With three columns in view there is always one that isn't in use and has no
// part in going back and forth between two others.
const spacious = ({ columns }: Desk, area: Area) => columns.some((c, i) => columns[i + 2]?.right - c.left <= area.width + 1)

// Whether an automatic window there would be in the way.
export function covers({ x, y, width, height }: Rect, area: Area, desk: Desk) {
  const over = (c: { left: number, right: number }) => c.left < x + width && c.right > x
  if (desk.roomy && x + width >= area.width - 2 * edge) return false
  return spacious(desk, area) ? over(desk.columns[desk.focused]) : desk.inputs.some(input => over(input) && input.top < y + height)
}

export const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

// A folded window leaves a tag at its top corner, the one nearer to the side.
// This is how much room it takes at most.
export const tagSize = { width: 148, height: 28 }
export function tagged({ x, y, width }: Rect, area: Area): Rect {
  return { x: x + width / 2 > area.width / 2 ? x + width - tagSize.width : x, y, ...tagSize }
}

// Where a window opens from a tag that the user has put somewhere.
export function unfold(tag: Rect, { width, height }: { width: number, height: number }, area: Area): Rect {
  const x = tag.x + tag.width / 2 > area.width / 2 ? tag.x + tag.width - width : tag.x
  return { x: clamp(x, edge, area.width - edge - width), y: clamp(tag.y, edge, area.height - edge - height), width, height }
}

// From the bottom right corner up and then to the left, clear of the others.
export function corner(others: Rect[], area: Area): Rect {
  const width = Math.min(348, area.width - 2 * edge), height = Math.min(400, area.height - 2 * edge)
  const right = area.width - edge - width, bottom = area.height - edge - height
  for (let x = right; x >= edge; x -= width + gutter) for (let y = bottom; y >= edge; y -= height + gutter) {
    if (!others.some(o => overlaps(o, { x, y, width, height }))) return { x, y, width, height }
  }
  const step = 26 * (others.length % 8)
  return { x: Math.max(edge, right - step), y: Math.max(edge, bottom - step), width, height }
}

// It would hide other tags that are close by. Then it opens next to all of
// them instead, so the pointer can go from one tag to the next.
export function aside(rect: Rect, tag: Rect, others: Rect[], area: Area): Rect {
  const near = others.filter(o => overlaps(o, rect))
  if (!near.length) return rect
  const left = Math.min(tag.x, ...near.map(o => o.x)) - gutter - rect.width
  const right = Math.max(...[tag, ...near].map(o => o.x + o.width)) + gutter
  const y = clamp(tag.y, edge, area.height - edge - rect.height)
  const spots = [left, right].filter(x => x >= edge && x + rect.width <= area.width - edge).map(x => ({ ...rect, x, y }))
  if (tag.x + tag.width / 2 < area.width / 2) spots.reverse()
  return spots.find(spot => !others.some(o => overlaps(o, spot))) ?? spots[0] ?? rect
}

// How many windows fit at the right edge, where the text makes room for them.
export function room(others: Rect[], area: Area) {
  const width = Math.min(348, area.width - 2 * edge)
  return free(area.width - edge - width, width, others, headroom, area.height - edge)
    .reduce((n, { room }) => n + Math.max(0, Math.floor((room + gutter) / (shortest + gutter))), 0)
}

// Tags at the right edge move up and close together, around the windows in
// fixed spots.
export function gather(tags: Rect[], fixed: Rect[], area: Area): Rect[] {
  let y = headroom
  return tags.map(tag => {
    const next = { ...tag, x: area.width - edge - tag.width, y }
    for (let o; (o = fixed.find(r => overlaps(r, next)));) next.y = o.y + o.height + gutter
    y = next.y + tag.height + gutter
    return next
  })
}

interface Lane { x: number, from: number, room: number, rows: number, least: number, items: number[] }

// The stretches of a lane that no other window reaches into, longest first.
function free(x: number, width: number, others: Rect[], top: number, bottom: number) {
  const taken = others.filter(o => o.x < x + width && o.x + o.width > x).sort((a, b) => a.y - b.y)
  let from = top
  return [...taken, { y: bottom + gutter, height: 0 }].map(o => {
    const stretch = { from, room: o.y - gutter - from }
    from = Math.max(from, o.y + o.height + gutter)
    return stretch
  }).sort((a, b) => b.room - a.room)
}

// The widest part of the area, over its full height, that no window reaches into.
export function clearing(rects: Rect[], area: Area) {
  const [{ from, room }] = free(0, area.height, rects.map(r => ({ x: r.y, y: r.x, width: r.height, height: r.width })), 0, area.width)
  return { left: from, right: from + Math.max(0, room) }
}

// Windows nobody has moved stand in lanes and share the height of theirs. One
// more or one less makes the others in it shrink or grow. They start below the
// pane header, around the ones in fixed spots.
//
// They belong at the right. Among three columns they leave the one in use
// alone: a window stays at its last x, in before, until that is in the way, and
// then takes the nearest lane over another column. With fewer columns each
// change of focus would move them, so they stay and end above the input boxes.
export function stack(before: (number | undefined)[], others: Rect[], area: Area, desk: Desk = { columns: [], focused: 0, inputs: [] }): Rect[] {
  const width = Math.min(348, area.width - 2 * edge)
  const top = area.height < 300 ? edge : headroom, bottom = area.height - edge
  const right = area.width - edge - width, apart = spacious(desk, area)
  const stays = (x?: number) => apart && !desk.resized && x !== undefined && !covers({ x, y: 0, width, height: area.height }, area, desk)
  const spots: number[] = []
  if (apart) {
    for (const x of before) if (stays(x)) spots.push(x!)
    for (const column of desk.columns.toReversed()) {
      const from = Math.max(column.left, 0), to = Math.min(column.right, area.width)
      if (column === desk.columns[desk.focused] || to - from < width + edge) continue
      for (let x = Math.max(edge, to - edge - width); x >= from; x -= width + gutter) spots.push(x)
    }
  }
  const above = !spots.length
  if (above) for (let x = right; x >= edge; x -= width + gutter) spots.push(x)
  if (desk.roomy) spots.unshift(right)

  const lanes: Lane[] = []
  let fallback: Lane | undefined
  for (const x of spots) {
    if (lanes.some(l => Math.abs(l.x - x) < width)) continue
    const inputs = above && !(desk.roomy && x === right) ? desk.inputs.filter(i => i.left < x + width && i.right > x) : []
    const limit = Math.min(...inputs.map(i => i.top - gutter), bottom)
    // In a very short window there is no way to spare the input box.
    const tight = limit < bottom && limit - top >= floatMin.height
    const end = tight ? limit : bottom, least = tight ? floatMin.height : shortest
    fallback ??= { x, from: top, room: end - top, rows: 1, least, items: [] }
    for (const { from, room } of free(x, width, others, top, end)) {
      const rows = Math.floor((room + gutter) / (least + gutter))
      if (rows > 0) lanes.push({ x, from, room, rows, least, items: [] })
    }
  }
  if (!lanes.length) lanes.push(fallback!)

  // Those that stay come first. The others fill up the lanes in order, or from
  // the nearest one if they have to move.
  const rest = before.flatMap((x, i) => {
    const own = !desk.roomy && stays(x) ? lanes.find(l => l.x === x && l.items.length < l.rows) : undefined
    if (!own) return [i]
    own.items.push(i)
    return []
  })
  for (const i of rest) {
    const x = apart && !desk.roomy ? before[i] : undefined
    const load = (l: Lane) => l.items.length < l.rows ? 0 : l.items.length / l.rows
    const distance = (l: Lane) => x === undefined ? 0 : Math.abs(l.x - x)
    lanes.reduce((a, b) => (load(b) - load(a) || distance(b) - distance(a)) < 0 ? b : a).items.push(i)
  }
  const slots: Rect[] = []
  for (const { x, from, room, least, items } of lanes) {
    // When they don't all fit, the ones in a lane overlap evenly. Each keeps
    // its title and as much of its text as possible in view.
    const n = items.length
    const share = Math.floor((room - (n - 1) * gutter) / n)
    const height = share >= least ? Math.min(340, share) : clamp(room - 26 * (n - 1), Math.min(90, room), Math.min(shortest, room))
    const step = n > 1 ? Math.min(height + gutter, (room - height) / (n - 1)) : 0
    items.sort((a, b) => a - b).forEach((i, row) => { slots[i] = { x, y: from + row * step, width, height } })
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
