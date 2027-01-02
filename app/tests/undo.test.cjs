const assert = require('node:assert/strict')
const { mock, test } = require('node:test')
const { setImmediate: settle } = require('node:timers/promises')
const { undoHistory } = require('../src/renderer/undo.ts')

mock.timers.enable({ apis: ['setTimeout'] })

// Daemons that check versions, and answer when the test lets them.
function setup(threads) {
  const index = new Map(Object.entries(threads).map(([id, t]) => [id, { id, machine: 'm', pinned: false, order: 0, archived: false, ...t }]))
  const failures = [], held = new Map()
  const history = undoHistory({
    find: ({ thread }) => index.get(thread),
    async command({ machine }, op, { items }) {
      assert.equal(op, 'thread.restoreTriage')
      const wait = held.get(machine)
      if (wait) await wait.promise
      const versions = {}
      for (const { thread, expected, ...to } of items) {
        const t = index.get(thread)
        assert.equal(t.machine, machine)
        if ((t.triageVersion ?? 0) !== expected) continue
        Object.assign(t, to, { triageVersion: expected + 1 })
        versions[thread] = t.triageVersion
      }
      return versions
    },
    fail: message => failures.push(message),
    changed() {},
  })
  // What the user does. The daemon acts at once, the receipt can come later.
  function edit(ids, to) {
    const targets = ids.map(id => ({ host: '', machine: index.get(id).machine, thread: id, expected: index.get(id).triageVersion ?? 0 }))
    const answer = []
    for (const id of ids) {
      const t = index.get(id), { archived, pinned, order, snoozedUntil = '' } = t
      if (Object.entries(to).every(([key, value]) => t[key] === value)) continue
      Object.assign(t, to, { triageVersion: (t.triageVersion ?? 0) + 1 })
      answer.push({ thread: id, expected: t.triageVersion, archived, pinned, order, snoozedUntil })
    }
    const receipt = Promise.withResolvers()
    void history.track(targets, () => ids.join(), receipt.promise)
    return (list = answer) => { receipt.resolve(list); return settle() }
  }
  async function undo(step) { history.undo(step); await settle() }
  return {
    history, failures, edit, undo, get: id => index.get(id), archived: () => [...index.values()].filter(t => t.archived).map(t => t.id).join(''),
    hold(machine) {
      const wait = Promise.withResolvers()
      held.set(machine, wait)
      return error => { held.delete(machine); if (error) wait.reject(error); else wait.resolve(); return settle() }
    },
  }
}
const archive = { archived: true }

test('a press means the last thing the user did, whichever receipt comes first', async () => {
  const { edit, undo, archived } = setup({ a: {}, b: {}, c: {} })
  await edit(['a'], archive)()
  const slow = edit(['b', 'c'], archive)
  await undo()
  assert.equal(archived(), 'abc')
  await slow()
  assert.equal(archived(), 'a')
  const first = edit(['b'], archive), second = edit(['c'], archive)
  await second()
  await first()
  await undo()
  assert.equal(archived(), 'ab')
})

test('steps of one conversation go back in turn, also when pressed in a row', async () => {
  const { edit, undo, get, failures, hold } = setup({ a: { order: 17, snoozedUntil: '2027-01-01T00:00:00Z' } })
  const start = { ...get('a') }
  await edit(['a'], { snoozedUntil: 'forever' })()
  await edit(['a'], { pinned: true, order: 3, snoozedUntil: '' })()
  await edit(['a'], archive)()
  const release = hold('m')
  for (let i = 0; i < 3; i++) await undo()
  assert.equal(get('a').triageVersion, 3)
  await release()
  await settle()
  assert.deepEqual(get('a'), { ...start, triageVersion: 6 })
  await undo()
  assert.deepEqual(failures, [])
})

test('a step whose receipt comes last still finds its place', async () => {
  const { edit, undo, get, failures } = setup({ a: {} })
  const late = edit(['a'], { snoozedUntil: 'forever' })
  await edit(['a'], { snoozedUntil: '2027-01-01T00:00:00Z' })()
  await undo()
  assert.equal(get('a').snoozedUntil, 'forever')
  await late()
  await undo()
  assert.equal(get('a').snoozedUntil, '')
  assert.deepEqual(failures, [])
})

test('only what has changed can be taken back, and what someone else has changed since stays', async () => {
  const { history, edit, undo, get, archived, failures } = setup({ a: {}, b: {}, c: {} })
  await edit(['c'], archive)()
  // Choosing the same again, or being turned down, is not a step.
  await edit(['a'], { archived: false })()
  await edit(['a'], { pinned: true })([])
  assert.equal(history.notice().label, 'c')
  await edit(['a', 'b'], archive)()
  get('a').triageVersion = 9
  await undo()
  assert.equal(archived(), 'ac')
  assert.match(failures.pop(), /^1 个会话未能撤销/)
  await undo()
  assert.equal(archived(), 'a')
  assert.deepEqual(failures, [])
})

test('the notice stays with the last action and takes back its own step', async () => {
  const { history, edit, undo, get, archived } = setup({ a: {}, b: {}, c: {} })
  await edit(['a'], archive)()
  const notice = history.notice()
  assert.ok(notice.valid())
  const pending = edit(['b'], archive)
  await undo(notice)
  assert.equal(archived(), 'b')
  assert.equal(history.notice(), undefined)
  await edit(['c'], archive)()
  await pending()
  assert.equal(history.notice().label, 'c')
  get('c').triageVersion = 2
  assert.equal(history.notice().valid(), false)
})

test('thirty steps stay, and one that fails pushes none of them out', async () => {
  const ids = Array.from({ length: 31 }, (_, i) => 't' + i)
  const { edit, undo, archived } = setup(Object.fromEntries(ids.map(id => [id, {}])))
  for (const id of ids.slice(0, 30)) await edit([id], archive)()
  await edit(['t30'], { pinned: true })([])
  for (let i = 0; i < 30; i++) await undo()
  assert.equal(archived(), '')
  for (const id of ids) await edit([id], archive)()
  for (let i = 0; i < 31; i++) await undo()
  assert.equal(archived(), 't0')
  // Nor does one whose failure is only known after the next one.
  for (const id of ids.slice(1, 30)) await edit([id], archive)()
  const fails = edit(['t30'], { pinned: true })
  await edit(['t30'], archive)()
  await fails([])
  for (let i = 0; i < 31; i++) await undo()
  assert.equal(archived(), 't0')
})

test('a machine that does not answer holds up only its own steps', async () => {
  const { edit, undo, archived, failures, hold } = setup({ a: { machine: 'far' }, b: {}, c: { machine: 'far' } })
  for (const id of ['b', 'c', 'a']) await edit([id], archive)()
  const release = hold('far')
  for (let i = 0; i < 3; i++) await undo()
  assert.equal(archived(), 'ac')
  await release(Object.assign(Error('timeout'), { uncertain: true }))
  await settle()
  assert.equal(archived(), 'a')
  assert.deepEqual(failures, ['连接中断，不确定是否已撤销，请核对列表'])
})

test('a batch across machines does not tie them together', async () => {
  const { edit, undo, archived, hold } = setup({ a: {}, b: {}, c: { machine: 'far' } })
  await edit(['a'], archive)()
  await edit(['b', 'c'], archive)()
  const release = hold('far')
  await undo()
  await undo()
  assert.equal(archived(), 'c')
  await release()
  assert.equal(archived(), '')
})
