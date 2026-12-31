import type { Summary } from '../../shared/messages'
import type { MachineIndex, related } from '../../shared/sidebar'

export interface MapNode {
  thread: Summary
  parent?: MapNode
  others: MapNode[]
  children: MapNode[]
  depth: number
  row: number
  order: number
}

export function role(t: Summary) {
  return t.nativeAgent ? '原生子代理' : t.forkMode === 'edit' ? '修订版本'
    : t.parent ? '子线程' : t.sideOf ? '侧聊' : t.forkedFrom ? '分支' : '主会话'
}

// A revision belongs to the same parent or main chat as the old version.
// Follow its history across columns and draw the extra ownership link once.
function sources(t: Summary) {
  const ids = t.forkMode === 'edit' ? [t.forkedFrom, t.parent, t.sideOf] : [t.parent, t.sideOf, t.forkedFrom]
  return [...new Set(ids.filter((id): id is string => !!id && id !== t.id))]
}

export function ancestors(node: MapNode) {
  const path = new Set<MapNode>()
  for (let n: MapNode | undefined = node; n; n = n.parent) path.add(n)
  return path
}

export function layout(index: MachineIndex, current: string, linked: typeof related) {
  const byId = new Map<string, MapNode>()
  const pending = new Set([current])
  // Walk both ways, using the same reverse index as the relationship menu.
  // A shared ancestor, a cycle or an archived source never duplicates a node.
  for (const id of pending) {
    const thread = index.threads.get(id)
    if (!thread) continue
    byId.set(id, { thread, children: [], others: [], row: 0, depth: 0, order: 0 })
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

  // Break only the layout cycle. Keep the closing edge visible as a second
  // link. Use an iterative walk so a deep chain can't exhaust the JS stack.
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
  for (const n of byId.values()) (n.parent?.children ?? roots).push(n)
  const path = ancestors(origin)
  // Prioritize the open conversation and branching points. Keep siblings in
  // a stable order while work moves between running and idle.
  const rank = (n: MapNode) => path.has(n) ? 0 : n.children.length ? 1
    : n.thread.archived ? 5 : n.thread.nativeAgent ? 2 : n.thread.parent ? 4 : 3
  const compare = (a: MapNode, b: MapNode) => rank(a) - rank(b)
  const stack = roots.sort(compare).reverse()
  const nodes: MapNode[] = []
  let depth = 0, rows = 0
  while (stack.length) {
    const node = stack.pop()!
    node.order = nodes.length
    nodes.push(node)
    node.depth = node.parent ? node.parent.depth + 1 : 0
    depth = Math.max(depth, node.depth)
    node.row = rows
    if (!node.children.length) rows++
    else {
      node.children.sort(compare)
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i])
    }
  }
  // Center small families. A parent with hundreds of agents stays alongside
  // the first few, with the rest accessible by scrolling or search.
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i], c = n.children
    if (c.length) n.row = Math.min(n.row + 3, (c[0].row + c[c.length - 1].row) / 2)
  }
  return { origin, nodes, byId, depth, rows }
}

export type Graph = NonNullable<ReturnType<typeof layout>>

export const nodeWidth = 188, nodeHeight = 50
const column = nodeWidth + 60, step = nodeHeight + 16, pad = 26
export const x = (n: MapNode) => pad + n.depth * column
export const y = (n: MapNode) => pad + n.row * step
export const extent = (g: Graph) => ({
  width: 2 * pad + g.depth * column + nodeWidth,
  height: 2 * pad + (g.rows - 1) * step + nodeHeight,
})

export function connector(n: MapNode) {
  const parent = n.parent
  if (!parent) return ''
  const left = x(parent) + nodeWidth, top = y(parent) + nodeHeight / 2
  const right = x(n), end = y(n) + nodeHeight / 2
  const bend = (left + right) / 2, r = Math.min(12, Math.abs(end - top) / 2)
  const dy = Math.sign(end - top) * r
  return 'M' + left + ' ' + top + 'H' + (bend - r) +
    'q' + r + ' 0 ' + r + ' ' + dy + 'V' + (end - dy) + 'q0 ' + dy + ' ' + r + ' ' + dy + 'H' + right
}

export function alternate(n: MapNode, parent: MapNode) {
  const right = x(n) + nodeWidth / 2, top = y(n)
  const start = x(parent) + nodeWidth / 2
  return 'M' + start + ' ' + y(parent) + 'v-8H' + (start + nodeWidth / 2 + 16) +
    'V' + (top - 8) + 'H' + right + 'V' + top
}
