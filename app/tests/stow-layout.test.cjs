const { test } = require('node:test')
const assert = require('node:assert/strict')
const { anchorKey, bindLayout, close, dismissStowed, editLayout, focus, initial, insert, key, open, place, restore, stow } =
  require('../src/renderer/strip/layout.ts')

const panes = ['a', 'b', 'c', 'd'].map((thread, i) => ({ host: '', machine: 'here', thread, width: 380 + i * 10 }))
const layout = { panes, focused: 2 }
const order = layout => layout.panes.map(p => p.thread)

test('stowing several panes and restoring in any order preserves slots, widths and focus', () => {
  const one = stow(layout, 0)
  assert.equal(one.focused, 1)
  const two = stow(one, 1)
  assert.equal(two.focused, 0)
  const three = stow(two, 0)
  assert.deepEqual(order(three), ['d'])
  assert.deepEqual(three.stowed.map(p => p.thread), ['a', 'b', 'c'])
  for (const sequence of ['abc', 'acb', 'cab', 'cba', 'bac', 'bca']) {
    let next = restore(JSON.parse(JSON.stringify(three)), [''])
    for (const thread of sequence) {
      next = open(next, { host: '', thread })
      assert.equal(next.panes[next.focused].thread, thread)
      assert.equal(open(next, { host: '', thread }, true).panes.length, next.panes.length)
    }
    assert.deepEqual(next.panes, panes)
    assert.equal(next.stowed.length, 0)
  }
  assert.deepEqual(order(layout), ['a', 'b', 'c', 'd'])
})

test('stowing the last thread leaves one new pane, and opening it again consumes the landing page', () => {
  const last = stow(open(initial(), panes[0]), 0)
  assert.deepEqual(order(last), [null])
  assert.strictEqual(stow(last, 0), last)
  assert.deepEqual(order(open(last, panes[0])), ['a'])
  assert.deepEqual(order(open(last, panes[0], true)), ['a', null])
  assert.equal(close(last, 0).stowed.length, 1)
  assert.equal(dismissStowed(last, last.stowed[0]).stowed.length, 0)
})

test('dragging between the shelf and the strip reuses a slot and never silently closes a displaced thread', () => {
  const two = stow(stow(layout, 2), 0)
  const swapped = place(two, 1, 'center', panes[0])
  assert.deepEqual(order(swapped), ['b', 'a'])
  assert.equal(swapped.panes[1].width, panes[0].width)
  assert.deepEqual(swapped.stowed.map(p => p.thread), ['d', 'c'])
  const moved = place(swapped, 0, 'before', panes[3])
  assert.deepEqual(order(moved), ['d', 'b', 'a'])
  const next = open(close(focus(moved, 0), 1), panes[2])
  assert.deepEqual(order(next), ['d', 'c', 'a'])
  assert.equal(new Set(next.panes.map(key)).size, next.panes.length)
})

test('same thread id on a different machine cannot reopen a stale slot after reconnect or host removal', () => {
  const remote = { host: 'work', machine: 'first', thread: 'a' }
  const saved = stow(insert(layout, 0, remote), 0)
  const offline = restore(saved, ['', 'work'], new Map([['', 'here']]))
  assert.equal(offline.stowed[0].machine, 'first')
  assert.deepEqual(open(offline, panes[0]).stowed, saved.stowed)
  const replaced = restore(offline, ['', 'work'], new Map([['work', 'second']]))
  assert.deepEqual(replaced.stowed, [])
  assert.deepEqual(restore(saved, ['']).stowed, [])
  assert.deepEqual(order(restore(layout, [''], new Map([['', 'other']]))), [null])
  const alias = restore(saved, ['', 'work', 'renamed'], new Map([['work', 'second'], ['renamed', 'first']]))
  assert.equal(alias.stowed[0].host, 'renamed')
  assert.equal(anchorKey(alias.stowed[0]), anchorKey(remote))
  const reused = open(alias, { ...remote, host: 'another' })
  assert.equal(reused.stowed.length, 0)
  assert.equal(reused.panes[reused.focused].host, 'renamed')
  assert.equal(open(reused, remote, true).panes.length, reused.panes.length)
})

test('a delayed welcome on a renamed host preserves visible and stowed slots without blocking local edits', () => {
  const remote = thread => ({ thread, host: 'old', machine: 'there', width: 452 })
  const fromDisk = { panes: [panes[0], remote('top')], focused: 1, stowed: [{ ...remote('bottom'), gap: 1 }] }
  const waiting = { hosts: ['', 'new'], identities: new Map([['', 'here']]), connecting: true }
  const ready = { ...waiting, connecting: false, identities: new Map([['', 'here'], ['new', 'there']]) }
  const projected = bindLayout(fromDisk, waiting)
  assert.strictEqual(projected.retained, fromDisk)
  assert.deepEqual(order(projected.visible), ['a'])
  assert.equal(projected.visible.stowed.length, 0)
  const after = bindLayout(projected.retained, ready)
  assert.deepEqual(order(after.visible), ['a', 'top'])
  assert.equal(after.visible.focused, 1)
  assert.equal(after.visible.stowed[0].host, 'new')
  assert.equal(after.visible.panes[1].width, 452)
  const edited = editLayout(projected.retained, waiting, state => open(state, panes[2]))
  assert.deepEqual(order(bindLayout(edited, waiting).visible), ['c'])
  const resumed = bindLayout(edited, ready).visible
  assert.deepEqual(order(resumed), ['c'])
  assert.deepEqual(resumed.stowed.map(p => [p.host, p.thread]), [['new', 'top'], ['new', 'bottom']])
  const different = bindLayout(fromDisk, { ...ready, identities: new Map([['', 'here'], ['new', 'other']]) })
  assert.deepEqual(order(different.retained), ['a'])
  assert.equal(different.retained.stowed.length, 0)
})

test('merging two aliases preserves the focused conversation even when it was the later duplicate', () => {
  const old = { host: 'alpha', machine: 'remote', thread: 'pair', width: 430 }
  const saved = { panes: [old, panes[0], { ...old, host: 'beta' }], focused: 2 }
  const linked = restore(saved, ['', 'alpha', 'beta'], new Map([['alpha', 'remote'], ['beta', 'remote']]))
  assert.deepEqual(order(linked), ['pair', 'a'])
  assert.equal(linked.focused, 0)
})

test('the known alias can change machines while another route to the original is still reconnecting', () => {
  const remote = { host: 'alpha', machine: 'remote', thread: 'pair', width: 430 }
  const saved = { panes: [panes[0], remote], focused: 1, stowed: [{ ...remote, thread: 'review', gap: 0 }] }
  const routes = { hosts: ['', 'alpha', 'beta'], identities: new Map([['', 'here'], ['alpha', 'different']]), connecting: true }
  const projected = bindLayout(saved, routes)
  assert.deepEqual(order(projected.visible), ['a'])
  assert.strictEqual(projected.retained, saved)
  routes.identities.set('beta', 'remote')
  const { visible } = bindLayout(projected.retained, { ...routes, connecting: false })
  assert.equal(visible.panes[1].host, 'beta')
  assert.equal(visible.stowed[0].host, 'beta')
  assert.equal(visible.focused, 1)
})
