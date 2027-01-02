const assert = require('node:assert/strict')
const { mock, test } = require('node:test')
const { setImmediate: settle } = require('node:timers/promises')
const { undoHistory } = require('../src/renderer/undo.ts')

mock.timers.enable({ apis: ['setTimeout'] })

// A daemon that checks versions, and answers when the test lets it.
function setup(threads) {
  const index = new Map(Object.entries(threads).map(([id, t]) => [id, { id, pinned: false, order: 0, archived: false, ...t }]))
  const failures = [], held = []
  let hold = false
  const history = undoHistory({
    find: ({ thread }) => index.get(thread),
    async command(target, op, { items }) {
      assert.equal(op, 'thread.restoreTriage')
      if (hold) await new Promise(resolve => held.push(resolve))
      const versions = {}
      for (const { thread, expected, ...to } of items) {
        const t = index.get(thread)
        if ((t.triageVersion ?? 0) !== expected) continue
        Object.assign(t, to, { triageVersion: expected + 1 })
        versions[thread] = t.triageVersion
      }
      return versions
    },
    fail: message => failures.push(message),
    changed() {},
  })
  const ref = thread => ({ host: '', machine: 'm', thread, expected: index.get(thread).triageVersion ?? 0 })
  // What the user does, with a receipt that can come later.
  function edit(ids, to) {
    const receipt = Promise.withResolvers()
    const targets = ids.map(ref)
    void history.track(targets, () => ids.join(), receipt.promise)
    return () => {
      receipt.resolve(targets.map(({ thread, expected }) => {
        const t = index.get(thread)
        if ((t.triageVersion ?? 0) !== expected) return
        if (Object.entries(to).some(([key, value]) => t[key] !== value)) Object.assign(t, to, { triageVersion: expected + 1 })
        return t.triageVersion ?? 0
      }))
      return settle()
    }
  }
  return {
    history, failures, edit, get: id => index.get(id),
    hold() { hold = true }, release() { hold = false; held.splice(0).forEach(resolve => resolve()); return settle() },
  }
}

test('a press means the last thing the user did, whichever receipt comes first', async () => {
  const { history, edit, get } = setup({ a: {}, b: {}, c: {} })
  await edit(['a'], { archived: true })()
  const slow = edit(['b', 'c'], { archived: true })
  history.undo()
  await settle()
  assert.ok(get('a').archived)
  await slow()
  assert.deepEqual(['a', 'b', 'c'].map(id => get(id).archived), [true, false, false])
  const first = edit(['b'], { archived: true }), second = edit(['c'], { archived: true })
  await second()
  await first()
  history.undo()
  await settle()
  assert.deepEqual(['a', 'b', 'c'].map(id => get(id).archived), [true, true, false])
})

test('steps of one conversation go back in turn, also when pressed in a row', async () => {
  const { history, edit, get, failures, hold, release } = setup({ a: { order: 17, snoozedUntil: '2027-01-01T00:00:00Z' } })
  const start = { ...get('a') }
  await edit(['a'], { snoozedUntil: 'forever' })()
  await edit(['a'], { pinned: true, order: 3, snoozedUntil: '' })()
  await edit(['a'], { archived: true })()
  hold()
  for (let i = 0; i < 3; i++) history.undo()
  await settle()
  await release()
  await settle()
  assert.deepEqual({ ...get('a'), triageVersion: 6 }, { ...start, triageVersion: 6 })
  assert.equal(get('a').triageVersion, 6)
  history.undo()
  await settle()
  assert.deepEqual(failures, [])
})

test('only what has changed can be taken back, and what someone else has changed since stays', async () => {
  const { history, edit, get, failures } = setup({ a: {}, b: {}, c: {} })
  await edit(['c'], { archived: true })()
  // Choosing the same again, or being turned down, is not a step.
  await edit(['a'], { archived: false })()
  const late = edit(['a'], { pinned: true })
  Object.assign(get('a'), { snoozedUntil: 'forever', triageVersion: 1 })
  await late()
  assert.equal(history.notice().label, 'c')
  await edit(['a', 'b'], { archived: true })()
  Object.assign(get('a'), { triageVersion: 9 })
  history.undo()
  await settle()
  assert.deepEqual([get('a').archived, get('b').archived], [true, false])
  assert.match(failures.pop(), /^1 个会话未能撤销/)
  history.undo()
  await settle()
  assert.equal(get('c').archived, false)
  assert.deepEqual(failures, [])
})

test('the notice takes back its own step, and disappears once that is out of date', async () => {
  const { history, edit, get } = setup({ a: {}, b: {} })
  await edit(['a'], { archived: true })()
  const notice = history.notice()
  assert.ok(notice.valid())
  const pending = edit(['b'], { archived: true })
  history.undo(notice)
  await settle()
  assert.deepEqual([get('a').archived, get('b').archived], [false, false])
  assert.equal(history.notice(), undefined)
  await pending()
  assert.ok(get('b').archived)
  Object.assign(get('b'), { triageVersion: 2 })
  assert.equal(history.notice().valid(), false)
})
