export interface Address { host: string, thread: string | null, machine?: string }
export interface Pane extends Address { width: number | null }
// A gap counts visible panes to the left. Entries in the same gap retain
// their left-to-right order, even when restored in a different order.
// One that was a picture-in-picture window comes back as one.
export interface Stowed extends Pane { thread: string, gap: number, float?: boolean, box?: Box }
// A picture-in-picture window. It remembers the column it was lifted from,
// if any. Once moved it has a box, measured from the nearest edges so it
// stays in its corner when the window is resized.
export interface Box { x: number, y: number, width: number, height: number, right?: boolean, bottom?: boolean }
export interface Float extends Pane { thread: string, gap?: number, box?: Box, z: number }
// A conversation has exactly one place. Focus is on a column, or on the
// topmost float while floating is set.
export interface Layout { panes: Pane[], focused: number, stowed?: Stowed[], floats?: Float[], floating?: boolean }

export const minWidth = 360
// Two automatic columns, the 6px gap and 6px margins on each side.
export const splitWidth = 2 * minWidth + 18
export const blank: Address = { host: '', thread: null }
export const key = ({ host, thread }: Address) => thread === null ? 'new' : host + '/' + thread
export const anchorKey = (p: Address) => p.machine ? '@' + p.machine + '/' + p.thread : key(p)
export const same = (a: Address, b: Address) => a.machine && b.machine
  ? a.machine === b.machine && a.thread === b.thread : key(a) === key(b)
const pane = ({ host, thread, machine }: Address, width: number | null = null): Pane => ({ host, thread, machine, width })
export const initial = (): Layout => ({ panes: [pane(blank)], focused: 0 })

export function everything(layout: Layout): Pane[] {
  return [...layout.panes, ...layout.stowed ?? [], ...layout.floats ?? []]
}

export function frontmost(layout: Layout) {
  return layout.floats?.reduce<Float | undefined>((top, p) => top && top.z > p.z ? top : p, undefined)
}

// The conversation that shortcuts and commands act on.
export function selected(layout: Layout): Pane {
  return layout.floating && frontmost(layout) || layout.panes[layout.focused]
}

// Acting on a column takes the focus back from a float.
const grounded = (layout: Layout): Layout => layout.floating ? { ...layout, floating: false } : layout

export function focus(layout: Layout, index: number): Layout {
  return { ...grounded(layout), focused: Math.max(0, Math.min(index, layout.panes.length - 1)) }
}

// Columns from left to right, then the floats.
export function step(layout: Layout, direction: 1 | -1): Layout | undefined {
  const { panes, focused, floats = [] } = layout
  const at = (layout.floating ? panes.length + floats.indexOf(frontmost(layout)!) : focused) + direction
  if (at < 0 || at >= panes.length + floats.length) return
  return at < panes.length ? focus(layout, at) : float(layout, floats[at - panes.length], true)
}

function shift(layout: Layout, after: number, delta: number): Layout {
  const slide = <P extends { gap?: number }>(p: P) => p.gap !== undefined && p.gap > after ? { ...p, gap: p.gap + delta } : p
  const next = { ...layout }
  if (layout.stowed?.length) next.stowed = layout.stowed.map(slide)
  if (layout.floats?.length) next.floats = layout.floats.map(slide)
  return next
}

export function close(layout: Layout, i: number): Layout {
  const panes = layout.panes.filter((_, j) => i !== j)
  const focused = layout.focused - (i <= layout.focused ? 1 : 0)
  return { ...shift(layout, i, -1), ...(panes.length ? { panes, focused: Math.max(0, focused) } : initial()) }
}

export function stow(layout: Layout, i: number): Layout {
  const item = layout.panes[i]
  if (!item?.thread) return layout
  const next = close(layout, i)
  const stowed = next.stowed?.slice() ?? []
  const before = layout.stowed?.findIndex(p => p.gap > i) ?? -1
  stowed.splice(before < 0 ? stowed.length : before, 0, { ...item, thread: item.thread, gap: i })
  return { ...next, stowed }
}

export function dismissStowed(layout: Layout, item: Address): Layout {
  return { ...layout, stowed: layout.stowed?.filter(p => !same(p, item)) }
}

export function dismissFloat(layout: Layout, item: Address): Layout {
  const floats = layout.floats?.filter(p => !same(p, item))
  const next = { ...layout, floats }
  return layout.floating && same(frontmost(layout)!, item) ? grounded(next) : next
}

export function findFloat(layout: Layout, address: Address) {
  return layout.floats?.find(p => same(p, address))
}

// Lift a conversation out of its column or off the shelf, or open one that
// has no place yet. A second request for the same one brings it forward.
export function float(layout: Layout, address: Address, active = false): Layout {
  const { thread } = address
  if (!thread) return layout
  const z = (frontmost(layout)?.z ?? 0) + 1
  const current = findFloat(layout, address)
  if (current) {
    return { ...layout, floating: active || layout.floating, floats: current.z === z - 1 ? layout.floats
      : layout.floats!.map(p => p === current ? { ...p, z } : p) }
  }
  const i = find(layout, address)
  const hidden = layout.stowed?.find(p => same(p, address))
  const next = i >= 0 ? close(layout, i) : hidden ? dismissStowed(layout, hidden) : layout
  const item: Float = { ...pane(address, (i >= 0 ? layout.panes[i] : hidden)?.width), thread, z,
    gap: i >= 0 ? i : hidden?.gap, box: hidden?.box }
  return { ...next, floats: [...next.floats ?? [], item], floating: active }
}

export function setBoxes(layout: Layout, boxes: ReadonlyMap<string, Box>): Layout {
  return { ...layout, floats: layout.floats?.map(p => boxes.has(key(p)) ? { ...p, box: boxes.get(key(p)) } : p) }
}

// Put a conversation on the shelf from wherever it is now.
export function shelve(layout: Layout, address: Address): Layout {
  const i = find(layout, address)
  const { thread } = address
  if (i >= 0) return stow(layout, i)
  if (!thread || layout.stowed?.some(p => same(p, address))) return layout
  const item = findFloat(layout, address)
  const { gap = layout.panes.length, box } = item ?? {}
  const shape = item && { float: true, ...box && { box } }
  const stowed = layout.stowed?.slice() ?? []
  const before = stowed.findIndex(p => p.gap > gap)
  stowed.splice(before < 0 ? stowed.length : before, 0, { ...pane(address, item?.width), thread, gap, ...shape })
  return { ...item ? dismissFloat(layout, item) : layout, stowed }
}

// Like minimizing a window. It comes back in the shape it had.
export function unstow(layout: Layout, item: Stowed): Layout {
  return item.float ? float(layout, item, true) : open(layout, item)
}

// Clear the view in one go, and bring the same windows back.
export function toggleFloats(layout: Layout): Layout {
  if (layout.floats?.length) return layout.floats.reduce(shelve, layout)
  return (layout.stowed ?? []).filter(p => p.float).reduce((all, p) => float(all, p), layout)
}

// Put a float back in the strip. Without a column to return to, it goes
// beside the focused one.
export function dock(layout: Layout, address: Address): Layout {
  const item = findFloat(layout, address)
  if (!item) return layout
  const next = dismissFloat(layout, item)
  if (next.panes.length === 1 && !next.panes[0].thread) return replace(next, 0, item)
  return insert(next, Math.min(item.gap ?? next.focused + 1, next.panes.length), item, item.width)
}

function unhide(layout: Layout, item: Stowed, gap = item.gap): Layout {
  const panes = layout.panes.slice()
  panes.splice(gap, 0, pane(item, item.width))
  const position = layout.stowed!.indexOf(item)
  const stowed = layout.stowed!.flatMap((p, i) => {
    if (p === item) return []
    return p.gap > gap || p.gap === gap && i > position ? [{ ...p, gap: p.gap + 1 }] : [p]
  })
  return { ...shift(grounded(layout), gap - 1, 1), panes, focused: gap, stowed }
}

// Gaps are numbered before removal, from 0 to panes.length.
export function move(layout: Layout, from: number, gap: number): Layout {
  const panes = layout.panes.slice()
  const focused = gap > from ? gap - 1 : gap
  if (from === focused) return focus(layout, from)
  const [moving] = panes.splice(from, 1)
  panes.splice(focused, 0, moving)
  return { ...shift(shift(grounded(layout), from, -1), focused, 1), panes, focused }
}

function find(layout: Layout, address: Address) {
  return layout.panes.findIndex(p => same(p, address))
}

export function insert(layout: Layout, gap: number, address: Address, width: number | null = null): Layout {
  const from = find(layout, address)
  if (from >= 0) return move(layout, from, gap)
  const hidden = layout.stowed?.find(p => same(p, address))
  if (hidden) return unhide(layout, hidden, gap)
  const lifted = findFloat(layout, address)
  if (lifted) return insert(dismissFloat(layout, lifted), gap, address, lifted.width)
  const panes = layout.panes.slice()
  panes.splice(gap, 0, pane(address, width))
  return { ...shift(grounded(layout), gap, 1), panes, focused: gap }
}

export function replace(layout: Layout, i: number, address: Address): Layout {
  const from = find(layout, address)
  if (from === i) return focus(layout, i)
  const panes = layout.panes.slice()
  panes[i] = pane(address, panes[i].width)
  if (from >= 0) return close({ ...grounded(layout), panes, focused: i }, from)
  const hidden = layout.stowed?.some(p => same(p, address))
  const next = hidden ? dismissStowed(layout, address) : findFloat(layout, address) ? dismissFloat(layout, address) : layout
  return { ...grounded(next), panes, focused: i }
}

// The sides insert or move. Centre drops never discard another open
// pane when the dragged thread already has a place on the strip.
export type Side = 'before' | 'after' | 'center'
export function place(layout: Layout, index: number, side: Side, address: Address): Layout {
  if (side !== 'center') return insert(layout, side === 'after' ? index + 1 : index, address)
  const hidden = layout.stowed?.find(p => same(p, address))
  if (hidden) {
    // Treat the shelf as another open slot. Swapping with it never closes
    // the displaced conversation, and a blank pane has nothing to stow.
    const target = layout.panes[index]
    const panes = layout.panes.slice()
    panes[index] = pane(hidden, hidden.width)
    const stowed = layout.stowed!.flatMap(p => p !== hidden ? [p] : target.thread
      ? [{ ...target, thread: target.thread, gap: hidden.gap }] : [])
    return { ...grounded(layout), panes, stowed, focused: index }
  }
  const from = find(layout, address)
  if (from < 0) return replace(layout, index, address)
  const panes = layout.panes.slice()
  panes[from] = layout.panes[index]
  panes[index] = layout.panes[from]
  return { ...grounded(layout), panes, focused: index }
}

export function open(layout: Layout, address: Address, newPane = false): Layout {
  const i = find(layout, address)
  if (i >= 0) return focus(layout, i)
  const hidden = layout.stowed?.find(p => same(p, address))
  if (hidden) {
    const next = unhide(layout, hidden)
    // The last pane leaves a new-thread landing page. Keep it only when
    // explicitly opening alongside it.
    return !newPane && layout.panes.length === 1 && !layout.panes[0].thread
      ? close(next, 1 - next.focused) : next
  }
  // Opening a float reads it in full. It returns to the column it came
  // from, as a stowed conversation does.
  if (!newPane && findFloat(layout, address)?.gap !== undefined) return dock(layout, address)
  return newPane || address.thread === null
    ? insert(layout, layout.focused + 1, address)
    : replace(layout, layout.focused, address)
}

export interface Pair { left: number, right: number, viewport: number }

// The divider transfers exactly the same width between neighbours. The
// pointer-down measurements stay stable while CSS redistributes free space.
export function resize(layout: Layout, i: number, pair: Pair, delta: number): Layout {
  const total = pair.left + pair.right
  const lower = Math.max(minWidth, total - pair.viewport)
  const upper = Math.min(total - minWidth, pair.viewport)
  if (upper <= lower) return layout
  const left = Math.min(upper, Math.max(lower, pair.left + delta))
  const panes = layout.panes.slice()
  panes[i] = { ...panes[i], width: left }
  panes[i + 1] = { ...panes[i + 1], width: total - left }
  return { ...layout, panes }
}

export function resetWidths(layout: Layout, i: number): Layout {
  const panes = layout.panes.map((p, j) => i === j || i + 1 === j ? { ...p, width: null } : p)
  return { ...layout, panes }
}

const list = <T>(items?: T[]) => Array.isArray(items) ? items : []
export function restore(saved: Layout, hosts: string[], online?: Map<string, string>): Layout {
  const panes: Pane[] = []
  const seen = new Set<string>()
  const gaps = [0]
  function keep(p: Pane) {
    const machine = p.thread ? p.machine ?? online?.get(p.host) : undefined
    // Only a welcome carrying the original ID can vouch for a renamed
    // alias. Never infer a new route from the thread ID or display name.
    const host = machine && online && online.get(p.host) !== machine
      ? [...online].find(([, id]) => id === machine)?.[0] ?? p.host : p.host
    if (!hosts.includes(host) || machine && online?.has(host) && online.get(host) !== machine) return
    const item = pane({ host, thread: p.thread, machine }, p.width)
    if (seen.has(anchorKey(item))) return
    seen.add(anchorKey(item))
    return item
  }
  let focused = 0
  saved.panes.forEach((p, i) => {
    const item = keep(p)
    if (item) {
      if (i <= saved.focused) focused = panes.length
      panes.push(item)
    } else if (i === saved.focused && p.thread) {
      // Two aliases can resolve to one thread after both handshakes.
      const survivor = panes.findIndex(other => same(other, { ...p, machine: p.machine ?? online?.get(p.host) }))
      if (survivor >= 0) focused = survivor
    }
    gaps.push(panes.length)
  })
  const next: Layout = panes.length ? { panes, focused } : initial()
  const floats = list(saved.floats).flatMap(p => {
    const item = p?.thread && keep(p)
    return item ? [{ ...item, thread: p.thread, box: p.box, z: p.z, gap: p.gap === undefined ? undefined : gaps[p.gap] ?? panes.length }] : []
  })
  if (floats.length) next.floats = floats
  const stowed = list(saved.stowed).flatMap(p => {
    const item = p?.thread && keep(p)
    return item ? [{ ...item, thread: p.thread, gap: gaps[p.gap] ?? panes.length, ...p.float && { float: true }, ...p.box && { box: p.box } }] : []
  })
  if (list(saved.stowed).length) next.stowed = stowed.sort((a, b) => a.gap - b.gap)
  return next
}

export interface Routes { hosts: string[], identities: Map<string, string>, connecting: boolean }

// An SSH rename may be confirmed after the local preferences arrive. Keep
// the desired layout (and its reading anchors) while any such route is still
// unknown. The UI only sees panes whose hosts actually exist.
export function bindLayout(saved: Layout, { hosts, identities, connecting }: Routes) {
  const known = new Set(identities.values())
  const changed = (p: Pane) => !hosts.includes(p.host) || !!p.thread && (
    identities.has(p.host) ? identities.get(p.host) !== p.machine : !!p.machine && known.has(p.machine))
  const all = everything(saved)
  if (!all.some(changed)) {
    return { visible: saved, retained: saved, missing: [] }
  }
  const visible = restore(saved, hosts, identities)
  const missing = connecting ? all.filter(p =>
    p.thread && p.machine && !known.has(p.machine) && changed(p)) : []
  return { visible, retained: missing.length ? saved : visible, missing }
}

// If the user has rearranged visible panes during connection, bring the
// late arrivals back on the shelf instead of displacing the new work.
// Floats displace nothing, so they keep their place.
export function editLayout(saved: Layout, routes: Routes, change: Layout | ((layout: Layout) => Layout)) {
  const { visible, retained, missing } = bindLayout(saved, routes)
  const next = typeof change === 'function' ? change(visible) : change
  if (next === visible) return retained
  if (!missing.length) return next
  const stowed = [...next.stowed ?? []], floats = [...next.floats ?? []]
  const open = everything(next)
  for (const p of missing) {
    if (!p.thread || open.some(t => same(t, p))) continue
    if ('z' in p) floats.push(p as Float)
    else stowed.push({ ...p, thread: p.thread, gap: next.panes.length })
  }
  return { ...next, stowed, floats }
}
