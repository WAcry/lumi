const assert = require('node:assert/strict')
const { test } = require('node:test')
const { related } = require('../dist/shared/sidebar')
const { ancestors, connector, extent, layout, nodeHeight, nodeWidth, role, x, y } = require('../src/renderer/map/layout.ts')

function graph(threads, current) {
  return layout({ threads: new Map(threads.map(t => [t.id, t])) }, current, related)
}

test('revisions keep their source and ownership without duplicating the side chat or its relatives', () => {
  const family = [
    { id: 'main' },
    { id: 'branch', forkedFrom: 'main' },
    { id: 'child', parent: 'main' },
    { id: 'native', parent: 'child', nativeAgent: true },
    { id: 'old', sideOf: 'main', forkedFrom: 'main', forkMode: 'side', archived: true },
    { id: 'new', sideOf: 'main', forkedFrom: 'old', forkMode: 'edit' },
    { id: 'promoted', forkMode: 'side', forkedFrom: 'new' },
  ]
  const threads = [...family, { id: 'unrelated' }, { id: 'other', parent: 'unrelated' }]
  for (const { id } of family) {
    const { nodes, byId, origin } = graph(threads, id)
    assert.equal(nodes.length, family.length)
    assert.equal(origin.thread.id, id)
    assert.deepEqual(new Set(nodes.map(n => n.thread.id)), new Set(family.map(t => t.id)))
    assert.deepEqual(byId.get('old').others, [])
    assert.equal(byId.get('new').parent.thread.id, 'old')
    assert.deepEqual(byId.get('new').others.map(n => n.thread.id), ['main'])
    assert.deepEqual([...ancestors(byId.get('promoted'))].map(n => n.thread.id), ['promoted', 'new', 'old', 'main'])
  }
  assert.deepEqual(family.map(role), ['主会话', '分支', '子线程', '原生子代理', '侧聊', '修订版本', '分支'])
  assert.equal(graph(threads, 'missing'), undefined)
})

test('cycles, self references, missing parents and two roots do not hide reachable threads', () => {
  const { nodes, byId } = graph([
    { id: 'a', parent: 'b' }, { id: 'b', parent: 'a' },
    { id: 'c', parent: 'a', forkedFrom: 'd' }, { id: 'd', parent: 'absent' },
    { id: 'e', sideOf: 'e', forkedFrom: 'd' },
  ], 'b')
  assert.equal(nodes.length, 5)
  assert.equal(nodes.filter(n => !n.parent).length, 2)
  assert.equal(nodes.reduce((total, n) => total + n.others.length, 0), 2)
  assert.equal(byId.get('e').parent.thread.id, 'd')
  assert.equal(new Set(nodes.map(n => x(n) + ',' + y(n))).size, 5)
})

test('wide and deep components use bounded traversal and non-overlapping sibling rows', () => {
  const threads = [{ id: 'root' }]
  for (let i = 0; i < 12000; i++) threads.push({ id: 'edit' + i, forkMode: 'edit', forkedFrom: i ? 'edit' + (i - 1) : 'root' })
  for (let i = 0; i < 1200; i++) threads.push({ id: 'agent' + i, parent: 'root', nativeAgent: true, archived: i % 2 === 0 })
  const g = graph(threads, 'edit11999')
  assert.equal(g.nodes.length, threads.length)
  assert.equal(g.depth, 12000)
  assert.equal(g.rows, 1201)
  assert.equal(ancestors(g.origin).size, 12001)
  assert.ok(g.byId.get('root').row <= 3)
  const { width, height } = extent(g)
  const last = new Map()
  for (const node of g.nodes) {
    assert.ok(x(node) + nodeWidth <= width && y(node) + nodeHeight <= height)
    assert.ok(y(node) >= (last.get(node.depth) ?? 0))
    last.set(node.depth, y(node) + nodeHeight)
    if (node.parent) {
      assert.equal(node.depth, node.parent.depth + 1)
      assert.doesNotMatch(connector(node), /NaN|Infinity/)
    }
  }
})
