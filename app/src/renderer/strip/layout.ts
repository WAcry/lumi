export interface Address { host: string, thread: string | null }
export interface Pane extends Address { width: number | null }
export interface Layout { panes: Pane[], focused: number }

export const minWidth = 360
export const blank: Address = { host: '', thread: null }
export const key = ({ host, thread }: Address) => thread === null ? 'new' : host + '/' + thread
const pane = ({ host, thread }: Address, width: number | null = null): Pane => ({ host, thread, width })
export const initial = (): Layout => ({ panes: [pane(blank)], focused: 0 })

export function focus({ panes }: Layout, index: number): Layout {
  return { panes, focused: Math.max(0, Math.min(index, panes.length - 1)) }
}

export function close(layout: Layout, i: number): Layout {
  const panes = layout.panes.filter((_, j) => i !== j)
  if (!panes.length) return initial()
  const focused = layout.focused - (i <= layout.focused ? 1 : 0)
  return { panes, focused: Math.max(0, focused) }
}

// Gaps are numbered before removal, from 0 to panes.length.
export function move(layout: Layout, from: number, gap: number): Layout {
  const panes = layout.panes.slice()
  const focused = gap > from ? gap - 1 : gap
  const [moving] = panes.splice(from, 1)
  panes.splice(focused, 0, moving)
  return { panes, focused }
}

function find(layout: Layout, address: Address) {
  return layout.panes.findIndex(p => key(p) === key(address))
}

export function insert(layout: Layout, gap: number, address: Address): Layout {
  const from = find(layout, address)
  if (from >= 0) return move(layout, from, gap)
  const panes = layout.panes.slice()
  panes.splice(gap, 0, pane(address))
  return { panes, focused: gap }
}

export function replace(layout: Layout, i: number, address: Address): Layout {
  const from = find(layout, address)
  if (from === i) return focus(layout, i)
  const panes = layout.panes.slice()
  panes[i] = pane(address, panes[i].width)
  if (from >= 0) panes.splice(from, 1)
  return { panes, focused: from >= 0 && from < i ? i - 1 : i }
}

// The sides insert or move. Centre drops never discard another open
// pane when the dragged thread already has a place on the strip.
export type Side = 'before' | 'after' | 'center'
export function place(layout: Layout, index: number, side: Side, address: Address): Layout {
  if (side !== 'center') return insert(layout, side === 'after' ? index + 1 : index, address)
  const from = find(layout, address)
  if (from < 0) return replace(layout, index, address)
  const panes = layout.panes.slice()
  panes[from] = layout.panes[index]
  panes[index] = layout.panes[from]
  return { panes, focused: index }
}

export function open(layout: Layout, address: Address, newPane = false): Layout {
  const i = find(layout, address)
  if (i >= 0) return focus(layout, i)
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

export function restore(saved: Layout, hosts: string[]): Layout {
  const panes: Pane[] = []
  let focused = 0
  saved.panes.forEach((p, i) => {
    if (!hosts.includes(p.host)) return
    if (i <= saved.focused) focused = panes.length
    panes.push(pane(p, p.width))
  })
  return panes.length ? { panes, focused } : initial()
}
