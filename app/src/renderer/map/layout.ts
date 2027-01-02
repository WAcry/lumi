import type { Summary } from '../../shared/messages'
import type { MachineIndex, related } from '../../shared/sidebar'

export type Link = 'spawn' | 'fork' | 'side'

export interface MapNode {
  id: string
  thread: Summary
  parent?: MapNode
  // Further sources, such as the owner of a revised side chat.
  others: MapNode[]
  // The children on show. The rest are counted in folded.
  children: MapNode[]
  shown: boolean
  folded?: { count: number, waiting: boolean, running: boolean }
  // Some of its children are not done yet.
  active: boolean
  // Has rows to itself, for its children or for the ones just folded.
  branch: boolean
  link: Link
  depth: number
  // The rows this family takes up, and the columns its leaves share.
  rows: number
  columns: number
  x: number
  y: number
  // Set when the card hangs from a rail above its row.
  rail?: boolean
}

// How many cards the window shows at full size.
export interface Fit { columns: number, rows: number }

// Which children a card hides. By default those that are done, as in the
// sidebar. Folding hides all of them, unfolding none.
export type Folds = ReadonlyMap<string, 'all' | 'none'>

// The least space around a map that just fits, and around one that doesn't.
export const width = 272, height = 148, margin = 6, edge = 24
const gap = { depth: 56, column: 22, row: 26 }
const across = width + gap.column, down = height + gap.row

export function fit(area: { width: number, height: number }): Fit {
  const room = area.width - 2 * margin - width - gap.depth
  return {
    columns: room < width ? 1 : 2 + Math.floor((room - width) / across),
    rows: Math.max(1, Math.floor((area.height - 2 * margin + gap.row) / down)),
  }
}

export function role(t: Summary) {
  return t.nativeAgent ? '原生子代理' : t.forkMode === 'edit' ? '修订版本'
    : t.parent ? '子会话' : t.sideOf ? '侧聊' : t.forkedFrom ? '分支' : '主会话'
}

// A revision belongs to the same parent or main chat as the old version.
// Follow its history across columns and keep the owner as a second source.
function sources(t: Summary) {
  const ids = t.forkMode === 'edit' ? [t.forkedFrom, t.parent, t.sideOf] : [t.parent, t.sideOf, t.forkedFrom]
  return [...new Set(ids.filter((id): id is string => !!id && id !== t.id))]
}

function relation(t: Summary, parent: string): Link {
  return t.forkMode === 'edit' && parent === t.forkedFrom ? 'fork'
    : parent === t.parent ? 'spawn' : parent === t.sideOf ? 'side' : 'fork'
}

export function ancestors(node: MapNode) {
  const path = new Set<MapNode>()
  for (let n: MapNode | undefined = node; n; n = n.parent) path.add(n)
  return path
}

// Conversations with children on show get rows to themselves. The rest
// share a grid below them, as wide as the map has columns left.
function measure(nodes: MapNode[], columns: number) {
  let total = 0
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]
    let leaves = 0
    n.rows = 0
    for (const c of n.children) {
      if (c.branch) n.rows += c.rows
      else leaves++
    }
    n.columns = Math.max(1, Math.min(leaves, columns - n.depth - 1))
    n.rows = Math.max(1, n.rows + Math.ceil(leaves / n.columns))
    if (!n.parent) total += n.rows
  }
  return total
}

export function layout(index: MachineIndex, current: string, linked: typeof related, area: Fit, folds: Folds = new Map()) {
  const byId = new Map<string, MapNode>()
  const pending = new Set([current])
  // Walk both ways, using the same reverse index as the relationship menu.
  // A shared ancestor, a cycle or an archived source never duplicates a node.
  for (const id of pending) {
    const thread = index.threads.get(id)
    if (!thread) continue
    byId.set(id, { id, thread, children: [], shown: false, active: false, branch: false, others: [], link: 'spawn', depth: 0, rows: 1, columns: 1, x: 0, y: 0 })
    for (const from of sources(thread)) pending.add(from)
    for (const child of linked(index, id)) pending.add(child.id)
  }
  const origin = byId.get(current)
  if (!origin) return
  for (const node of byId.values()) {
    const parents = sources(node.thread).map(id => byId.get(id)).filter((n): n is MapNode => !!n)
    node.parent = parents.shift()
    node.others = parents
  }

  // Break only the layout cycle and keep the closing edge as a second link.
  // Use an iterative walk so a deep chain can't exhaust the JS stack.
  const visited = new Set<MapNode>()
  for (const node of byId.values()) {
    if (visited.has(node)) continue
    const chain = new Set<MapNode>()
    for (let n: MapNode | undefined = node; n && !visited.has(n); n = n.parent) {
      if (chain.has(n)) {
        n.others.push(n.parent!)
        n.parent = undefined
        break
      }
      chain.add(n)
    }
    for (const n of chain) visited.add(n)
  }

  const roots: MapNode[] = []
  for (const n of byId.values()) {
    if (n.parent) n.link = relation(n.thread, n.parent.id)
    ;(n.parent?.children ?? roots).push(n)
  }
  const path = ancestors(origin)
  // Keep siblings in a stable order while work moves between running and
  // idle. Cards of one kind stay together, so their lines do too.
  const rank = ({ branch, thread: t, link }: MapNode) => branch ? 0
    : t.archived ? 5 : t.nativeAgent ? 2 : link === 'spawn' ? 1 : link === 'fork' ? 3 : 4
  const first = (n: MapNode) => n.branch && path.has(n) ? -1 : rank(n)
  const compare = (a: MapNode, b: MapNode) => first(a) - first(b)
  const all = [...roots]
  for (const n of all) all.push(...n.children)
  const sums = new Map<MapNode, { count: number, waiting: boolean, running: boolean, done: boolean }>()
  for (const n of all.reverse()) {
    const { inbox, state, archived } = n.thread
    const sum = { count: 1, waiting: !!inbox?.some(item => item.request), running: state === 'running', done: archived && !path.has(n) }
    const hidden = { count: 0, waiting: false, running: false }
    const fold = folds.get(n.id)
    n.active = n.children.some(c => !sums.get(c)!.done)
    n.branch = !!n.children.length && fold === 'all'
    n.children = n.children.filter(c => {
      const part = sums.get(c)!
      const fits = fold === 'none' || fold !== 'all' && !part.done
      for (const into of fits ? [sum] : [sum, hidden]) {
        into.count += part.count
        into.waiting ||= part.waiting
        into.running ||= part.running
      }
      // An old version stays while the one that replaced it is in use.
      sum.done &&= part.done
      return fits
    })
    if (hidden.count) n.folded = hidden
    if (n.children.length) n.branch = true
    sums.set(n, sum)
  }
  const stack = roots.sort(compare).toReversed()
  const nodes: MapNode[] = []
  while (stack.length) {
    const node = stack.pop()!
    nodes.push(node)
    node.shown = true
    node.depth = node.parent ? node.parent.depth + 1 : 0
    node.children.sort(compare)
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i])
  }

  // Add columns only until the family fits the height. One that can't fit
  // grows both ways, so an overview has the shape of the window.
  let low = 1, high = nodes.length
  while (low < high) {
    const columns = low + high >> 1, rows = measure(nodes, columns)
    if (rows <= area.rows || columns / area.columns >= rows / area.rows) high = columns
    else low = columns + 1
  }
  const rows = measure(nodes, low)
  const tops = new Map<MapNode, number>()
  let next = 0, right = 0
  for (const root of roots) {
    tops.set(root, next)
    next += root.rows
  }
  for (const n of nodes) {
    const top = tops.get(n)!
    // Center on a small family. A large one starts beside its first rows.
    n.y = (top + Math.min(2, (n.rows - 1) / 2)) * down
    right = Math.max(right, n.x + width)
    const { columns } = n
    const left = n.x + width + gap.depth
    let row = top, leaf = 0
    for (const c of n.children) {
      if (c.branch) {
        c.x = left
        tops.set(c, row)
        row += c.rows
        continue
      }
      c.x = left + leaf % columns * across
      c.rail = columns > 1
      tops.set(c, row + Math.floor(leaf / columns))
      leaf++
    }
  }
  return { origin, nodes, byId, width: right, height: rows * down - gap.row }
}

export type Graph = NonNullable<ReturnType<typeof layout>>

// Rounded corners at each turn. Points alternate between moving across and
// moving down.
function bend(points: [number, number][]) {
  let d = 'M' + points[0].join(' ')
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i], [px, py] = points[i - 1], next = points[i + 1]
    if (!next) return d + 'L' + x + ' ' + y
    const r = Math.min(8, (Math.abs(x - px) + Math.abs(y - py)) / 2, (Math.abs(next[0] - x) + Math.abs(next[1] - y)) / 2)
    d += 'L' + (x - Math.sign(x - px) * r) + ' ' + (y - Math.sign(y - py) * r) +
      'Q' + x + ' ' + y + ' ' + (x + Math.sign(next[0] - x) * r) + ' ' + (y + Math.sign(next[1] - y) * r)
  }
  return d
}

export function connector({ parent, x, y, rail }: MapNode) {
  if (!parent) return ''
  const from = parent.x + width, trunk = from + gap.depth - 16, start = parent.y + height / 2
  const end = rail ? y - gap.row / 2 : y + height / 2
  return bend(rail ? [[from, start], [trunk, start], [trunk, end], [x + 22, end], [x + 22, y]]
    : [[from, start], [trunk, start], [trunk, end], [x, end]])
}

// One line per row and relation, with a short drop to each card on the way.
// Repeating the shared part for every card is slow to paint.
export function connectors(nodes: MapNode[]) {
  const lines: { link: Link, d: string }[] = []
  for (const { children } of nodes) {
    for (let i = 0; i < children.length; i++) {
      const n = children[i], next = children[i + 1]
      const last = !n.rail || next?.y !== n.y || next.link !== n.link
      if (last) lines.push({ link: n.link, d: connector(n) })
      else lines.push({ link: n.link, d: bend([[n.x, n.y - gap.row / 2], [n.x + 22, n.y - gap.row / 2], [n.x + 22, n.y]]) })
    }
  }
  return lines
}

export function alternate({ x, y }: MapNode, from: MapNode) {
  const left = from.x + width, top = from.y + height / 2, end = y + height / 2
  const pull = Math.max(60, Math.abs(x - left) / 2)
  return 'M' + left + ' ' + top + 'C' + [left + pull, top, x - pull, end, x, end].join(' ')
}

// The closest card in a direction. Drifting sideways costs more than going
// further, so a row or a column is followed to its end first.
export function toward(nodes: MapNode[], from: MapNode, dx: number, dy: number) {
  let best: MapNode | undefined, least = Infinity
  for (const n of nodes) {
    const ahead = (n.x - from.x) * dx + (n.y - from.y) * dy
    const aside = Math.abs((n.x - from.x) * dy) + Math.abs((n.y - from.y) * dx)
    // Half a card counts. A parent sits between two rows of its children.
    if (ahead < (dx ? width : height) / 2) continue
    const cost = ahead + 2.5 * aside
    if (cost < least) { best = n; least = cost }
  }
  return best
}
