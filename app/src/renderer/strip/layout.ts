import type { Bounds } from '../../shared/messages'

export interface Address { host: string, thread: string | null, machine?: string }
// A column shows one conversation. Others can wait in it, as tabs on either
// side of that one.
export interface Pane extends Address { width: number | null, before?: Address[], after?: Address[] }
// A picture-in-picture window. Once moved it has a box, measured from the
// nearest edges so it stays in its corner when the app window is resized. An
// auto box only kept a window in its spot while the user moved another one. It
// still makes way.
export interface Box { x: number, y: number, width: number, height: number, right?: boolean, bottom?: boolean, auto?: boolean }
// It keeps its place between the columns, unless it never was in one. They
// sit at 0, 1, 2…, so a gap of 0.5 is between the first two. Gaps are
// distinct: neighbours come back in order, whichever returns first. One that
// was a tab goes back to the mates it had.
// A folded one is a small tag in its spot. It opens under the pointer or with
// the keyboard in it. 'all' means that it was folded along with the rest.
export interface Float extends Address {
  thread: string, width: number | null, gap?: number, mates?: string[], box?: Box, z: number, folded?: true | 'all'
  // Where the user has put the tag, if it isn't at the corner of the window.
  tag?: Box
  // A window of its own on the desktop. This is the free area of that screen,
  // and what box and tag are then measured in.
  desk?: Bounds
}
// A conversation has exactly one place. Focus is on a column, unless active
// names the float that has it. That need not be the topmost one.
export interface Layout { panes: Pane[], focused: number, floats?: Float[], active?: string }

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
const bare = ({ host, thread, machine }: Address): Address => ({ host, thread, machine })
const pane = (address: Address, width: number | null = null): Pane => ({ ...bare(address), width })
export const initial = (): Layout => ({ panes: [pane(blank)], focused: 0 })

// Every conversation in a column, in order.
export const tabs = (p: Pane): Address[] => [...p.before ?? [], bare(p), ...p.after ?? []]
function column(list: Address[], at: number, width: number | null): Pane {
  return { ...pane(list[at], width), ...at > 0 && { before: list.slice(0, at) }, ...at < list.length - 1 && { after: list.slice(at + 1) } }
}
const holds = (p: Pane, address: Address) => tabs(p).some(t => same(t, address))

export function everything(layout: Layout): Address[] {
  return [...layout.panes.flatMap(tabs), ...layout.floats ?? []]
}

export function frontmost(layout: Layout) {
  return layout.floats?.reduce<Float | undefined>((top, p) => top && top.z > p.z ? top : p, undefined)
}

export function activeFloat(layout: Layout) {
  return layout.active ? layout.floats?.find(p => anchorKey(p) === layout.active) : undefined
}

// The conversation that shortcuts and commands act on.
export function selected(layout: Layout): Address {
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
  return at < panes.length ? focus(layout, at) : raise(layout, floats[at - panes.length])
}

// Renumber the gaps after the columns change. slot maps a gap to the column
// that now follows it, and must keep the order.
function rehome(layout: Layout, slot: (gap: number) => number): Layout {
  const away = (layout.floats ?? []).filter(p => p.gap !== undefined).sort((a, b) => a.gap! - b.gap!)
  const slots = away.map(p => slot(p.gap!))
  const gaps = new Map(away.map((p, i) => {
    const first = slots.indexOf(slots[i]), count = slots.lastIndexOf(slots[i]) - first + 1
    return [p, slots[i] - 1 + (i - first + 1) / (count + 1)]
  }))
  return away.length ? { ...layout, floats: layout.floats!.map(p => gaps.has(p) ? { ...p, gap: gaps.get(p) } : p) } : layout
}
// Column i goes, or a column arrives at a gap.
const without = (i: number) => (gap: number) => Math.ceil(gap) - Number(gap > i)
const arriving = (at: number) => (gap: number) => Math.ceil(gap) + Number(gap > at)

function remove(layout: Layout, i: number): Layout {
  const panes = layout.panes.filter((_, j) => i !== j)
  const focused = layout.focused - (i <= layout.focused ? 1 : 0)
  return { ...rehome(layout, without(i)), ...(panes.length ? { panes, focused: Math.max(0, focused) } : initial()) }
}

// Take a conversation out of the strip. The tab before it takes its place,
// which is where it was opened from. A column that is left empty goes away.
export function dismiss(layout: Layout, address: Address): Layout {
  const i = find(layout, address)
  if (i < 0) return layout
  const list = tabs(layout.panes[i]), shown = layout.panes[i].before?.length ?? 0
  if (list.length === 1) return remove(layout, i)
  const at = list.findIndex(t => same(t, address))
  list.splice(at, 1)
  return { ...layout, panes: layout.panes.with(i, column(list, Math.max(0, at <= shown ? shown - 1 : shown), layout.panes[i].width)) }
}
export const close = (layout: Layout, i: number) => dismiss(layout, layout.panes[i])

export function dismissFloat(layout: Layout, item: Address): Layout {
  const floats = layout.floats?.filter(p => !same(p, item))
  return activeFloat({ ...layout, floats }) ? { ...layout, floats } : { ...grounded(layout), floats }
}

export function findFloat(layout: Layout, address: Address) {
  return layout.floats?.find(p => same(p, address))
}

const update = (layout: Layout, item: Float, change: Partial<Float>): Layout =>
  ({ ...layout, floats: layout.floats!.map(p => p === item ? { ...p, ...change } : p) })

// Lift a conversation out of its column, or open one that has no place yet. A
// second request for the same one brings it forward. Unless it is made
// active, the keyboard stays where it is.
export function float(layout: Layout, address: Address, active = false): Layout {
  const { thread } = address
  if (!thread) return layout
  const current = findFloat(layout, address), z = (frontmost(layout)?.z ?? 0) + 1
  if (current) {
    const next = current.z === z - 1 && !current.folded ? layout : update(layout, current, { z, folded: undefined })
    return active ? { ...next, active: anchorKey(current) } : next
  }
  const i = find(layout, address), from = layout.panes[i]
  const left = from ? tabs(from).filter(t => t.thread && !same(t, address)) : []
  // Those that left before it find each other again in any order.
  const gone = from ? layout.floats?.filter(p => p.mates?.includes(anchorKey(address))) ?? [] : []
  const mates = [...left, ...gone].map(anchorKey)
  const item: Float = { ...bare(address), width: from && !left.length ? from.width : null, thread, z,
    ...from && { gap: left.length ? i + .5 : i }, ...mates.length && { mates } }
  const next = { ...layout, floats: [...layout.floats ?? [], item], active: active ? anchorKey(item) : layout.active }
  return rehome(dismiss(next, address), Math.ceil)
}

// Bring a window to the front, with the keyboard in it. A folded one opens
// for as long as that lasts.
export function raise(layout: Layout, address: Address): Layout {
  const item = findFloat(layout, address), top = frontmost(layout)
  if (!item || item === top && layout.active === anchorKey(item)) return layout
  return { ...item === top ? layout : update(layout, item, { z: top!.z + 1 }), active: anchorKey(item) }
}

export function fold(layout: Layout, address: Address): Layout {
  const item = findFloat(layout, address)
  if (!item) return layout
  const next = item.folded ? layout : update(layout, item, { folded: true })
  return layout.active === anchorKey(item) ? grounded(next) : next
}

export function setBoxes(layout: Layout, boxes: ReadonlyMap<string, Box>, tags: ReadonlyMap<string, Box | undefined> = new Map()): Layout {
  return { ...layout, floats: layout.floats?.map(p => boxes.has(key(p))
    ? { ...p, box: boxes.get(key(p)), ...tags.has(key(p)) && { tag: tags.get(key(p)) } } : p) }
}

// Clear the view in one go, and open the same windows again. Ones folded by
// hand stay that way, unless there are no others to open. Those on the desktop
// aren't in this view, and from in there it means that one.
export function toggleFloats(layout: Layout): Layout {
  const active = activeFloat(layout), floats = layout.floats?.filter(p => !p.desk)
  if (active?.desk) return fold(layout, active)
  if (!floats?.length) return layout
  const each = (change: (p: Float) => Float) => layout.floats!.map(p => p.desk ? p : change(p))
  if (floats.some(p => !p.folded)) return { ...grounded(layout), floats: each(p => p.folded ? p : { ...p, folded: 'all' }) }
  const together = floats.some(p => p.folded === 'all')
  return { ...layout, floats: each(p => together && p.folded !== 'all' ? p : { ...p, folded: undefined }) }
}

// From wherever it is onto the desktop. With a tag, it is folded there.
export function toDesk(layout: Layout, address: Address, { desk, box, tag }: Required<Pick<Float, 'desk' | 'box'>> & Pick<Float, 'tag'>): Layout {
  const next = float(layout, address), item = findFloat(next, address)
  return item ? update(next, item, { desk, box, tag, folded: tag && true }) : layout
}

// Moved on the desktop, maybe to another screen.
export function setDesk(layout: Layout, address: Address, place: Pick<Float, 'desk' | 'box' | 'tag'>): Layout {
  const item = findFloat(layout, address)
  return item?.desk ? update(layout, item, place) : layout
}

// Back over the columns, where there is room.
export function toApp(layout: Layout, address: Address): Layout {
  const item = findFloat(layout, address)
  return item?.desk ? raise(update(layout, item, { desk: undefined, box: undefined, tag: undefined, folded: undefined }), item) : layout
}

// The last pane leaves a new-thread landing page, which makes way for the
// next conversation.
const landing = ({ panes }: Layout) => panes.length === 1 && !panes[0].thread && tabs(panes[0]).length === 1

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
  return layout.panes.findIndex(p => holds(p, address))
}

// By the route it already has here, which may not be the one in the request.
const known = (layout: Layout, address: Address) => bare(everything(layout).find(p => same(p, address)) ?? address)

// Wherever it is now, it leaves there.
function take(layout: Layout, address: Address) {
  return findFloat(layout, address) ? dismissFloat(layout, address) : dismiss(layout, address)
}

// A column of its own.
export function insert(layout: Layout, to: number, address: Address, width: number | null = null): Layout {
  const from = find(layout, address)
  if (from >= 0 && tabs(layout.panes[from]).length === 1) return move(layout, from, to)
  const item = findFloat(layout, address)
  // Back between the same columns, it also keeps its place among the
  // others that left from there.
  const gap = item?.gap !== undefined && Math.ceil(item.gap) === to ? item.gap : to
  const rest = take(layout, address)
  const panes = rest.panes.toSpliced(to, 0, item ? pane(item, item.width) : pane(address, width))
  return { ...rehome(grounded(rest), arriving(gap)), panes, focused: to }
}

export function replace(layout: Layout, i: number, address: Address): Layout {
  const target = layout.panes[i]
  if (same(target, address)) return focus(layout, i)
  const rest = take(layout, address), at = find(rest, target)
  return { ...grounded(rest), panes: rest.panes.with(at, { ...rest.panes[at], ...known(layout, address) }), focused: at }
}

// Put a conversation in a column with others, by default next to the one in
// view. at is numbered before removal.
export function tab(layout: Layout, i: number, address: Address, at?: number): Layout {
  const target = layout.panes[i], list = tabs(target), from = list.findIndex(t => same(t, address))
  at ??= (target.before?.length ?? 0) + 1
  if (from >= 0) {
    if (at > from) at--
    return { ...grounded(layout), panes: layout.panes.with(i, column(list.toSpliced(from, 1).toSpliced(at, 0, list[from]), at, target.width)), focused: i }
  }
  const rest = take(layout, address), focused = find(rest, target)
  return { ...grounded(rest), panes: rest.panes.with(focused, column(list.toSpliced(at, 0, known(layout, address)), at, target.width)), focused }
}

// The neighbour of the tab in view, around the ends.
export function turn(layout: Layout, direction: 1 | -1): Layout {
  const shown = layout.panes[layout.focused], list = tabs(shown)
  const at = ((shown.before?.length ?? 0) + direction + list.length) % list.length
  return layout.active || list.length === 1 ? layout : open(layout, list[at])
}

// The sides insert or move, and the title bar adds a tab. Centre drops never
// discard another open conversation when the dragged one already has a place
// on the strip.
export type Side = 'before' | 'after' | 'center' | 'tab'
export function place(layout: Layout, index: number, side: Side, address: Address, at?: number): Layout {
  if (side === 'tab') return tab(layout, index, address, at)
  if (side !== 'center') return insert(layout, side === 'after' ? index + 1 : index, address)
  const from = find(layout, address), target = layout.panes[index]
  if (from < 0) return replace(layout, index, address)
  if (from === index) return open(layout, address)
  const swap = (t: Address) => same(t, address) ? bare(target) : same(t, target) ? known(layout, address) : t
  return { ...grounded(layout), focused: index,
    panes: layout.panes.map(p => column(tabs(p).map(swap), p.before?.length ?? 0, p.width)) }
}

export function open(layout: Layout, address: Address, newPane = false): Layout {
  const i = find(layout, address)
  if (i >= 0) {
    const pane = layout.panes[i], list = tabs(pane)
    // One that is out of sight behind another tab can also come beside it.
    if (newPane && !same(pane, address)) return insert(layout, layout.focused + 1, address)
    return focus(same(pane, address) ? layout
      : { ...layout, panes: layout.panes.with(i, column(list, list.findIndex(t => same(t, address)), pane.width)) }, i)
  }
  // A window returns to where it came from.
  const { gap, mates } = findFloat(layout, address) ?? {}
  const old = mates?.map(id => layout.panes.findIndex(p => tabs(p).some(t => anchorKey(t) === id))).find(at => at >= 0)
  if (old !== undefined) return tab(layout, old, address)
  if (gap !== undefined) {
    const next = insert(layout, Math.ceil(gap) + 0, address)
    return !newPane && landing(layout) ? remove(next, 1 - next.focused) : next
  }
  return newPane || address.thread === null
    ? insert(layout, layout.focused + 1, address)
    : replace(layout, layout.focused, address)
}

// For those who would rather have a new tab than lose the conversation in
// view. A blank tab has nothing to lose, unless a message has been started.
export function openTab(layout: Layout, address: Address, started = false): Layout {
  const back = findFloat(layout, address)?.gap !== undefined && !landing(layout)
  return back || find(layout, address) >= 0 || !layout.panes[layout.focused].thread && !started
    ? open(layout, address) : tab(layout, layout.focused, address)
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
  function keep(p: Address) {
    const machine = p.thread ? p.machine ?? online?.get(p.host) : undefined
    // Only a welcome carrying the original ID can vouch for a renamed
    // alias. Never infer a new route from the thread ID or display name.
    const host = machine && online && online.get(p.host) !== machine
      ? [...online].find(([, id]) => id === machine)?.[0] ?? p.host : p.host
    if (!hosts.includes(host) || machine && online?.has(host) && online.get(host) !== machine) return
    const item = { host, thread: p.thread, machine }
    if (seen.has(anchorKey(item))) return
    seen.add(anchorKey(item))
    return item
  }
  let focused = 0
  saved.panes.forEach((p, i) => {
    const all = tabs(p).map(keep), left = all.filter(t => t !== undefined)
    if (left.length) {
      if (i <= saved.focused) focused = panes.length
      const before = all.slice(0, p.before?.length ?? 0).filter(t => t).length
      panes.push(column(left, Math.min(before, left.length - 1), p.width))
    }
    kept.push(panes.length)
  })
  // Two aliases can resolve to one thread after both handshakes. The one in
  // use stays in view wherever its only place is now.
  const shown = saved.panes[saved.focused], item = { ...shown, machine: shown?.machine ?? online?.get(shown?.host) }
  const survivor = shown?.thread ? panes.findIndex(p => holds(p, item)) : -1
  if (survivor >= 0) {
    focused = survivor
    const list = tabs(panes[survivor])
    panes[survivor] = column(list, list.findIndex(t => same(t, item)), panes[survivor].width)
  }
  const next: Layout = panes.length ? { panes, focused } : initial()
  const floats = list(saved.floats).flatMap(p => {
    const item = p?.thread && keep(p)
    if (item && saved.active === anchorKey(p)) next.active = anchorKey(item)
    return item ? [{ ...p, ...item, thread: p.thread }] : []
  })
  if (floats.length) next.floats = floats
  return rehome(next, gap => kept[Math.ceil(gap)] ?? panes.length)
}

export interface Routes { hosts: string[], identities: Map<string, string>, connecting: boolean }

// An SSH rename may be confirmed after the local preferences arrive. Keep
// the desired layout (and its reading anchors) while any such route is still
// unknown. The UI only sees panes whose hosts actually exist.
export function bindLayout(saved: Layout, { hosts, identities, connecting }: Routes) {
  const known = new Set(identities.values())
  const changed = (p: Address) => !hosts.includes(p.host) || !!p.thread && (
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
// late arrivals back as folded windows instead of displacing the new work.
export function editLayout(saved: Layout, routes: Routes, change: Layout | ((layout: Layout) => Layout)) {
  const { visible, retained, missing } = bindLayout(saved, routes)
  const next = typeof change === 'function' ? change(visible) : change
  if (next === visible) return retained
  if (!missing.length) return next
  const floats = [...next.floats ?? []]
  const open = everything(next)
  for (const p of missing) {
    const { thread } = p
    if (!thread || open.some(t => same(t, p))) continue
    const column = saved.panes.find(t => holds(t, p))
    floats.push(findFloat(saved, p) ?? { ...bare(p), thread, width: null, z: 0, folded: true, gap: next.panes.length,
      mates: column && tabs(column).filter(t => t.thread && !same(t, p)).map(anchorKey) })
  }
  // Their gaps are from before the columns were rearranged.
  return rehome({ ...next, floats }, gap => Math.min(Math.ceil(gap), next.panes.length))
}
