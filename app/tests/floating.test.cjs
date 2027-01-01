const { test } = require('node:test')
const assert = require('node:assert/strict')
const { bindLayout, close, dismissFloat, dock, everything, float, focus, insert, open, place, restore, selected, setBoxes, shelve, step, stow, toggleFloats, unstow, editLayout } =
  require('../src/renderer/strip/layout.ts')
const { anchor, edge, gutter, margins, resolve, snap, stack, stretch } = require('../src/renderer/strip/floating.ts')

const at = thread => ({ host: '', machine: 'here', thread })
const layout = { panes: ['a', 'b', 'c'].map((t, i) => ({ ...at(t), width: 380 + i * 10 })), focused: 1 }
const setBox = (state, { thread }, box) => setBoxes(state, new Map([['/' + thread, box]]))
const names = items => items.map(p => p.thread)
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

test('a conversation has one place, and returns to its column with its width from a float or the shelf', () => {
  let next = float(layout, at('b'))
  assert.deepEqual(names(next.panes), ['a', 'c'])
  assert.equal(selected(next).thread, 'a')
  assert.deepEqual(dock(next, at('b')).panes, layout.panes)
  assert.deepEqual(open(next, at('b')).panes, layout.panes)
  // Moving other columns meanwhile keeps the slot relative to its neighbours.
  next = float(next, at('a'))
  assert.deepEqual(names(dock(dock(next, at('b')), at('a')).panes), ['a', 'b', 'c'])
  const box = { x: 10, y: 48, width: 340, height: 240, right: true }
  const shelved = shelve(setBox(next, at('b'), box), at('b'))
  assert.deepEqual(names(shelved.stowed), ['b'])
  assert.deepEqual(names(shelved.floats), ['a'])
  const back = unstow(shelved, shelved.stowed[0])
  assert.deepEqual(back.floats.find(p => p.thread === 'b').box, box)
  assert.equal(back.stowed.length, 0)
  assert.equal(selected(back).thread, 'b')
  // A stowed column has no box, so it comes back as a column.
  assert.deepEqual(unstow(stow(layout, 1), stow(layout, 1).stowed[0]).panes, layout.panes)
})

test('every way of opening a float moves it instead of showing the conversation twice', () => {
  const lone = float(layout, at('d'))
  for (const next of [open(lone, at('d')), open(lone, at('d'), true), insert(lone, 0, at('d')),
    place(lone, 1, 'center', at('d')), place(lone, 1, 'before', at('d')), dock(lone, at('d'))]) {
    assert.equal(next.floats.length, 0)
    assert.equal(everything(next).filter(p => p.thread === 'd').length, 1)
    assert.equal(selected(next).thread, 'd')
  }
  // Without a column of its own, a plain open replaces the focused one.
  assert.deepEqual(names(open(lone, at('d')).panes), ['a', 'd', 'c'])
  assert.deepEqual(names(dock(lone, at('d')).panes), ['a', 'b', 'd', 'c'])
  const only = float({ panes: [layout.panes[0]], focused: 0 }, at('a'))
  assert.deepEqual(names(only.panes), [null])
  assert.deepEqual(names(dock(only, at('a')).panes), ['a'])
})

test('focus follows the front float until a column is used or the float goes away', () => {
  let next = float(float(layout, at('d'), true), at('e'), true)
  assert.equal(selected(next).thread, 'e')
  next = float(next, at('d'), true)
  assert.equal(selected(next).thread, 'd')
  assert.equal(next.floats.length, 2)
  assert.equal(selected(dismissFloat(next, at('e'))).thread, 'd')
  assert.equal(selected(dismissFloat(next, at('d'))).thread, 'b')
  assert.equal(selected(focus(next, 2)).thread, 'c')
  assert.equal(selected(float(layout, at('d'))).thread, 'b')
  assert.equal(selected(close(next, 0)).thread, 'd')
})

test('floats survive a restart, a missing list and a host that connects late', () => {
  const box = { x: 12, y: 48, width: 300, height: 200, right: true }
  const saved = JSON.parse(JSON.stringify(setBox(float(float(layout, at('b')), { host: 'work', machine: 'far', thread: 'r' }), at('b'), box)))
  const next = restore(saved, ['', 'work'])
  assert.deepEqual(next.floats.map(p => [p.thread, p.gap, p.box]), [['b', .5, box], ['r', undefined, undefined]])
  assert.equal(restore({ ...layout, floats: null }, ['']).floats, undefined)
  const waiting = { hosts: [''], identities: new Map([['', 'here']]), connecting: true }
  const edited = editLayout(saved, waiting, state => open(state, at('z')))
  assert.deepEqual(names(edited.floats), ['b', 'r'])
  assert.equal(edited.stowed?.length ?? 0, 0)
})

test('unmoved windows share the right side without covering each other or a window in a fixed spot', () => {
  const area = { width: 1222, height: 812 }
  for (let n = 1; n < 10; n++) {
    const slots = stack(n, [], area)
    assert.equal(slots.length, n)
    for (const [i, s] of slots.entries()) {
      assert.ok(s.x >= edge && s.x + s.width <= area.width - edge && s.y >= 48 && s.y + s.height <= area.height - edge)
      assert.ok(s.height >= 180)
      assert.ok(!slots.slice(0, i).some(p => overlaps(p, s)), n + ' windows, slot ' + i)
    }
  }
  const three = stack(3, [], area)
  assert.ok(three.every(s => s.x === three[0].x), 'three fit beside the text')
  assert.equal(three[1].y, three[0].y + three[0].height + gutter)
  assert.ok(three[0].height < stack(1, [], area)[0].height)
  const fixed = { x: 900, y: 300, width: 280, height: 200 }
  assert.ok(!stack(4, [fixed], area).some(s => overlaps(s, fixed)))
  for (const size of [{ width: 360, height: 240 }, { width: 640, height: 300 }, { width: 340, height: 170 }]) {
    for (const s of stack(6, [], size)) {
      assert.ok(s.x >= edge && s.y >= edge && s.x + s.width <= size.width - edge && s.y + s.height <= size.height - edge)
    }
  }
  // Later ones are in front. Each title must still show, above or beside them.
  for (const [n, size] of [[4, { width: 360, height: 240 }], [5, { width: 780, height: 470 }], [9, { width: 780, height: 470 }], [14, area], [4, { width: 340, height: 170 }]]) {
    const slots = stack(n, [], size)
    assert.equal(slots.length, n)
    for (const [i, { x, y, width }] of slots.entries()) {
      assert.ok(!slots.slice(i + 1).some(s => overlaps(s, { x, y, width, height: 18 })), n + ' in ' + JSON.stringify(size) + ', title ' + i)
    }
  }
})

test('a window keeps its corner across resizes, snaps to neighbours and never leaves the area', () => {
  const area = { width: 1200, height: 800 }
  const rect = { x: 842, y: 550, width: 348, height: 240 }
  const box = anchor(rect, area)
  assert.deepEqual(resolve(box, area), rect)
  const small = resolve(box, { width: 700, height: 500 })
  assert.deepEqual([small.x + small.width, small.y + small.height], [690, 490])
  assert.deepEqual(resolve(box, area), rect)
  assert.deepEqual(resolve(box, { width: 300, height: 180 }), { x: 10, y: 10, width: 280, height: 160 })
  const other = { x: 842, y: 48, width: 348, height: 240 }
  assert.deepEqual(snap({ ...rect, x: 836, y: 291 }, [other], area), { ...rect, x: 842, y: 296 })
  assert.deepEqual(snap({ ...rect, x: 480, y: 52 }, [other], area), { ...rect, x: 486, y: 48 })
  assert.deepEqual(snap({ ...rect, x: 600, y: 400 }, [other], area), { ...rect, x: 600, y: 400 })
  assert.deepEqual(stretch(rect, 'nw', -5000, 5000, area), { x: 10, y: 640, width: 1180, height: 150 })
  assert.deepEqual(stretch(rect, 'e', -5000, 0, area), { ...rect, width: 260 })
})

test('the keyboard walks from the columns into the floats and back', () => {
  let next = float(float(layout, at('d')), at('e'))
  const seen = []
  for (let now = next; now; now = step(now, 1)) { seen.push(selected(now).thread); next = now }
  assert.deepEqual(seen, ['b', 'c', 'd', 'e'])
  next = step(step(next, -1), -1)
  assert.equal(selected(next).thread, 'c')
  assert.ok(!next.active)
  assert.equal(step(focus(layout, 0), -1), undefined)
})

test('watching another conversation leaves the keyboard with the window that has it', () => {
  const typing = float(layout, at('b'), true)
  const next = float(typing, at('d'))
  assert.equal(selected(next).thread, 'b')
  assert.ok(next.floats[1].z > next.floats[0].z)
  assert.equal(selected(dismissFloat(next, at('d'))).thread, 'b')
  // It survives a restart, and a machine whose identity arrives late.
  assert.equal(selected(restore(JSON.parse(JSON.stringify(next)), [''])).thread, 'b')
  const early = float(layout, { host: 'work', thread: 'r' }, true)
  const routes = { hosts: ['', 'work'], identities: new Map([['', 'here'], ['work', 'far']]), connecting: false }
  assert.deepEqual(selected(bindLayout(early, routes).visible).machine, 'far')
})

test('neighbours return in their original order, whichever goes or comes back first', () => {
  const four = { panes: ['a', 'b', 'c', 'd'].map(t => ({ ...at(t), width: null })), focused: 0 }
  const orders = [[0, 1, 2], [2, 1, 0], [1, 0, 2], [0, 2, 1], [2, 0, 1], [1, 2, 0]]
  const all = ['a', 'b', 'c']
  for (const out of orders) for (const back of orders) for (const away of [float, shelve, (l, a) => (a.thread === 'b' ? shelve : float)(l, a)]) {
    let next = four
    for (const i of out) next = away(next, at(all[i]))
    next = restore(JSON.parse(JSON.stringify(next)), [''])
    for (const i of back) next = open(next, at(all[i]))
    assert.deepEqual(names(next.panes), ['a', 'b', 'c', 'd'], out + ' / ' + back)
  }
  // The same when nothing is left in the strip in between.
  let empty = four
  for (const t of ['a', 'b', 'c', 'd']) empty = float(empty, at(t))
  assert.deepEqual(names(empty.panes), [null])
  for (const t of ['a', 'b', 'd', 'c']) empty = dock(empty, at(t))
  assert.deepEqual(names(empty.panes), ['a', 'b', 'c', 'd'])
  // Opening and closing columns beside them for a whole day changes nothing.
  let day = float(float(four, at('b')), at('c'))
  for (let i = 0; i < 2000; i++) day = close(insert(day, 1, at('x' + i)), 1)
  assert.deepEqual(names(dock(dock(day, at('b')), at('c')).panes), ['a', 'b', 'c', 'd'])
})

test('a window on a machine that reconnects late fits into columns rearranged meanwhile', () => {
  const far = { host: 'work', machine: 'far', thread: 'r' }
  const saved = float(insert(layout, 3, far), far)
  const routes = { hosts: ['', 'work'], identities: new Map([['', 'here']]), connecting: true }
  const hidden = { ...routes, hosts: [''] }
  const edited = editLayout(saved, hidden, state => close(close(state, 2), 1))
  const back = bindLayout(edited, { ...routes, connecting: false, identities: new Map([['', 'here'], ['work', 'far']]) }).visible
  const next = dock(back, far)
  assert.deepEqual(names(next.panes), ['a', 'r'])
  assert.equal(selected(next).thread, 'r')
})

test('floats clear the view together and come back where they were', () => {
  const box = { x: 10, y: 48, width: 340, height: 240, right: true }
  const open = setBox(setBox(float(float(layout, at('d')), at('b')), at('d'), box), at('b'), { ...box, y: 300 })
  const away = toggleFloats(stow(open, 0))
  assert.equal(away.floats.length, 0)
  assert.deepEqual(names(away.stowed).sort(), ['a', 'b', 'd'])
  const back = toggleFloats(away)
  assert.deepEqual(names(back.floats).sort(), ['b', 'd'])
  assert.deepEqual(back.floats.find(p => p.thread === 'd').box, box)
  assert.deepEqual(names(back.stowed), ['a'], 'a stowed column stays on the shelf')
  // So does a window put there by hand, until it is the only kind left.
  const some = toggleFloats(toggleFloats(shelve(open, at('d'))))
  assert.deepEqual(names(some.floats), ['b'])
  assert.deepEqual(names(some.stowed), ['d'])
  assert.deepEqual(names(toggleFloats(dismissFloat(some, at('b'))).floats), ['d'])
  // So do their order and the one in front.
  const raised = float(float(float(layout, at('d')), at('b')), at('d'))
  const order = ({ floats }) => floats.map(p => [p.thread, p.z])
  assert.deepEqual(order(toggleFloats(toggleFloats(raised))), order(raised))
  // Putting away one more keeps the earlier ones first and behind it.
  const twice = toggleFloats(toggleFloats(float(toggleFloats(raised), at('e'))))
  assert.deepEqual(order(twice), [['d', 3], ['b', 2], ['e', 4]])
})

test('the shelf takes a conversation from a column, a float or nowhere, once', () => {
  assert.deepEqual(names(shelve(layout, at('b')).stowed), ['b'])
  const next = shelve(shelve(layout, at('d')), at('d'))
  assert.deepEqual(names(next.stowed), ['d'])
  assert.deepEqual(next.panes, layout.panes)
  assert.equal(next.focused, layout.focused)
})

test('text makes way for windows at the sides only while every column stays readable', () => {
  const area = { width: 1224, height: 860 }
  const right = { x: area.width - 348 - edge, y: 48, width: 348, height: 260 }, left = { ...right, x: edge }
  const taken = 348 + 3 * edge, none = { left: 0, right: 0 }
  assert.deepEqual(margins([right], area, [null], 360), { left: 0, right: taken })
  assert.deepEqual(margins([right], area, [null, null], 360), { left: 0, right: taken })
  assert.deepEqual(margins([right], area, [null, null, null], 360), none)
  assert.deepEqual(margins([left, right], area, [null, null], 360), { left: 0, right: taken }, 'one side when both do not fit')
  assert.deepEqual(margins([{ ...right, x: 400 }], area, [null], 360), none, 'in the middle it covers the text')
  assert.deepEqual(margins([right], area, [418, 800], 360), { left: 0, right: taken })
  assert.deepEqual(margins([right], area, [800, 418], 360), none)
  // A resized column next to automatic ones that share the rest.
  assert.deepEqual(margins([right], area, [418, null], 360), { left: 0, right: taken })
  assert.deepEqual(margins([right], area, [600, null], 360), none)
  assert.deepEqual(margins([left], area, [418, null], 360), none)
  assert.deepEqual(margins([left], area, [800, null], 360), { left: taken, right: 0 })
  assert.deepEqual(margins([right], { ...area, width: 1900 }, [null, null, null, null], 360), none, 'four of them scroll')
  assert.deepEqual(margins([right], area, [400, 400], 360), { left: 0, right: taken }, 'the last one fills the strip')
})
