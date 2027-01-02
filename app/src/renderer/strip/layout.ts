export interface Address { host: string, thread: string | null, machine?: string }
export interface Pane extends Address { width: number | null }
// A conversation off the strip keeps its place between the columns. They sit
// at 0, 1, 2…, so a gap of 0.5 is between the first two. Gaps are distinct:
// neighbours come back in order, whichever returns first.
// One that was a picture-in-picture window comes back as one. hidden is its
// position among the windows that were put away together.
export interface Stowed extends Pane { thread: string, gap: number, float?: boolean, box?: Box, hidden?: { at: number, z: number } }
// A picture-in-picture window. It has no gap if it was never a column. Once
// moved it has a box, measured from the nearest edges so it stays in its
// corner when the window is resized. An auto box only kept a window in its
// spot while the user moved another one. It still makes way.
export interface Box { x: number, y: number, width: number, height: number, right?: boolean, bottom?: boolean, auto?: boolean }
export interface Float extends Pane { thread: string, gap?: number, box?: Box, z: number }
// A conversation has exactly one place. Focus is on a column, unless active
// names the float that has it. That need not be the topmost one.
export interface Layout { panes: Pane[], focused: number, stowed?: Stowed[], floats?: Float[], active?: string }

export const minWidth = 360
// Around and between the columns. The styles call it --gap.
export const columnGap = 8
// Two automatic columns with the gap and the margins.
export const splitWidth = 2 * minWidth + 3 * columnGap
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

export function activeFloat(layout: Layout) {
  return layout.active ? layout.floats?.find(p => anchorKey(p) === layout.active) : undefined
}

// The conversation that shortcuts and commands act on.
export function selected(layout: Layout): Pane {
  return activeFloat(layout) ?? layout.panes[layout.focused]
}

// Acting on a column takes the focus back from a float.
const grounded = (layout: Layout): Layout => layout.active ? { ...layout, active: undefined } : layout

export function focus(layout: Layout, index: number): Layout {
  return { ...grounded(layout), focused: Math.max(0, Math.min(index, layout.panes.length - 1)) }
}

// Columns from left to right, then the floats.
export function step(layout: Layout, direction: 1 | -1): Layout | undefined {
  const { panes, focused, floats = [] } = layout
  const current = activeFloat(layout)
  const at = (current ? panes.length + floats.indexOf(current) : focused) + direction
  if (at < 0 || at >= panes.length + floats.length) return
  return at < panes.length ? focus(layout, at) : float(layout, floats[at - panes.length], true)
}

// Renumber the gaps after the columns change. slot maps a gap to the column
// that now follows it, and must keep the order.
function rehome(layout: Layout, slot: (gap: number) => number): Layout {
  const away = [...layout.stowed ?? [], ...layout.floats ?? []].filter(p => p.gap !== undefined).sort((a, b) => a.gap! - b.gap!)
  const slots = away.map(p => slot(p.gap!))
  const gaps = new Map<Pane, number>(away.map((p, i) => {
    const first = slots.indexOf(slots[i]), count = slots.lastIndexOf(slots[i]) - first + 1
    return [p, slots[i] - 1 + (i - first + 1) / (count + 1)]
  }))
  const next = { ...layout }
  if (layout.stowed) next.stowed = layout.stowed.map(p => ({ ...p, gap: gaps.get(p) ?? p.gap }))
  if (layout.floats) next.floats = layout.floats.map(p => ({ ...p, gap: gaps.get(p) }))
  return next
}
// Column i goes, or a column arrives at a gap.
const without = (i: number) => (gap: number) => Math.ceil(gap) - Number(gap > i)
const arriving = (at: number) => (gap: number) => Math.ceil(gap) + Number(gap > at)

export function close(layout: Layout, i: number): Layout {
  const panes = layout.panes.filter((_, j) => i !== j)
  const focused = layout.focused - (i <= layout.focused ? 1 : 0)
  return { ...rehome(layout, without(i)), ...(panes.length ? { panes, focused: Math.max(0, focused) } : initial()) }
}

// Items come in like their columns, from left to right. The user can move them.
function add(items: Stowed[] = [], item: Stowed) {
  const at = items.findIndex(p => p.gap > item.gap)
  return items.toSpliced(at < 0 ? items.length : at, 0, item)
}

export function stow(layout: Layout, i: number): Layout {
  const item = layout.panes[i]
  if (!item?.thread) return layout
  return close({ ...layout, stowed: add(layout.stowed, { ...item, thread: item.thread, gap: i }) }, i)
}

export function dismissStowed(layout: Layout, item: Address): Layout {
  return { ...layout, stowed: layout.stowed?.filter(p => !same(p, item)) }
}

// Move an item on the shelf. at is numbered before removal. Where it returns
// to in the strip stays the same.
export function arrange(layout: Layout, item: Address, at: number): Layout {
  const items = layout.stowed ?? [], from = items.findIndex(p => same(p, item))
  if (from < 0 || at === from || at === from + 1) return layout
  return { ...layout, stowed: items.toSpliced(from, 1).toSpliced(at > from ? at - 1 : at, 0, items[from]) }
}

export function dismissFloat(layout: Layout, item: Address): Layout {
  const floats = layout.floats?.filter(p => !same(p, item))
  return activeFloat({ ...layout, floats }) ? { ...layout, floats } : { ...grounded(layout), floats }
}

export function findFloat(layout: Layout, address: Address) {
  return layout.floats?.find(p => same(p, address))
}

// Lift a conversation out of its column or off the shelf, or open one that
// has no place yet. A second request for the same one brings it forward.
// Unless it is made active, the keyboard stays where it is.
export function float(layout: Layout, address: Address, active = false): Layout {
  const { thread } = address
  if (!thread) return layout
  const z = (frontmost(layout)?.z ?? 0) + 1
  const current = findFloat(layout, address)
  if (current) {
    return { ...layout, active: active ? anchorKey(current) : layout.active, floats: current.z === z - 1 ? layout.floats
      : layout.floats!.map(p => p === current ? { ...p, z } : p) }
  }
  const i = find(layout, address)
  const hidden = layout.stowed?.find(p => same(p, address))
  const item: Float = { ...pane(address, (i >= 0 ? layout.panes[i] : hidden)?.width), thread, z,
    gap: i >= 0 ? i : hidden?.gap, box: hidden?.box }
  const next = { ...layout, floats: [...layout.floats ?? [], item], active: active ? anchorKey(item) : layout.active }
  return i >= 0 ? close(next, i) : hidden ? dismissStowed(next, hidden) : next
}

export function setBoxes(layout: Layout, boxes: ReadonlyMap<string, Box>): Layout {
  return { ...layout, floats: layout.floats?.map(p => boxes.has(key(p)) ? { ...p, box: boxes.get(key(p)) } : p) }
}

// Put a conversation on the shelf from wherever it is now.
export function shelve(layout: Layout, address: Address, hidden?: Stowed['hidden']): Layout {
  const i = find(layout, address)
  const { thread } = address
  if (i >= 0) return stow(layout, i)
  if (!thread || layout.stowed?.some(p => same(p, address))) return layout
  const item = findFloat(layout, address)
  const { gap = layout.panes.length, box } = item ?? {}
  const shape = item && { float: true, ...box && { box }, ...hidden && { hidden } }
  const stowed = add(layout.stowed, { ...pane(address, item?.width), thread, gap, ...shape })
  return rehome({ ...item ? dismissFloat(layout, item) : layout, stowed }, Math.ceil)
}

// Like minimizing a window. It comes back in the shape it had.
export function unstow(layout: Layout, item: Stowed): Layout {
  return item.float ? float(layout, item, true) : open(layout, item)
}

// Clear the view in one go, and bring the same windows back. Ones put on the
// shelf by hand stay there, unless there are no others to bring back.
export function toggleFloats(layout: Layout): Layout {
  if (layout.floats?.length) {
    // Windows put away earlier and not brought back yet come before these.
    const earlier = layout.stowed?.flatMap(p => p.hidden ?? []) ?? []
    const at = Math.max(0, ...earlier.map(h => h.at + 1)), z = Math.max(0, ...earlier.map(h => h.z))
    return layout.floats.reduce((all, p, i) => shelve(all, p, { at: at + i, z: z + p.z }), layout)
  }
  const windows = layout.stowed?.filter(p => p.float) ?? []
  const together = windows.filter(p => p.hidden).sort((a, b) => a.hidden!.at - b.hidden!.at)
  if (!together.length) return windows.reduce((all, p) => float(all, p), layout)
  const next = together.reduce((all, p) => float(all, p), layout)
  return { ...next, floats: next.floats!.map((p, i) => ({ ...p, z: together[i].hidden!.z })) }
}

// The last pane leaves a new-thread landing page, which makes way for the
// next conversation.
const landing = ({ panes }: Layout) => panes.length === 1 && !panes[0].thread

// Put a float back in the strip. Without a column to return to, it goes
// beside the focused one.
export function dock(layout: Layout, address: Address): Layout {
  const item = findFloat(layout, address)
  return item ? open(layout, item, item.gap === undefined && !landing(layout)) : layout
}

// The position is numbered before removal, from 0 to panes.length.
export function move(layout: Layout, from: number, to: number): Layout {
  const panes = layout.panes.slice()
  const focused = to > from ? to - 1 : to
  if (from === focused) return focus(layout, from)
  const [moving] = panes.splice(from, 1)
  panes.splice(focused, 0, moving)
  return { ...rehome(rehome(grounded(layout), without(from)), arriving(focused)), panes, focused }
}

function find(layout: Layout, address: Address) {
  return layout.panes.findIndex(p => same(p, address))
}

export function insert(layout: Layout, to: number, address: Address, width: number | null = null): Layout {
  const from = find(layout, address)
  if (from >= 0) return move(layout, from, to)
  const hidden = layout.stowed?.find(p => same(p, address))
  const item = hidden ?? findFloat(layout, address)
  const rest = hidden ? dismissStowed(layout, hidden) : item ? dismissFloat(layout, item) : layout
  // Back between the same columns, it also keeps its place among the
  // others that left from there.
  const gap = item?.gap !== undefined && Math.ceil(item.gap) === to ? item.gap : to
  const panes = layout.panes.toSpliced(to, 0, item ? pane(item, item.width) : pane(address, width))
  return { ...rehome(grounded(rest), arriving(gap)), panes, focused: to }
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
  // Wherever it is waiting, it returns to the column it came from.
  const gap = (layout.stowed?.find(p => same(p, address)) ?? findFloat(layout, address))?.gap
  if (gap !== undefined) {
    const next = insert(layout, Math.ceil(gap) + 0, address)
    return !newPane && landing(layout) ? close(next, 1 - next.focused) : next
  }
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
  // How many of the first n columns are left.
  const kept = [0]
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
    kept.push(panes.length)
  })
  const next: Layout = panes.length ? { panes, focused } : initial()
  const floats = list(saved.floats).flatMap(p => {
    const item = p?.thread && keep(p)
    if (item && saved.active === anchorKey(p)) next.active = anchorKey(item)
    return item ? [{ ...item, thread: p.thread, box: p.box, z: p.z, gap: p.gap }] : []
  })
  if (floats.length) next.floats = floats
  const stowed = list(saved.stowed).flatMap(p => {
    const item = p?.thread && keep(p)
    return item ? [{ ...item, thread: p.thread, gap: p.gap, ...p.float && { float: true }, ...p.box && { box: p.box }, ...p.hidden && { hidden: p.hidden } }] : []
  })
  if (list(saved.stowed).length) next.stowed = stowed
  return rehome(next, gap => kept[Math.ceil(gap)] ?? panes.length)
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
    const lifted = findFloat(saved, p)
    if (lifted) floats.push(lifted)
    else stowed.push({ ...p, thread: p.thread, gap: next.panes.length })
  }
  // Their gaps are from before the columns were rearranged.
  return rehome({ ...next, stowed, floats }, gap => Math.min(Math.ceil(gap), next.panes.length))
}
