const { test } = require('node:test')
const assert = require('node:assert/strict')
const { anchorKey, bindLayout, blank, close, dismiss, dock, editLayout, everything, float, focus, fold, initial, insert, key, open, openTab, place, raise, replace,
  restore, selected, setBoxes, setDesk, step, tab, tabs, toApp, toDesk, toggleFloats, turn } = require('../src/renderer/strip/layout.ts')

const at = thread => ({ host: '', machine: 'here', thread })
const panes = ['a', 'b', 'c', 'd'].map((thread, i) => ({ ...at(thread), width: 380 + i * 10 }))
// Columns as text. The tab in view is in brackets.
const show = ({ panes }) => panes.map(p => tabs(p).map(t => t.thread === p.thread ? '[' + t.thread + ']' : t.thread).join(' ')).join(' | ')
const layout = { panes: panes.slice(0, 2), focused: 0 }
const stacked = ['x', 'y'].reduce((l, t) => tab(l, 0, at(t)), layout)

test('a tab opens next to the one in view, and going back to it finds it in its column', () => {
  assert.equal(show(stacked), 'a x [y] | [b]')
  assert.equal(stacked.panes[0].width, 380)
  const back = open(focus(stacked, 1), at('a'))
  assert.equal(show(back), '[a] x y | [b]')
  assert.equal(back.focused, 0)
  assert.equal(show(tab(back, 0, at('z'))), 'a [z] x y | [b]')
  assert.equal(show(turn(back, -1)), 'a x [y] | [b]')
  assert.equal(show(turn(turn(back, -1), 1)), show(back))
  // Whoever prefers tabs never loses the one in view, except a blank one.
  assert.equal(show(openTab(back, at('z'))), 'a [z] x y | [b]')
  assert.equal(show(openTab(back, at('b'))), show(back))
  assert.equal(openTab(back, at('b')).focused, 1)
  // Asked for beside the one in view, it comes out from behind.
  assert.equal(show(open(back, at('x'), true)), '[a] y | [x] | [b]')
  assert.equal(show(open(back, at('b'), true)), show(back))
  assert.equal(show(openTab(initial(), at('a'))), '[a]')
  assert.equal(openTab(initial(), at('a'), true).panes[0].before.length, 1, 'a started message stays')
  assert.equal(openTab(float(initial(), at('a')), at('a'), true).panes[0].before.length, 1, 'also when a window comes back')
  assert.equal(show(openTab(float(back, at('z')), at('z'))), 'a [z] x y | [b]')
  assert.equal(show(openTab(float(back, at('b')), at('b'), true)), show(back))
  assert.equal(show(open(back, at('z'))), '[z] x y | [b]')
})

test('closing a tab goes back to the one it was opened from, and the last one takes the column along', () => {
  let next = open(stacked, at('x'))
  next = close(next, 0)
  assert.equal(show(next), '[a] y | [b]')
  assert.equal(show(close(next, 0)), '[y] | [b]')
  next = close(open(next, at('y')), 0)
  assert.equal(show(next), '[a] | [b]')
  assert.equal(next.panes[0].width, 380)
  assert.equal(show(close(next, 0)), '[b]')
  const first = open(stacked, at('a'))
  assert.equal(show(close(tab(first, 0, blank), 0)), show(first))
  assert.equal(show(dismiss(stacked, at('a'))), 'x [y] | [b]')
  assert.equal(dismiss(stacked, at('nowhere')), stacked)
  const fresh = tab(stacked, 0, blank)
  assert.equal(show(close(fresh, 0)), 'a x [y] | [b]')
})

test('a tab moves within its column, to another one, or gets its own', () => {
  assert.equal(show(tab(stacked, 0, at('y'), 0)), '[y] a x | [b]')
  assert.equal(show(tab(stacked, 0, at('a'), 3)), 'x y [a] | [b]')
  assert.equal(show(tab(stacked, 0, at('x'), 1)), 'a [x] y | [b]')
  assert.equal(show(place(stacked, 1, 'tab', at('x'), 0)), 'a [y] | [x] b')
  const joined = place(stacked, 1, 'tab', at('y'), 1)
  assert.equal(show(joined), 'a [x] | b [y]')
  assert.equal(joined.focused, 1)
  // The last one leaves no empty column behind.
  const merged = tab(stacked, 0, at('b'), 0)
  assert.equal(show(merged), '[b] a x y')
  assert.equal(merged.focused, 0)
  assert.equal(show(tab(stacked, 1, at('y'))), 'a [x] | b [y]')
  assert.equal(show(tab({ panes, focused: 0 }, 2, at('a'))), '[b] | c [a] | [d]')
  assert.equal(show(insert(stacked, 1, at('a'))), 'x [y] | [a] | [b]')
  assert.equal(show(place(stacked, 0, 'before', at('y'))), '[y] | a [x] | [b]')
  assert.equal(show(place(stacked, 0, 'center', at('a'))), '[a] x y | [b]')
  const swapped = place(stacked, 1, 'center', at('x'))
  assert.equal(show(swapped), 'a b [y] | [x]')
  assert.deepEqual(swapped.panes.map(p => p.width), [380, 390])
  assert.equal(show(replace(stacked, 1, at('y'))), 'a [x] | [y]')
})

test('a lifted tab goes back to its tabs, wherever they are by then', () => {
  const lifted = float(stacked, at('y'))
  assert.equal(show(lifted), 'a [x] | [b]')
  assert.equal(show(dock(lifted, at('y'))), 'a x [y] | [b]')
  // Each of them alone is enough to find the place.
  for (const gone of ['a', 'x']) assert.ok(tabs(dock(dismiss(lifted, at(gone)), at('y')).panes[0]).length === 2)
  const all = ['x', 'a'].reduce((l, t) => float(l, at(t)), lifted)
  assert.equal(show(all), '[b]')
  assert.equal(show(dock(dock(dock(all, at('a')), at('x')), at('y'))), 'a x [y] | [b]')
  // Also if nobody is left there, and whoever returns first.
  const both = float(float(tab({ panes: [panes[1]], focused: 0 }, 0, at('y')), at('b')), at('y'))
  assert.equal(both.panes[0].thread, null)
  for (const back of ['by', 'yb']) assert.equal(dock(dock(both, at(back[0])), at(back[1])).panes.length, 1, back)
  const moved = insert(lifted, 2, at('a'))
  assert.equal(show(moved), '[x] | [b] | [a]')
  assert.equal(show(dock(moved, at('y'))), '[x] | [b] | a [y]')
  // Without them it gets a column where theirs was.
  const alone = dismiss(dismiss(lifted, at('a')), at('x'))
  assert.equal(show(dock(alone, at('y'))), '[y] | [b]')
})

test('a folded window opens for as long as the keyboard is in it, or for good when asked for again', () => {
  const box = { x: 10, y: 48, width: 340, height: 240, right: true }
  const folded = fold(setBoxes(float(layout, at('a'), true), new Map([['/a', box]])), at('a'))
  assert.deepEqual([folded.floats[0].folded, folded.floats[0].box, folded.active], [true, box, undefined])
  assert.equal(selected(folded).thread, 'b')
  const typing = raise(folded, at('a'))
  assert.equal(selected(typing).thread, 'a')
  assert.equal(typing.floats[0].folded, true)
  assert.equal(raise(typing, at('a')), typing)
  assert.equal(selected(focus(typing, 0)).thread, 'b')
  assert.equal(selected(step(folded, 1)).thread, 'a')
  const open = float(folded, at('a'))
  assert.equal(open.floats[0].folded, undefined)
  assert.equal(selected(open).thread, 'b')
  assert.deepEqual(restore(JSON.parse(JSON.stringify(folded)), ['']).floats, folded.floats)
})

test('one key folds every open window, and opens the same ones again', () => {
  const states = l => l.floats.map(p => p.thread + (p.folded ? '-' : '+')).join(' ')
  const three = ['x', 'y', 'z'].reduce((l, t) => float(l, at(t)), layout)
  const some = fold(three, at('y'))
  const away = toggleFloats(some)
  assert.equal(states(away), 'x- y- z-')
  assert.equal(states(toggleFloats(away)), 'x+ y- z+')
  // One more that is open joins them.
  assert.equal(states(toggleFloats(toggleFloats(float(away, at('w'))))), 'x+ y- z+ w+')
  assert.equal(states(toggleFloats(['x', 'y', 'z'].reduce((l, t) => fold(l, at(t)), three))), 'x+ y+ z+')
  assert.equal(toggleFloats(layout), layout)
  assert.equal(selected(toggleFloats(float(three, at('x'), true))).thread, 'a')
})

test('a window goes to the desktop and back, and is still one place of one conversation', () => {
  const desk = { x: 0, y: 0, width: 1536, height: 816 }, box = { x: 10, y: 10, width: 348, height: 340, right: true, bottom: true }
  const out = toDesk(layout, at('a'), { desk, box })
  assert.equal(show(out), '[b]')
  assert.deepEqual([out.floats[0].desk, out.floats[0].box, out.floats[0].folded], [desk, box, undefined])
  // The key folds what is over the columns. Pressed out there, that one.
  const both = float(out, at('z'))
  const folded = p => p.floats.map(f => f.folded)
  assert.deepEqual(folded(toggleFloats(both)), [undefined, 'all'])
  assert.deepEqual(folded(toggleFloats(raise(both, at('a')))), [true, undefined])
  assert.equal(toggleFloats(raise(both, at('a'))).active, undefined)
  // With a tag it stays folded there. On another screen it is measured anew.
  const tag = { x: 20, y: 30, width: 148, height: 28 }, other = { x: 1536, y: 0, width: 1920, height: 1040 }
  assert.equal(toDesk(out, at('a'), { desk, box, tag }).floats[0].folded, true)
  assert.deepEqual(setDesk(out, at('a'), { desk: other, box }).floats[0].desk, other)
  assert.equal(setDesk(both, at('z'), { desk: other, box }), both, 'only what is out there')
  const back = toApp(out, at('a'))
  assert.deepEqual([back.floats[0].desk, back.floats[0].box, selected(back).thread], [undefined, undefined, 'a'])
  // It finds its column again, from the desktop too.
  assert.equal(show(dock(out, at('a'))), '[a] | [b]')
  assert.equal(show(open(out, at('a'))), '[a] | [b]')
  assert.deepEqual(restore(out, ['']).floats[0].desk, desk)
})

test('a conversation keeps exactly one place, and every layout survives a restart', () => {
  let seed = 7
  const random = n => (seed = (seed * 48271) % 2147483647) % n
  const list = [...'abcdefgh'].map(at), some = () => list[random(list.length)]
  let now = initial()
  const acts = [
    () => open(now, some()), () => open(now, some(), true), () => openTab(now, some()), () => open(now, blank), () => tab(now, random(now.panes.length), random(9) ? some() : blank, undefined),
    () => tab(now, random(now.panes.length), some(), random(tabs(now.panes[0]).length + 1)) , () => insert(now, random(now.panes.length + 1), some()),
    () => place(now, random(now.panes.length), ['before', 'after', 'center'][random(3)], some()), () => close(now, random(now.panes.length)), () => dismiss(now, some()),
    () => float(now, some(), !random(2)), () => dock(now, some()), () => fold(now, some()), () => raise(now, some()), () => toggleFloats(now), () => turn(now, random(2) ? 1 : -1), () => focus(now, random(4)),
  ]
  for (let i = 0; i < 20000; i++) {
    const act = acts[random(acts.length)], before = show(now)
    if (acts.indexOf(act) === 5 && now.panes.length > 1) continue
    now = act()
    const all = everything(now).map(key)
    assert.equal(new Set(all).size, all.length, act + ' on ' + before + ' gives ' + show(now))
    assert.ok(now.panes[now.focused] && selected(now), act + ' on ' + before)
    if (i % 20) continue
    // The gaps are numbered anew, with the same column after each.
    const plain = l => JSON.parse(JSON.stringify({ ...l, floats: (l.floats ?? []).map(p => ({ ...p, gap: p.gap && Math.ceil(p.gap) })) }))
    assert.deepEqual(plain(restore(plain(now), [''])), plain(now))
  }
})

test('the same thread id on another machine cannot take the place of a folded window or a tab', () => {
  const remote = { host: 'work', machine: 'first', thread: 'a' }
  const saved = fold(float(tab(tab(layout, 1, { ...remote, thread: 'r' }), 0, remote), remote), remote)
  const offline = restore(saved, ['', 'work'], new Map([['', 'here']]))
  assert.equal(offline.floats[0].machine, 'first')
  assert.equal(show(offline), '[a] | b [r]')
  const replaced = restore(offline, ['', 'work'], new Map([['work', 'second']]))
  assert.equal(replaced.floats, undefined)
  assert.equal(show(replaced), '[a] | [b]')
  const alias = restore(saved, ['', 'work', 'renamed'], new Map([['work', 'second'], ['renamed', 'first']]))
  assert.equal(alias.floats[0].host, 'renamed')
  assert.equal(alias.panes[1].host, 'renamed')
  assert.equal(anchorKey(alias.floats[0]), anchorKey(remote))
  const reused = open(alias, { ...remote, host: 'another' })
  assert.equal(reused.floats.length, 0)
  assert.equal(reused.panes[reused.focused].host, 'renamed')
  assert.equal(everything(open(reused, remote, true)).length, everything(reused).length)
})

test('a delayed welcome on a renamed host keeps columns, tabs and windows without blocking local edits', () => {
  const remote = thread => ({ thread, host: 'old', machine: 'there' })
  const fromDisk = { panes: [panes[0], { ...remote('top'), width: 452, before: [remote('tab')] }], focused: 1,
    floats: [{ ...remote('bottom'), width: null, z: 1, folded: true, gap: 1.5 }] }
  const waiting = { hosts: ['', 'new'], identities: new Map([['', 'here']]), connecting: true }
  const ready = { ...waiting, connecting: false, identities: new Map([['', 'here'], ['new', 'there']]) }
  const projected = bindLayout(fromDisk, waiting)
  assert.strictEqual(projected.retained, fromDisk)
  assert.equal(show(projected.visible), '[a]')
  const after = bindLayout(projected.retained, ready).visible
  assert.equal(show(after), '[a] | tab [top]')
  assert.equal(after.focused, 1)
  assert.equal(after.floats[0].host, 'new')
  assert.equal(after.panes[1].width, 452)
  // After a change they come back out of the way, and know their places.
  const edited = editLayout(projected.retained, waiting, state => open(state, panes[2]))
  assert.equal(show(bindLayout(edited, waiting).visible), '[c]')
  const resumed = bindLayout(edited, ready).visible
  assert.equal(show(resumed), '[c]')
  assert.deepEqual(resumed.floats.map(p => [p.host, p.thread, p.folded]), [['new', 'tab', true], ['new', 'top', true], ['new', 'bottom', true]])
  assert.equal(show(dock(dock(resumed, { ...remote('top'), host: 'new' }), { ...remote('tab'), host: 'new' })), '[c] | top [tab]')
  const different = bindLayout(fromDisk, { ...ready, identities: new Map([['', 'here'], ['new', 'other']]) })
  assert.equal(show(different.retained), '[a]')
  assert.equal(different.retained.floats, undefined)
})

test('merging two aliases preserves the focused conversation even when it was the later duplicate', () => {
  const old = { host: 'alpha', machine: 'remote', thread: 'pair', width: 430 }
  const identities = new Map([['alpha', 'remote'], ['beta', 'remote']])
  const linked = restore({ panes: [old, panes[0], { ...old, host: 'beta' }], focused: 2 }, ['', 'alpha', 'beta'], identities)
  assert.equal(show(linked), '[pair] | [a]')
  assert.equal(linked.focused, 0)
  const inTab = restore({ panes: [{ ...panes[0], after: [old] }, { ...old, host: 'beta' }], focused: 1 }, ['', 'alpha', 'beta'], identities)
  assert.equal(show(inTab), 'a [pair]')
  assert.equal(inTab.focused, 0)
  const shared = restore({ panes: [{ ...panes[0], after: [old] }, { ...old, host: 'beta', after: [at('z')] }], focused: 1 }, ['', 'alpha', 'beta'], identities)
  assert.equal(show(shared), 'a [pair] | [z]')
  assert.equal(shared.focused, 0)
})

test('the known alias can change machines while another route to the original is still reconnecting', () => {
  const remote = { host: 'alpha', machine: 'remote', thread: 'pair', width: 430 }
  const saved = { panes: [panes[0], { ...remote, after: [{ host: 'alpha', machine: 'remote', thread: 'review' }] }], focused: 1 }
  const routes = { hosts: ['', 'alpha', 'beta'], identities: new Map([['', 'here'], ['alpha', 'different']]), connecting: true }
  const projected = bindLayout(saved, routes)
  assert.equal(show(projected.visible), '[a]')
  assert.strictEqual(projected.retained, saved)
  routes.identities.set('beta', 'remote')
  const { visible } = bindLayout(projected.retained, { ...routes, connecting: false })
  assert.equal(show(visible), '[a] | [pair] review')
  assert.deepEqual(everything(visible).map(p => p.host), ['', 'beta', 'beta'])
  assert.equal(visible.focused, 1)
})
