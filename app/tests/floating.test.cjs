const { test } = require('node:test')
const assert = require('node:assert/strict')
const { bindLayout, close, dismissFloat, dock, editLayout, everything, float, focus, insert, open, place, restore, selected, setBoxes, step } =
  require('../src/renderer/strip/layout.ts')
const { corner, anchor, aside, clearing, covers, edge, gutter, margins, resolve, snap, stack, stretch, tagged, tagSize, unfold } = require('../src/renderer/strip/floating.ts')

const at = thread => ({ host: '', machine: 'here', thread })
const layout = { panes: ['a', 'b', 'c'].map((t, i) => ({ ...at(t), width: 380 + i * 10 })), focused: 1 }
const setBox = (state, { thread }, box) => setBoxes(state, new Map([['/' + thread, box]]))
const names = items => items.map(p => p.thread)
const fresh = n => Array(n).fill(undefined)
const xs = rects => rects.map(r => r.x)
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

test('a conversation has one place, and returns to its column with its width', () => {
  let next = float(layout, at('b'))
  assert.deepEqual(names(next.panes), ['a', 'c'])
  assert.equal(selected(next).thread, 'a')
  assert.deepEqual(dock(next, at('b')).panes, layout.panes)
  assert.deepEqual(open(next, at('b')).panes, layout.panes)
  // Moving other columns meanwhile keeps the slot relative to its neighbours.
  next = float(next, at('a'))
  assert.deepEqual(names(dock(dock(next, at('b')), at('a')).panes), ['a', 'b', 'c'])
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
})

test('unmoved windows share the right side without covering each other or a window in a fixed spot', () => {
  const area = { width: 1222, height: 812 }
  for (let n = 1; n < 10; n++) {
    const slots = stack(fresh(n), [], area)
    assert.equal(slots.length, n)
    for (const [i, s] of slots.entries()) {
      assert.ok(s.x >= edge && s.x + s.width <= area.width - edge && s.y >= 48 && s.y + s.height <= area.height - edge)
      assert.ok(s.height >= 180)
      assert.ok(!slots.slice(0, i).some(p => overlaps(p, s)), n + ' windows, slot ' + i)
    }
  }
  const three = stack(fresh(3), [], area)
  assert.ok(three.every(s => s.x === three[0].x), 'three fit beside the text')
  assert.equal(three[1].y, three[0].y + three[0].height + gutter)
  assert.ok(three[0].height < stack(fresh(1), [], area)[0].height)
  const fixed = { x: 900, y: 300, width: 280, height: 200 }
  assert.ok(!stack(fresh(4), [fixed], area).some(s => overlaps(s, fixed)))
  for (const size of [{ width: 360, height: 240 }, { width: 640, height: 300 }, { width: 340, height: 170 }]) {
    for (const s of stack(fresh(6), [], size)) {
      assert.ok(s.x >= edge && s.y >= edge && s.x + s.width <= size.width - edge && s.y + s.height <= size.height - edge)
    }
  }
  // Later ones are in front. Each title must still show, above or beside them.
  for (const [n, size] of [[4, { width: 360, height: 240 }], [5, { width: 780, height: 470 }], [9, { width: 780, height: 470 }], [14, area], [4, { width: 340, height: 170 }]]) {
    const slots = stack(fresh(n), [], size)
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
  for (const out of orders) for (const back of orders) {
    let next = four
    for (const i of out) next = float(next, at(all[i]))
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

test('text makes way for windows at the sides only while every column stays readable', () => {
  const area = { width: 1224, height: 860 }
  const right = { x: area.width - 348 - edge, y: 48, width: 348, height: 260 }, left = { ...right, x: edge }
  const taken = 348 + 3 * edge, none = { left: 0, right: 0 }
  assert.deepEqual(margins([right], area, [null], 360), { left: 0, right: taken })
  assert.deepEqual(margins([right], area, [null, null], 360), { left: 0, right: taken })
  assert.deepEqual(margins([right], area, [null, null, null], 360), none)
  assert.deepEqual(margins([left, right], area, [null, null], 360), { left: 0, right: taken }, 'one side when both do not fit')
  assert.deepEqual(margins([{ ...right, x: 400 }], area, [null], 360), none, 'in the middle it covers the text')
  assert.deepEqual(margins([right], area, [416, 800], 360), { left: 0, right: taken })
  assert.deepEqual(margins([right], area, [800, 416], 360), none)
  // A resized column next to automatic ones that share the rest.
  assert.deepEqual(margins([right], area, [418, null], 360), { left: 0, right: taken })
  assert.deepEqual(margins([right], area, [600, null], 360), none)
  assert.deepEqual(margins([left], area, [418, null], 360), none)
  assert.deepEqual(margins([left], area, [800, null], 360), { left: taken, right: 0 })
  assert.deepEqual(margins([right], { ...area, width: 1900 }, [null, null, null, null], 360), none, 'four of them scroll')
  assert.deepEqual(margins([right], area, [400, 400], 360), { left: 0, right: taken }, 'the last one fills the strip')
})

// n equal columns from x on, each with an input box at the bottom.
function desk(n, width, focused, from = 0, height = 862) {
  const columns = Array.from({ length: n }, (_, i) => ({ left: from + i * (width + 6), right: from + i * (width + 6) + width }))
  return { columns, focused, inputs: columns.map(c => ({ left: c.left + 20, right: c.right - 20, top: height - 100 })) }
}
const over = (rects, { left, right }) => rects.some(r => r.x < right && r.x + r.width > left)

test('among three columns, windows leave the one in use and then stay until they are in the way again', () => {
  const area = { width: 1203, height: 862 }, use = focused => desk(3, 397, focused)
  const free = (slots, desk) => assert.ok(!over(slots, desk.columns[desk.focused]), 'the column in use is clear')
  let slots = stack(fresh(3), [], area, use(0))
  assert.ok(slots.every(s => s.x === area.width - edge - 348), 'they start at the right')
  slots = stack(xs(slots), [], area, use(2))
  free(slots, use(2))
  const middle = slots[0].x
  assert.ok(slots.every(s => s.x === middle && s.x > 403), 'all of them go to the nearest column')
  // Back and forth between the other two, nothing moves.
  for (const i of [0, 2, 0]) assert.deepEqual(slots = stack(xs(slots), [], area, use(i)), slots)
  assert.deepEqual(xs(stack([...xs(slots), undefined], [], area, use(0))), Array(4).fill(middle), 'a new one joins them')
  // Five take two lanes. Only those in the way move, into what is free.
  const five = stack(fresh(5), [], area, use(0))
  const next = stack(xs(five), [], area, use(1))
  free(next, use(1))
  assert.deepEqual(next.slice(0, 4), five.slice(0, 4))
  assert.ok(next[4].x < 403)
  for (let n = 1; n < 14; n++) for (const i of [0, 1, 2]) {
    const all = stack(fresh(n), [], area, use(i))
    free(all, use(i))
    for (const j of [0, 1, 2]) {
      const moved = stack(xs(all), [], area, use(j))
      free(moved, use(j))
      assert.deepEqual(stack(xs(moved), [], area, use(j)), moved, 'settled: ' + [n, i, j])
    }
  }
  // Windows in fixed spots may fill the other columns. The one in use is still clear.
  free(stack(fresh(2), [{ x: 0, y: 40, width: 800, height: 800 }], area, use(2)), use(2))
})

test('windows keep their place while the columns scroll under them, and follow the edge of the app window', () => {
  const area = { width: 1203, height: 862 }
  const slots = stack(fresh(2), [], area, desk(4, 397, 3, -403))
  assert.ok(slots.every(s => s.x > 403 && s.x < 806))
  // Scrolled by a part of a column, with the one in use on its way out.
  assert.deepEqual(stack(xs(slots), [], area, desk(4, 397, 3, -150)), slots)
  assert.ok(!over(stack(xs(slots), [], area, desk(4, 397, 1)), desk(4, 397, 1).columns[1]))
  const wide = { width: 1503, height: 862 }, right = stack(fresh(1), [], area, desk(3, 397, 0))
  const grown = stack([right[0].x * 1503 / 1203], [], wide, { ...desk(3, 497, 0), resized: true })
  assert.equal(grown[0].x, wide.width - edge - 348)
})

test('without a column to spare, windows stay at the right and never cover an input box', () => {
  const area = { width: 746, height: 662 }
  for (const [n, width] of [[1, 746], [2, 370]]) for (let count = 1; count < 7; count++) {
    const first = desk(n, width, 0, 0, 662), slots = stack(fresh(count), [], area, first)
    assert.equal(slots[0].x, area.width - edge - 348)
    for (const s of slots) assert.ok(s.y + s.height <= 662 - 100 - gutter, n + ' columns, ' + count)
    assert.deepEqual(stack(xs(slots), [], area, desk(n, width, n - 1, 0, 662)), slots, 'the same for either column')
  }
  const three = stack(fresh(3), [], area, desk(1, 746, 0, 0, 662))
  assert.ok(three.every((s, i) => s.x === three[0].x && !three.slice(0, i).some(o => overlaps(o, s))), 'three still fit at the side')
  // Nothing useful fits above the input box of a very short window.
  const [short] = stack(fresh(1), [], { width: 354, height: 190 }, desk(1, 354, 0, 0, 190))
  assert.ok(short.height >= 150)
  // A draft of many lines pushes them up.
  const tall = desk(1, 746, 0, 0, 662)
  tall.inputs[0].top = 300
  assert.ok(stack(fresh(1), [], area, tall)[0].height <= 300 - 48 - gutter)
})

test('where the text makes room, windows fill that side first, whichever column is in use', () => {
  const area = { width: 1700, height: 862 }, use = i => ({ ...desk(3, 562, i), roomy: true })
  const right = area.width - edge - 348
  for (const i of [0, 1, 2]) {
    assert.deepEqual(xs(stack([200, 200, right], [], area, use(i))), [right, right, right])
    const five = stack([right, right, right, right, 200], [], area, use(i))
    assert.equal(five.filter(s => s.x === right).length, 4)
    assert.ok(!over(five.filter(s => s.x !== right), use(i).columns[i]))
  }
  // One that only held its spot is fine there, and in the way elsewhere.
  const spot = { x: right, y: 100, width: 348, height: 200 }
  assert.equal(covers(spot, area, use(2)), false)
  assert.equal(covers({ ...spot, x: 800 }, area, use(1)), true)
  assert.equal(covers({ ...spot, x: 800 }, area, use(0)), false)
  assert.equal(covers(spot, area, { ...use(2), roomy: false }), true)
  const narrow = { width: 746, height: 662 }
  assert.equal(covers({ ...spot, x: 388 }, narrow, desk(2, 370, 1, 0, 662)), false, 'above the input box')
  assert.equal(covers({ ...spot, x: 388, y: 400 }, narrow, desk(2, 370, 1, 0, 662)), true)
})

test('a tag is at the corner of its window, and a window opens over the tag wherever that was put', () => {
  const area = { width: 1200, height: 800 }, size = { width: 348, height: 340 }
  const tag = (x, y) => ({ x, y, ...tagSize })
  assert.deepEqual(tagged({ x: 842, y: 48, ...size }, area), tag(842 + 348 - tagSize.width, 48))
  assert.deepEqual(tagged({ x: 10, y: 400, ...size }, area), tag(10, 400))
  for (const x of [10, 400, 700, 1190 - tagSize.width]) for (const y of [10, 300, 790 - tagSize.height]) {
    const window = unfold(tag(x, y), size, area)
    assert.ok(window.x <= x && window.y <= y && window.x + size.width >= x + tagSize.width && window.y + size.height >= y + tagSize.height)
    assert.ok(window.x >= edge && window.y >= edge && window.x + size.width <= 1200 - edge && window.y + size.height <= 800 - edge)
  }
  // Without anything in the way it is the same corner again.
  assert.deepEqual(unfold(tagged({ x: 842, y: 48, ...size }, area), size, area), { x: 842, y: 48, ...size })
})

test('the clear part of the area is the widest one beside all windows', () => {
  const area = { width: 1200, height: 800 }, at = (x, y) => ({ x, y, width: 348, height: 200 })
  assert.deepEqual(clearing([], area), { left: 0, right: 1200 })
  assert.deepEqual(clearing([at(842, 48), at(842, 400)], area), { left: 0, right: 842 - gutter })
  assert.deepEqual(clearing([at(10, 48), at(700, 400)], area), { left: 358 + gutter, right: 700 - gutter })
})

test('a window that would hide the next tags opens beside them, and a lone one over its tag', () => {
  const area = { width: 1200, height: 800 }, size = { width: 348, height: 240 }
  const tag = y => ({ x: 1042, y, ...tagSize })
  const home = { ...size, x: 842, y: 48 }
  assert.equal(aside(home, tag(48), [tag(400)], area), home)
  const three = [tag(84), tag(120), tag(400)]
  assert.deepEqual(aside(home, tag(48), three, area), { ...size, x: 1042 - 8 - 348, y: 48 })
  assert.deepEqual(aside({ ...home, y: 84 }, tag(84), [tag(48), tag(120)], area), { ...size, x: 686, y: 84 })
  // At the left it goes to the right, and where there is no room it stays.
  const left = y => ({ x: 10, y, ...tagSize })
  assert.deepEqual(aside({ ...home, x: 10 }, left(48), [left(84)], area), { ...size, x: 166, y: 48 })
  const narrow = { ...size, x: 12, y: 48 }
  assert.equal(aside(narrow, { ...tag(48), x: 212 }, [{ ...tag(84), x: 212 }], { width: 370, height: 800 }), narrow)
})

test('windows use every gap between tags at the edge before they go over the text', () => {
  const area = { width: 1200, height: 860 }, tag = y => ({ x: 1042, y, ...tagSize })
  const desk = { columns: [{ left: 0, right: 1200 }], focused: 0, inputs: [{ left: 220, right: 980, top: 760 }], roomy: true }
  const two = stack([undefined, undefined], [tag(48), tag(349), tag(620)], area, desk)
  assert.deepEqual(two.map(r => r.x), [842, 842])
  for (const r of two) for (const o of [tag(48), tag(349), tag(620)]) assert.ok(r.y + r.height <= o.y || r.y >= o.y + o.height)
})

test('windows on the desktop fill up from the bottom right corner', () => {
  const area = { width: 1536, height: 816 }, placed = []
  for (let i = 0; i < 6; i++) placed.push(corner(placed, area))
  assert.deepEqual(placed[0], { x: 1178, y: 406, width: 348, height: 400 })
  for (const [i, p] of placed.entries()) {
    assert.ok(p.x >= edge && p.y >= edge && p.x + p.width <= area.width - edge && p.y + p.height <= area.height - edge)
    for (const q of placed.slice(i + 1)) assert.ok(!overlaps(p, q) || i + placed.slice(i).indexOf(q) > 3, 'there was room')
  }
})
