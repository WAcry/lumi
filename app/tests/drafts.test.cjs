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
  store.online('remote', 'm1')
  const draft = await store.open('')
  const part = { kind: 'image', id: 'upload1', name: 'screen.png' }
  await draft.attach(Promise.resolve(part))
  await settle()
  assert.equal(errors.length, 1)
  assert.deepEqual(local.at(-1).value.parts, [part])
  offline = false
  store.online('other')
  assert.equal(remote.length, 0)
  store.online('remote', 'm1')
  await settle()
  store.online('remote', 'm1')
  assert.deepEqual(remote, [{ key: 'composer.uploads', value: { parts: [{ id: 'upload1', kind: 'image' }] } }])
  offline = true
  draft.remove(part.id)
  await settle()
  offline = false
  store.online('remote', 'm1')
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
  store.online('remote', 'm1')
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
  store.online('remote', 'm1')
  await settle()
  assert.deepEqual(writes, [{ thread: 'owner', version: 'first', parts: draft.data.parts }])
})

test('startup and the new pane share a draft and restore remote retention without a keystroke', async () => {
  const image = { kind: 'image', name: 'one.png', id: 'one' }
  const calls = []
  const store = draftStore({ async command(host, op, args) {
    calls.push([host, op, args])
    if (op === 'prefs.get') return { ...where, parts: [image], imageMachine: 'm1' }
  } }, assert.fail)
  store.online('remote', 'm1')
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

function journal() {
  const pending = new Map()
  return {
    restore() { return [...pending.values()].map(v => structuredClone(v)) },
    update(key, entry) {
      if (entry) pending.set(key, structuredClone(entry))
      else pending.delete(key)
    },
    async flush() {},
  }
}

test('a lost receipt and newer unsynced edits survive restart and never cross ledgers', async () => {
  const disk = journal()
  const writes = []
  const first = Promise.withResolvers()
  const fake = { command(host, op, args, write) {
    if (op === 'draft.get') return { version: 'base', parts: parts('old') }
    writes.push({ host, args, write })
    return writes.length === 1 ? first.promise : write.id
  } }
  const before = draftStore(fake, () => {}, disk)
  before.online('remote', 'original')
  const a = await before.open('remote', 'one')
  a.save(where, parts('first'))
  a.save(where, parts('discarded intermediate edit'))
  a.save(where, parts('last'))
  first.reject(Object.assign(new Error('timeout'), { uncertain: true }))
  await settle()
  assert.equal(await before.prepareClose(), undefined)
  assert.equal(writes.length, 1)
  assert.equal(disk.restore().length, 1)
  const after = draftStore(fake, assert.fail, disk)
  after.online('remote', 'different')
  await settle()
  assert.equal(writes.length, 1)
  assert.deepEqual((await after.open('remote', 'one')).data.parts, parts('old'))
  after.online('remote', 'original')
  const b = await after.open('remote', 'one')
  assert.deepEqual(b.data.parts, parts('last'))
  await settle()
  assert.deepEqual(writes[1], writes[0])
  assert.notEqual(writes[2].write.id, writes[0].write.id)
  assert.deepEqual(writes[2].args, { thread: 'one', version: writes[0].write.id, parts: parts('last') })
  assert.equal(disk.restore().length, 0)
  b.save(where, [], [])
  await settle()
  assert.equal(writes[3].args.version, writes[2].write.id)
  assert.equal(disk.restore().length, 0)
})

test('a clear queued behind a save replays even if the thread stays closed', async () => {
  const disk = journal()
  const log = []
  let offline = true
  const fake = { command(host, op, args, write) {
    if (op === 'draft.get') return { version: 'v0', parts: [] }
    log.push({ args, write })
    return offline ? new Promise(() => {}) : write.id
  } }
  const before = draftStore(fake, assert.fail, disk)
  before.online('remote', 'server')
  const draft = await before.open('remote', 'one')
  draft.save(where, parts('sent text'))
  draft.save(where, [], [])
  await before.prepareClose()
  offline = false
  const after = draftStore(fake, assert.fail, disk)
  after.online('remote', 'server')
  await settle()
  assert.deepEqual(log[1], log[0])
  assert.deepEqual(log[2].args, { thread: 'one', version: log[0].write.id, parts: [] })
  assert.equal(disk.restore().length, 0)
})

test('a new thread draft can be recovered without an online save and restores the image mirror', async () => {
  const disk = journal()
  const saves = []
  const bridge = { async command(host, op, args) {
    if (op === 'prefs.get') return null
    saves.push([host, args])
  } }
  const before = draftStore(bridge, assert.fail, disk)
  before.online('', 'home')
  before.online('remote', 'other')
  const editor = await before.open('')
  before.offline('')
  before.offline('remote')
  const image = { kind: 'image', name: 'ready.png', id: 'one' }
  await editor.attach(Promise.resolve(image), where)
  editor.save(where, parts('offline'))
  await before.prepareClose(() => editor.save(where, parts('last text')))
  assert.equal(saves.length, 0)
  const again = draftStore(bridge, assert.fail, disk)
  again.online('', 'home')
  again.online('remote', 'other')
  await settle()
  const draft = { ...where, parts: [...parts('last text'), image], imageMachine: 'other' }
  assert.deepEqual(saves, [
    ['', { key: 'composer.new', value: draft }],
    ['remote', { key: 'composer.uploads', value: { parts: [{ id: 'one', kind: 'image' }] } }],
  ])
  assert.equal(disk.restore().length, 0)
})

test('a failed reconnect cannot forget an unconfirmed save ahead of a clear', async () => {
  const disk = journal(), log = []
  let version = 'v0'
  const bridge = { async command(host, op, args, write) {
    if (op === 'draft.get') return { version, parts: [] }
    log.push({ args, write })
    if (log.length === 1) {
      version = write.id // committed, but its reply was lost
      throw Object.assign(Error('timeout'), { uncertain: true })
    }
    if (log.length === 2) throw Error('尚未连接')
    if (args.parts.length) return write.id
    if (args.version === version) version = ''
    return ''
  } }
  const before = draftStore(bridge, () => {}, disk)
  before.online('remote', 'server')
  const draft = await before.open('remote', 'one')
  draft.save(where, parts('sent'))
  draft.save(where, [], [])
  await settle()
  await before.prepareClose()
  const after = draftStore(bridge, () => {}, disk)
  after.online('remote', 'server')
  await settle()
  assert.equal(log.length, 2)
  assert.deepEqual(log[0], log[1])
  assert.equal(disk.restore().length, 1)
  after.online('remote', 'server')
  await settle()
  assert.deepEqual(log[0], log[2])
  assert.equal(log[3].args.version, log[0].write.id)
  assert.equal(version, '')
  assert.equal(disk.restore().length, 0)
})

test('a definite refusal on retry allows a corrected draft to replace the rejected write', async () => {
  const disk = journal(), writes = []
  const bridge = { async command(host, op, args, write) {
    if (op === 'draft.get') return { version: 'base', parts: [] }
    writes.push({ args, write })
    if (writes.length === 1) throw Object.assign(Error('timeout'), { uncertain: true })
    if (writes.length === 2) throw Object.assign(Error('too large'), { uncertain: false })
    return write.id
  } }
  const store = draftStore(bridge, () => {}, disk)
  store.online('remote', 'server')
  const editor = await store.open('remote', 'one')
  editor.save(where, parts('invalid'))
  editor.save(where, parts('corrected'))
  await settle()
  store.online('remote', 'server')
  await settle()
  assert.deepEqual(writes[0], writes[1])
  assert.deepEqual(writes[2].args, { thread: 'one', version: 'base', parts: parts('corrected') })
  assert.equal(disk.restore().length, 0)
})

test('removing the last remote image offline clears its reference on the right machine after restart', async () => {
  const disk = journal()
  const image = { kind: 'image', name: 'document.png', id: 'i1' }
  const remote = []
  let saved
  const bridge = { async command(host, op, args, write) {
    if (op === 'prefs.get') return saved
    if (host) remote.push({ host, args, write })
    else saved = args.value
  } }
  const before = draftStore(bridge, assert.fail, disk)
  before.online('', 'local')
  before.online('remote', 'original')
  const draft = await before.open('')
  await draft.attach(Promise.resolve(image), where)
  await settle()
  assert.equal(remote.length, 1)
  assert.equal(remote[0].write?.machine, 'original')
  assert.equal(saved.imageMachine, 'original')
  before.offline('remote')
  draft.remove(image.id)
  await settle()
  assert.deepEqual(saved.parts, [])
  assert.equal(await before.prepareClose(), undefined)
  assert.equal(disk.restore().length, 1)
  const after = draftStore(bridge, assert.fail, disk)
  after.online('remote', 'other')
  after.online('', 'local')
  await after.open('')
  await settle()
  assert.equal(remote.length, 1)
  after.online('renamed', 'original')
  await settle()
  assert.equal(remote[1].host, 'renamed')
  assert.equal(remote[1].write.machine, 'original')
  assert.deepEqual(remote[1].args, { key: 'composer.uploads', value: { parts: [] } })
  assert.equal(disk.restore().length, 0)
})

test('restored image references and unfinished uploads never switch to a replacement ledger', async () => {
  const disk = journal()
  const remote = []
  let saved
  const bridge = { async command(host, op, args, write) {
    if (op === 'prefs.get') return saved
    if (host) remote.push({ host, args, write })
    else saved = args.value
  } }
  const before = draftStore(bridge, assert.fail, disk)
  before.online('', 'local')
  before.online('remote', 'original')
  const draft = await before.open('')
  const upload = Promise.withResolvers()
  const attached = draft.attach(upload.promise, where)
  before.online('remote', 'wrong')
  upload.resolve({ kind: 'image', name: 'work.png', id: 'original-only' })
  await attached
  await settle()
  assert.equal(remote.length, 0)
  assert.equal(saved.imageMachine, 'original')
  const after = draftStore(bridge, assert.fail, disk)
  after.online('', 'local')
  after.online('remote', 'wrong')
  const copy = await after.open('')
  assert.equal(copy.data.imageMachine, 'original')
  await settle()
  assert.equal(remote.length, 0)
  after.online('remote', 'original')
  await settle()
  assert.equal(remote.length, 1)
  assert.equal(remote[0].write.machine, 'original')
  assert.deepEqual(remote[0].args.value.parts, [{ kind: 'image', id: 'original-only' }])
  assert.equal(disk.restore().length, 0)
})

test('close rechecks uploads started during a local disk write before releasing the window', async () => {
  const disk = journal(), writing = Promise.withResolvers(), uploaded = Promise.withResolvers()
  const stored = []
  let flushed = 0
  disk.flush = async () => { if (!flushed++) await writing.promise }
  const store = draftStore({ async command(host, op, args) {
    if (op === 'draft.get') return { version: '', parts: [] }
    stored.push(args)
    return 'v1'
  } }, assert.fail, disk)
  store.online('remote', 'original')
  const editor = await store.open('remote', 'one')
  let closed = false
  const close = store.prepareClose().then(reason => { closed = true; return reason })
  const attached = editor.attach(uploaded.promise)
  writing.resolve()
  await settle()
  const tooEarly = closed
  const image = { kind: 'image', name: 'late.png', id: 'late' }
  uploaded.resolve(image)
  await attached
  assert.equal(await close, undefined)
  assert.equal(tooEarly, false)
  assert.ok(flushed >= 2)
  assert.deepEqual(stored[0].parts, [image])
})
