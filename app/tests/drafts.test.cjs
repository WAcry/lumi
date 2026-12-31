const assert = require('node:assert/strict')
const { test } = require('node:test')
const { setImmediate: settle } = require('node:timers/promises')
const { draftStore } = require('../src/renderer/composer/drafts.ts')

const where = { host: 'remote', cwd: '/work', instance: 'test', settings: {} }
const parts = text => [{ kind: 'text', text }]

test('draft writes are ordered by the last confirmed version, including a pending clear', async () => {
  const first = Promise.withResolvers()
  const saves = []
  const store = draftStore({ command(host, op, args) {
    if (op === 'draft.get') return { version: 'base', parts: [] }
    saves.push(args)
    return saves.length === 1 ? first.promise : 'last'
  } }, assert.fail)
  const editor = await store.open('remote', 'owner')
  editor.save(where, parts('one'))
  editor.save(where, parts('two'))
  const reopened = await store.open('remote', 'owner')
  assert.equal(reopened, editor)
  reopened.save(where, parts('three'))
  assert.equal(saves.length, 1)
  first.resolve('first')
  await settle()
  assert.deepEqual(saves.map(s => [s.version, s.parts]), [['base', parts('one')], ['first', parts('three')]])
  reopened.save(where, [], [])
  assert.deepEqual(saves.at(-1), { thread: 'owner', version: 'last', parts: [] })
})

test('remote attachment retention retries on the matching connection even after leaving the draft', async () => {
  let offline = true
  const local = [], remote = [], errors = []
  const store = draftStore({ async command(host, op, args) {
    if (op === 'prefs.get') return { ...where, parts: [] }
    if (!host) { local.push(args); return }
    assert.equal(host, 'remote')
    if (offline) throw Error('disconnected')
    remote.push(args)
  } }, error => errors.push(error))
  const draft = await store.open('')
  const part = { kind: 'image', id: 'upload1', name: 'screen.png' }
  await draft.attach(Promise.resolve(part))
  await settle()
  assert.equal(errors.length, 1)
  assert.deepEqual(local.at(-1).value.parts, [part])
  offline = false
  store.online('other')
  assert.equal(remote.length, 0)
  store.online('remote')
  await settle()
  store.online('remote')
  assert.deepEqual(remote, [{ key: 'composer.uploads', value: { parts: [{ id: 'upload1', kind: 'image' }] } }])
  offline = true
  draft.remove(part.id)
  await settle()
  offline = false
  store.online('remote')
  await settle()
  assert.deepEqual(remote.at(-1).value.parts, [])
})

test('an offline text edit and multiple delayed image uploads retain the newest draft until saved', async () => {
  const errors = [], writes = []
  let offline = true
  const store = draftStore({ async command(host, op, args) {
    if (op === 'draft.get') return { version: 'first', parts: parts('old') }
    if (offline) throw Error('disconnected')
    writes.push(args)
    return 'next'
  } }, e => errors.push(e))
  const draft = await store.open('remote', 'owner')
  const image = Promise.withResolvers()
  const pending = draft.attach(image.promise)
  const first = { kind: 'image', id: 'A', name: 'one.png' }
  const second = { kind: 'image', id: 'B', name: 'two.png' }
  await draft.attach(Promise.resolve(first))
  draft.save(where, parts('edited'))
  image.resolve(second)
  await pending
  await settle()
  assert.ok(errors.length)
  assert.equal(await store.open('remote', 'owner'), draft)
  assert.equal(draft.snapshot().uploads, 0)
  assert.deepEqual(draft.data.parts, [...parts('edited'), first, second])
  offline = false
  store.online('remote')
  await settle()
  assert.deepEqual(writes, [{ thread: 'owner', version: 'first', parts: draft.data.parts }])
})

test('startup and the new pane share a draft and restore remote retention without a keystroke', async () => {
  const image = { kind: 'image', name: 'one.png', id: 'one' }
  const calls = []
  const store = draftStore({ async command(host, op, args) {
    calls.push([host, op, args])
    if (op === 'prefs.get') return { ...where, parts: [image] }
  } }, assert.fail)
  const [bar, editor] = await Promise.all([store.open(''), store.open('')])
  assert.equal(editor, bar)
  assert.deepEqual(calls, [
    ['', 'prefs.get', { key: 'composer.new' }],
    ['remote', 'prefs.put', { key: 'composer.uploads', value: { parts: [{ id: 'one', kind: 'image' }] } }],
  ])
  assert.equal(await store.open(''), editor)
})

test('an image-only draft keeps the working directory and instance chosen when attaching', async () => {
  const writes = []
  const store = draftStore({ async command(host, op, args) {
    if (op === 'prefs.get') return null
    writes.push(args.value)
  } }, assert.fail)
  const editor = await store.open('')
  const destination = { ...where, host: '' }
  const image = { kind: 'image', name: 'one.png', id: 'one' }
  await editor.attach(Promise.resolve(image), destination)
  assert.deepEqual(writes, [{ ...destination, parts: [image] }])
})
