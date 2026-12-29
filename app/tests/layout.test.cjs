const assert = require('node:assert/strict')
const { test } = require('node:test')
const { initial, blank, open, insert, close, move, focus, resize, equalize, replace, restore } =
  require('../src/renderer/strip/layout.ts')

const a = { host: '', thread: 'a' }, b = { host: '', thread: 'b' }, c = { host: 'remote', thread: 'a' }
const three = () => open(open(open(initial(), a), b, true), c, true)
const check = ({ panes, focused }, order, index) => {
  assert.deepEqual(panes.map(({ host, thread }) => ({ host, thread })), order)
  assert.equal(focused, index)
}

test('sidebar opens, duplicate focus, singleton new pane and creation in place', () => {
  const layout = three()
  check(open(layout, a, true), [a, b, c], 0)
  check(open(layout, a), [a, b, c], 0)
  const fresh = open(focus(layout, 0), blank)
  check(fresh, [a, blank, b, c], 1)
  check(open(focus(fresh, 3), blank), [a, blank, b, c], 1)
  check(replace(fresh, 1, { host: '', thread: 'x' }), [a, { host: '', thread: 'x' }, b, c], 1)
  check(layout, [a, b, c], 2)
})

test('gaps move existing panes, centre replaces at the target width without duplicates', () => {
  const layout = resize(three(), 0, 501)
  const moved = insert(layout, 3, a)
  check(moved, [b, c, a], 2)
  assert.equal(moved.panes[2].width, 501)
  check(move(moved, 2, 0), [a, b, c], 0)
  check(move(layout, 1, 2), [a, b, c], 1)
  check(insert(layout, 0, blank), [blank, a, b, c], 0)
  check(replace(layout, 2, a), [b, a], 1)
  const replaced = replace(layout, 0, c)
  check(replaced, [c, b], 0)
  assert.equal(replaced.panes[0].width, 501)
})

test('closing and focus stop at the edges, last close resets to a new pane', () => {
  const layout = three()
  check(focus(layout, -1), [a, b, c], 0)
  check(focus(layout, 3), [a, b, c], 2)
  check(close(layout, 0), [b, c], 0)
  check(close(layout, 1), [a, c], 0)
  check(close(layout, 2), [a, b], 1)
  assert.deepEqual(close(open(initial(), a), 0), initial())
})

test('resize only the left pane, clamp, and equalize actual measured widths', () => {
  const layout = resize(three(), 0, 240)
  assert.deepEqual(layout.panes.map(p => p.width), [360, null, null])
  const half = equalize(layout, 0, 931)
  assert.deepEqual(half.panes.map(p => p.width), [465.5, 465.5, null])
  assert.deepEqual(resize(half, 0, 700).panes.map(p => p.width), [700, 465.5, null])
})

test('restore keeps configured offline hosts, tracks focus and discards removed hosts', () => {
  check(restore(three(), ['remote']), [c], 0)
  check(restore(three(), ['']), [a, b], 1)
  check(restore(three(), []), [blank], 0)
})
