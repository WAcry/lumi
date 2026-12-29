export interface Address { host: string, thread: string | null }
export interface Pane extends Address { width: number | null, view: 'chat' | 'terminal' }
export interface Layout { panes: Pane[], focused: number }

export const minWidth = 360
export const blank: Address = { host: '', thread: null }
export const key = ({ host, thread }: Address) => thread === null ? 'new' : host + '/' + thread
const pane = (address: Address, width: number | null = null): Pane =>
  ({ host: address.host, thread: address.thread, width, view: 'chat' })
export const initial = (): Layout => ({ panes: [pane(blank)], focused: 0 })

export function focus({ panes }: Layout, index: number): Layout {
  return { panes, focused: Math.max(0, Math.min(index, panes.length - 1)) }
}

export function close(layout: Layout, i: number): Layout {
  const panes = layout.panes.filter((_, j) => i !== j)
  return panes.length ? { panes, focused: Math.max(0, i - 1) } : initial()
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

export function open(layout: Layout, address: Address, newPane = false): Layout {
  const i = find(layout, address)
  if (i >= 0) return focus(layout, i)
  return newPane || address.thread === null
    ? insert(layout, layout.focused + 1, address)
    : replace(layout, layout.focused, address)
}

export function view(layout: Layout, value: Pane['view']): Layout {
  const panes = layout.panes.slice()
  panes[layout.focused] = { ...panes[layout.focused], view: value }
  return { ...layout, panes }
}

export function resize(layout: Layout, i: number, width: number): Layout {
  const panes = layout.panes.slice()
  panes[i] = { ...panes[i], width: Math.max(minWidth, width) }
  return { ...layout, panes }
}

export function equalize(layout: Layout, i: number, combined: number): Layout {
  return resize(resize(layout, i, combined / 2), i + 1, combined / 2)
}

export function restore(saved: Layout, hosts: string[]): Layout {
  const panes: Pane[] = []
  let focused = 0
  saved.panes.forEach((p, i) => {
    if (!hosts.includes(p.host)) return
    if (i <= saved.focused) focused = panes.length
    panes.push({ ...pane(p, p.width), view: p.thread && p.view === 'terminal' ? 'terminal' : 'chat' })
  })
  return panes.length ? { panes, focused } : initial()
}
