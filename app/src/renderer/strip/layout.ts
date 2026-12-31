export interface Address { host: string, thread: string | null, machine?: string }
export interface Pane extends Address { width: number | null }
// A gap counts visible panes to the left. Entries in the same gap retain
// their left-to-right order, even when restored in a different order.
export interface Stowed extends Pane { thread: string, gap: number }
export interface Layout { panes: Pane[], focused: number, stowed?: Stowed[] }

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

export function focus(layout: Layout, index: number): Layout {
  return { ...layout, focused: Math.max(0, Math.min(index, layout.panes.length - 1)) }
}

function shift(layout: Layout, after: number, delta: number): Layout {
  if (!layout.stowed?.length) return layout
  const stowed = layout.stowed.map(p => p.gap > after ? { ...p, gap: p.gap + delta } : p)
  return { ...layout, stowed }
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

export function dismissStowed(layout: Layout, item: Stowed): Layout {
  return { ...layout, stowed: layout.stowed?.filter(p => !same(p, item)) }
}

function unhide(layout: Layout, item: Stowed, gap = item.gap): Layout {
  const panes = layout.panes.slice()
  panes.splice(gap, 0, pane(item, item.width))
  const position = layout.stowed!.indexOf(item)
  const stowed = layout.stowed!.flatMap((p, i) => {
    if (p === item) return []
    return p.gap > gap || p.gap === gap && i > position ? [{ ...p, gap: p.gap + 1 }] : [p]
  })
  return { panes, focused: gap, stowed }
}

// Gaps are numbered before removal, from 0 to panes.length.
export function move(layout: Layout, from: number, gap: number): Layout {
  const panes = layout.panes.slice()
  const focused = gap > from ? gap - 1 : gap
  if (from === focused) return focus(layout, from)
  const [moving] = panes.splice(from, 1)
  panes.splice(focused, 0, moving)
  return { ...shift(shift(layout, from, -1), focused, 1), panes, focused }
}

function find(layout: Layout, address: Address) {
  return layout.panes.findIndex(p => same(p, address))
}

export function insert(layout: Layout, gap: number, address: Address): Layout {
  const from = find(layout, address)
  if (from >= 0) return move(layout, from, gap)
  const hidden = layout.stowed?.find(p => same(p, address))
  if (hidden) return unhide(layout, hidden, gap)
  const panes = layout.panes.slice()
  panes.splice(gap, 0, pane(address))
  return { ...shift(layout, gap, 1), panes, focused: gap }
}

export function replace(layout: Layout, i: number, address: Address): Layout {
  const from = find(layout, address)
  if (from === i) return focus(layout, i)
  const panes = layout.panes.slice()
  panes[i] = pane(address, panes[i].width)
  if (from >= 0) return close({ ...layout, panes, focused: i }, from)
  const hidden = layout.stowed?.find(p => same(p, address))
  return { ...(hidden ? dismissStowed(layout, hidden) : layout), panes, focused: i }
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
    return { panes, stowed, focused: index }
  }
  const from = find(layout, address)
  if (from < 0) return replace(layout, index, address)
  const panes = layout.panes.slice()
  panes[from] = layout.panes[index]
  panes[index] = layout.panes[from]
  return { ...layout, panes, focused: index }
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
  const next = panes.length ? { panes, focused } : initial()
  if (!Array.isArray(saved.stowed) || !saved.stowed.length) return next
  const stowed = saved.stowed.flatMap(p => {
    const item = p?.thread && keep(p)
    return item ? [{ ...item, thread: p.thread, gap: gaps[p.gap] ?? panes.length }] : []
  })
  return { ...next, stowed: stowed.sort((a, b) => a.gap - b.gap) }
}

export interface Routes { hosts: string[], identities: Map<string, string>, connecting: boolean }

// An SSH rename may be confirmed after the local preferences arrive. Keep
// the desired layout (and its reading anchors) while any such route is still
// unknown. The UI only sees panes whose hosts actually exist.
export function bindLayout(saved: Layout, { hosts, identities, connecting }: Routes) {
  const known = new Set(identities.values())
  const changed = (p: Pane) => !hosts.includes(p.host) || !!p.thread && (
    identities.has(p.host) ? identities.get(p.host) !== p.machine : !!p.machine && known.has(p.machine))
  if (!saved.panes.some(changed) && !saved.stowed?.some(changed)) {
    return { visible: saved, retained: saved, missing: [] }
  }
  const visible = restore(saved, hosts, identities)
  const missing = connecting ? saved.panes.concat(saved.stowed ?? []).filter(p =>
    p.thread && p.machine && !known.has(p.machine) && changed(p)) : []
  return { visible, retained: missing.length ? saved : visible, missing }
}

// If the user has rearranged visible panes during connection, bring the
// late arrivals back on the shelf instead of displacing the new work.
export function editLayout(saved: Layout, routes: Routes, change: Layout | ((layout: Layout) => Layout)) {
  const { visible, retained, missing } = bindLayout(saved, routes)
  const next = typeof change === 'function' ? change(visible) : change
  if (next === visible) return retained
  if (!missing.length) return next
  const stowed = [...next.stowed ?? []]
  for (const p of missing) {
    if (p.thread && !next.panes.some(t => same(t, p)) && !stowed.some(t => same(t, p))) {
      stowed.push({ ...p, thread: p.thread, gap: next.panes.length })
    }
  }
  return { ...next, stowed }
}
