const assert = require('node:assert/strict')
const { test } = require('node:test')
const { related } = require('../dist/shared/sidebar')
const { ancestors, connectors, fit, height, layout, role, toward, width } = require('../src/renderer/map/layout.ts')

const laptop = { columns: 4, rows: 5 }
function graph(threads, current, folds, area = laptop) {
  return layout({ threads: new Map(threads.map(t => [t.id, t])) }, current, related, area, folds)
}
const ids = nodes => nodes.map(n => n.id)
const agents = (count, parent = 'root', more = {}) => Array.from({ length: count }, (_, i) => ({ id: parent + '/' + i, parent, ...more }))

// Every card has room of its own inside the map.
function checkPlaces({ nodes, width: right, height: bottom }) {
  const cells = new Map()
  for (const n of nodes) {
    assert.ok(n.x >= 0 && n.y >= 0 && n.x + width <= right && n.y + height <= bottom, n.id)
    const column = Math.floor(n.x / width), row = Math.floor(n.y / height)
    for (let c = column - 1; c <= column + 1; c++) for (let r = row - 1; r <= row + 1; r++) {
      const other = cells.get(c + ',' + r)
      assert.ok(!other || Math.abs(other.x - n.x) >= width || Math.abs(other.y - n.y) >= height, n.id + ' covers ' + other?.id)
    }
    cells.set(column + ',' + row, n)
  }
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
    assert.equal(origin.id, id)
    assert.deepEqual(new Set(ids(nodes)), new Set(family.map(t => t.id)))
    assert.deepEqual(byId.get('old').others, [])
    assert.equal(byId.get('new').parent.id, 'old')
    assert.deepEqual(ids(byId.get('new').others), ['main'])
    assert.deepEqual(ids([...ancestors(byId.get('promoted'))]), ['promoted', 'new', 'old', 'main'])
    assert.deepEqual(['branch', 'child', 'native', 'old', 'new', 'promoted'].map(id => byId.get(id).link),
      ['fork', 'spawn', 'spawn', 'side', 'fork', 'fork'])
  }
  assert.deepEqual(family.map(role), ['主会话', '分支', '子会话', '原生子代理', '侧聊', '修订版本', '分支'])
  assert.equal(graph(threads, 'missing'), undefined)
})

test('cycles, self references, missing parents and two roots do not hide reachable threads', () => {
  const g = graph([
    { id: 'a', parent: 'b' }, { id: 'b', parent: 'a' },
    { id: 'c', parent: 'a', forkedFrom: 'd' }, { id: 'd', parent: 'absent' },
    { id: 'e', sideOf: 'e', forkedFrom: 'd' },
  ], 'b')
  assert.equal(g.nodes.length, 5)
  assert.equal(g.nodes.filter(n => !n.parent).length, 2)
  assert.equal(g.nodes.reduce((total, n) => total + n.others.length, 0), 2)
  assert.equal(g.byId.get('e').parent.id, 'd')
  checkPlaces(g)
})

test('a family that fits the window stays in it, and a larger one takes the shape of the window', () => {
  assert.deepEqual(fit({ width: 1202, height: 862 }), laptop)
  assert.deepEqual(fit({ width: 622, height: 602 }), { columns: 2, rows: 3 })
  assert.deepEqual(fit({ width: 200, height: 90 }), { columns: 1, rows: 1 })
  const columns = g => new Set(g.nodes.map(n => n.x)).size
  for (const [count, expected] of [[1, 2], [5, 2], [6, 3], [12, 4], [15, 4]]) {
    const g = graph([{ id: 'root' }, ...agents(count)], 'root')
    assert.equal(columns(g), expected, count + ' agents')
    assert.ok(g.width <= 1202 && g.height <= 862, count + ' agents')
    checkPlaces(g)
  }
  for (const count of [40, 150]) {
    const g = graph([{ id: 'root' }, ...agents(count), ...agents(9, 'root/1')], 'root')
    const shape = g.width / g.height
    assert.ok(shape > .9 && shape < 2.2, count + ' agents: ' + shape)
    checkPlaces(g)
  }
})

test('wide and deep families use bounded traversal without overlaps', () => {
  const threads = [{ id: 'root' }]
  for (let i = 0; i < 12000; i++) threads.push({ id: 'edit' + i, forkMode: 'edit', forkedFrom: i ? 'edit' + (i - 1) : 'root' })
  threads.push(...agents(1200, 'root', { nativeAgent: true }))
  const g = graph(threads, 'edit11999')
  assert.equal(g.nodes.length, threads.length)
  assert.equal(ancestors(g.origin).size, 12001)
  assert.equal(g.origin.depth, 12000)
  assert.ok(g.byId.get('root').y < 3 * (height + 30))
  checkPlaces(g)
  const lines = connectors(g.nodes)
  assert.equal(lines.length, threads.length - 1)
  assert.ok(lines.every(({ d }) => !/NaN|Infinity/.test(d)))
})

test('what is done starts out folded, unless something in use came from it', () => {
  const threads = [
    { id: 'root' }, ...agents(3),
    { id: 'done', parent: 'root', archived: true }, { id: 'done/child', parent: 'done', archived: true },
    { id: 'old', forkedFrom: 'root', archived: true }, { id: 'new', forkedFrom: 'old', forkMode: 'edit' },
  ]
  const g = graph(threads, 'root')
  assert.deepEqual(new Set(ids(g.nodes)), new Set(['root', 'root/0', 'root/1', 'root/2', 'old', 'new']))
  assert.deepEqual(g.byId.get('root').folded, { count: 2, waiting: false, running: false })
  assert.equal(g.byId.get('done/child').shown, false)
  // Opening the map on one that is done shows the way to it.
  assert.ok(graph(threads, 'done/child').byId.get('done/child').shown)
  const all = graph(threads, 'root', new Map([['root', 'none'], ['done', 'none']]))
  assert.equal(all.nodes.length, threads.length)
  assert.equal(all.byId.get('root').folded, undefined)
  checkPlaces(all)
})

test('folding keeps a card among its siblings and reports what is going on inside', () => {
  const threads = [{ id: 'root' }, ...agents(4), ...agents(3, 'root/1'), ...agents(2, 'root/2')]
  threads.find(t => t.id === 'root/1/0').state = 'running'
  threads.find(t => t.id === 'root/1/2').inbox = [{ request: { id: 'q' } }]
  const before = graph(threads, 'root'), after = graph(threads, 'root', new Map([['root/1', 'all']]))
  const order = g => ids(g.nodes.filter(n => n.parent === g.origin))
  assert.deepEqual(order(before), order(after))
  assert.equal(after.nodes.length, before.nodes.length - 3)
  assert.deepEqual(after.byId.get('root/1').folded, { count: 3, waiting: true, running: true })
  assert.equal(after.byId.get('root/1').x, before.byId.get('root/1').x)
  const closed = graph(threads, 'root', new Map([['root', 'all'], ['root/2', 'all']]))
  assert.deepEqual(ids(closed.nodes), ['root'])
  assert.deepEqual(closed.origin.folded, { count: 9, waiting: true, running: true })
})

test('arrow keys follow rows and columns, and stop at the edge', () => {
  const g = graph([{ id: 'root' }, ...agents(12)], 'root')
  const at = (n, dx, dy) => toward(g.nodes, n, dx, dy)
  const first = at(g.origin, 1, 0)
  assert.equal(first.x, Math.min(...g.nodes.filter(n => n.parent).map(n => n.x)))
  const second = at(first, 1, 0), third = at(second, 1, 0)
  assert.ok(second.y === first.y && third.y === first.y && second.x < third.x)
  assert.equal(at(third, 1, 0), undefined)
  assert.equal(at(at(third, 0, 1), 0, -1), third)
  assert.equal(at(at(third, -1, 0), -1, 0), first)
  assert.equal(at(first, -1, 0), g.origin)
})
