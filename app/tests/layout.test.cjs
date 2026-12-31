const assert = require('node:assert/strict')
const { test } = require('node:test')
const { initial, blank, open, insert, close, move, focus, resize, resetWidths, replace, restore, place } =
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
  check(close(layout, 0), [b, c], 1)
  check(close(layout, 1), [a, c], 1)
  check(close(focus(layout, 0), 2), [a, b], 0)
  check(close(focus(layout, 1), 1), [a, c], 0)
  check(close(layout, 2), [a, b], 1)
  assert.deepEqual(close(open(initial(), a), 0), initial())
})

test('dragging an open title swaps centres, sides reorder and new centres replace', () => {
  const layout = three()
  check(place(layout, 2, 'center', a), [c, b, a], 2)
  check(place(layout, 0, 'center', a), [a, b, c], 0)
  check(place(layout, 1, 'before', c), [a, c, b], 1)
  check(place(layout, 2, 'after', a), [b, c, a], 2)
  check(place(layout, 1, 'center', blank), [a, blank, c], 1)
  check(layout, [a, b, c], 2)
})

test('resize clamps the left width, reset restores both adjacent auto widths', () => {
  const layout = resize(resize(three(), 0, 240), 1, 481)
  assert.deepEqual(layout.panes.map(p => p.width), [360, 481, null])
  assert.deepEqual(resetWidths(layout, 0).panes.map(p => p.width), [null, null, null])
  assert.deepEqual(resetWidths(layout, 1).panes.map(p => p.width), [360, null, null])
})

test('restore keeps configured offline hosts, tracks focus and discards removed hosts', () => {
  check(restore(three(), ['remote']), [c], 0)
  check(restore(three(), ['']), [a, b], 1)
  check(restore(three(), []), [blank], 0)
})
