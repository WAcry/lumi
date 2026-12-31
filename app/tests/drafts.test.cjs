const assert = require('node:assert/strict')
const { test } = require('node:test')
const { setImmediate: settle } = require('node:timers/promises')
const { draftStore, destinationIndex } = require('../src/renderer/composer/drafts.ts')

const where = { host: 'remote', machine: 'm1', cwd: '/work', instance: 'test', settings: {} }
const parts = text => [{ kind: 'text', text }]

test('draft writes are ordered by the last confirmed version, including a pending clear', async () => {
  const first = Promise.withResolvers()
  const saves = []
  const store = draftStore({ command(host, op, args) {
    if (op === 'draft.get') return { version: 'base', parts: [] }
    saves.push(args)
    return saves.length === 1 ? first.promise : 'last'
  } }, assert.fail)
  store.online('remote', 'm1')
  const editor = await store.open('remote', 'owner')
  editor.save(editor.data, parts('one'))
  editor.save(editor.data, parts('two'))
  const reopened = await store.open('remote', 'owner')
  assert.equal(reopened, editor)
  reopened.save(reopened.data, parts('three'))
  assert.equal(saves.length, 1)
  first.resolve('first')
  await settle()
  assert.deepEqual(saves.map(s => [s.version, s.parts]), [['base', parts('one')], ['first', parts('three')]])
  reopened.save(reopened.data, [], [])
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
  store.online('', 'local')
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
  draft.save(draft.data, parts('edited'))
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
    if (op === 'prefs.get') return { ...where, parts: [image] }
  } }, assert.fail)
  store.online('remote', 'm1')
  store.online('', 'local')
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
  store.online('', 'local')
  const editor = await store.open('')
  const destination = { ...where, host: '', machine: 'local' }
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
  a.save(a.data, parts('first'))
  a.save(a.data, parts('discarded intermediate edit'))
  a.save(a.data, parts('last'))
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
  b.save(b.data, [], [])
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
  draft.save(draft.data, parts('sent text'))
  draft.save(draft.data, [], [])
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
  const destination = { ...where, machine: 'other' }
  await editor.attach(Promise.resolve(image), destination)
  editor.save(destination, parts('offline'))
  await before.prepareClose(() => editor.save(destination, parts('last text')))
  assert.equal(saves.length, 0)
  const again = draftStore(bridge, assert.fail, disk)
  again.online('', 'home')
  again.online('remote', 'other')
  await settle()
  const draft = { ...destination, parts: [...parts('last text'), image] }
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
  draft.save(draft.data, parts('sent'))
  draft.save(draft.data, [], [])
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
  editor.save(editor.data, parts('invalid'))
  editor.save(editor.data, parts('corrected'))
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
  await draft.attach(Promise.resolve(image), { ...where, machine: 'original' })
  await settle()
  assert.equal(remote.length, 1)
  assert.equal(remote[0].write?.machine, 'original')
  assert.equal(saved.machine, 'original')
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
  const attached = draft.attach(upload.promise, { ...where, machine: 'original' })
  before.online('remote', 'wrong')
  upload.resolve({ kind: 'image', name: 'work.png', id: 'original-only' })
  await attached
  await settle()
  assert.equal(remote.length, 0)
  assert.equal(saved.machine, 'original')
  const after = draftStore(bridge, assert.fail, disk)
  after.online('', 'local')
  after.online('remote', 'wrong')
  const copy = await after.open('')
  assert.equal(copy.data.machine, 'original')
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

test('offline thread edits follow a renamed host by ledger and never revive the old version', async () => {
  const disk = journal(), written = []
  let saved = { version: 'base', parts: parts('old') }
  const bridge = { async command(host, op, args, target) {
    if (op === 'draft.get') return saved
    written.push([host, target.machine, args.version, args.parts])
    saved = { parts: args.parts, version: target.id }
    return target.id
  } }
  const store = draftStore(bridge, assert.fail, disk)
  store.online('remote', 'original')
  const draft = await store.open('remote', 'one')
  store.offline('remote')
  draft.save(draft.data, parts('latest'))
  await store.prepareClose()
  const after = draftStore(bridge, assert.fail, disk)
  after.online('remote', 'different')
  assert.deepEqual(written, [])
  after.online('new-name', 'original')
  const reopened = await after.open('new-name', 'one')
  assert.deepEqual(reopened.data.parts, parts('latest'))
  await settle()
  assert.deepEqual(written, [['new-name', 'original', 'base', parts('latest')]])
  assert.equal(disk.restore().length, 0)
  assert.deepEqual((await after.open('new-name', 'one')).data.parts, parts('latest'))
})

test('a new route that comes online during an uncertain write retries once with the original ticket', async () => {
  const disk = journal(), calls = [], slow = Promise.withResolvers()
  const store = draftStore({ async command(host, op, args, target) {
    if (op === 'prefs.get') return null
    if (!host) return true
    calls.push({ host, args, target })
    if (calls.length === 1) return slow.promise
    return true
  } }, () => {}, disk)
  store.online('', 'local')
  store.online('remote', 'original')
  const draft = await store.open('')
  await draft.attach(Promise.resolve({ kind: 'image', id: 'i1', name: 'one.png' }), { ...where, machine: 'original' })
  store.offline('remote')
  store.online('new-name', 'original')
  store.online('new-name', 'original')
  assert.equal(calls.length, 1)
  slow.reject(Object.assign(Error('disconnected'), { uncertain: true }))
  await settle()
  assert.deepEqual(calls, [calls[0], { ...calls[0], host: 'new-name' }])
  assert.equal(disk.restore().length, 0)
})

test('close remembers an upload that fails while the journal is still flushing', async () => {
  const disk = journal(), writing = Promise.withResolvers()
  disk.flush = () => writing.promise
  const store = draftStore({ async command() { return null } }, assert.fail, disk)
  store.online('', 'local')
  const draft = await store.open('')
  const close = store.prepareClose()
  await assert.rejects(draft.attach(Promise.reject(Error('offline'))), /offline/)
  writing.resolve()
  assert.match(await close, /图片/)
  assert.equal(await store.prepareClose(), undefined)
})

test('removing an attachment leaves text and settings bound to their original machine', async () => {
  const stored = []
  const store = draftStore({ async command(host, op, args) {
    if (op === 'prefs.get') return null
    if (!host) stored.push(args.value)
  } }, assert.fail)
  store.online('', 'local')
  store.online('remote', 'original')
  const draft = await store.open('')
  const target = { ...where, machine: 'original', settings: { permission: 'full' } }
  draft.save(target, parts('private'))
  const image = { kind: 'image', id: 'here', name: 'a.png' }
  await draft.attach(Promise.resolve(image), target)
  store.online('remote', 'other')
  draft.remove(image.id)
  await settle()
  assert.deepEqual(stored.at(-1), { ...target, parts: parts('private') })
  const machine = (host, id) => ({ host, connection: { state: 'online', machine: { id } } })
  const replacement = machine('remote', 'other'), original = machine('renamed', 'original')
  assert.equal(destinationIndex([replacement], { ...target, machine: undefined }), undefined)
  assert.equal(destinationIndex([replacement], draft.data), undefined)
  assert.equal(destinationIndex([replacement, original], draft.data), original)
})

test('editing a thread over two offline aliases durably preserves both versions', async () => {
  const disk = journal(), versions = new Map([['base', parts('before')]])
  const bridge = { async command(host, op, args, target) {
    if (op === 'draft.get') {
      const [version, data] = [...versions].at(-1)
      return { version, parts: data }
    }
    assert.equal(target.machine, 'original')
    assert.equal(args.version, 'base')
    versions.delete(args.version)
    if (args.parts.length) versions.set(target.id, args.parts)
    return target.id
  } }
  const store = draftStore(bridge, assert.fail, disk)
  store.online('first', 'original')
  store.online('second', 'original')
  const a = await store.open('first', 'thread')
  const b = await store.open('second', 'thread')
  store.offline('first')
  store.offline('second')
  a.save(a.data, parts('first text'))
  b.save(b.data, parts('second text'))
  assert.equal(await store.prepareClose(), undefined)
  assert.equal(disk.restore().length, 2)
  const restored = draftStore(bridge, assert.fail, disk)
  restored.online('new-name', 'original')
  await settle()
  assert.deepEqual([...versions.values()].map(v => v[0].text).sort(), ['first text', 'second text'])
  assert.equal(disk.restore().length, 0)
})

test('an already connected alias takes over a write when its original route is removed', async () => {
  const disk = journal(), calls = [], slow = Promise.withResolvers()
  const store = draftStore({ async command(host, op, args, target) {
    if (op === 'draft.get') return { version: 'base', parts: [] }
    calls.push({ host, args, target })
    if (calls.length === 1) return slow.promise
    return target.id
  } }, () => {}, disk)
  store.online('a', 'original')
  store.online('b', 'original')
  const draft = await store.open('a', 'one')
  draft.save(draft.data, parts('last'))
  store.offline('a')
  slow.reject(Object.assign(Error('alias removed'), { uncertain: true }))
  await settle()
  assert.deepEqual(calls, [calls[0], { ...calls[0], host: 'b' }])
  assert.equal(disk.restore().length, 0)
})

test('opening a renamed route reads the latest edit behind the unconfirmed version', async () => {
  const disk = journal(), slow = Promise.withResolvers()
  let saved = { version: 'old', parts: parts('initial') }
  const bridge = { async command(host, op, args, target) {
    if (op === 'draft.get') return saved
    if (host === 'before') return new Promise(() => {})
    if (args.version === 'old') await slow.promise
    saved = { version: target.id, parts: args.parts }
    return target.id
  } }
  const store = draftStore(bridge, assert.fail, disk)
  store.online('before', 'server')
  const draft = await store.open('before', 'one')
  draft.save(draft.data, parts('sent'))
  draft.save(draft.data, parts('latest'))
  await store.prepareClose()
  const restored = draftStore(bridge, assert.fail, disk)
  restored.online('after', 'server')
  const opening = restored.open('after', 'one')
  await settle()
  slow.resolve()
  const reopened = await opening
  assert.deepEqual(reopened.data.parts, parts('latest'))
  assert.equal(reopened.data.host, 'after')
  assert.equal(disk.restore().length, 0)
})

test('the general draft and two projects on the same SSH host retain separate text and image references offline', async () => {
  const disk = journal(), prefs = new Map()
  const bridge = { async command(host, op, args, options) {
    const id = options.machine + '/' + args.key
    if (op === 'prefs.get') return prefs.get(id) ?? null
    assert.equal(op, 'prefs.put')
    prefs.set(id, args.value)
  } }
  const start = alias => {
    const store = draftStore(bridge, assert.fail, disk)
    store.online('', 'local')
    store.online(alias, 'm1')
    return store
  }
  const intent = id => ({ id, machine: 'm1', host: 'remote', cwd: '/' + id, name: id })
  const before = start('remote')
  const base = await before.open('')
  base.save({ ...base.data, settings: { permission: 'full' } }, parts('keep'))
  const a = await before.open('', undefined, intent('one'))
  const b = await before.open('', undefined, intent('two'))
  assert.equal(a.data.settings.permission, 'ask')
  assert.equal(a.data.cwd, '/one')
  assert.equal(b.data.cwd, '/two')
  await base.saved()
  before.offline('')
  before.offline('remote')
  for (const [editor, id] of [[a, 'one'], [b, 'two']]) {
    editor.save(editor.data, parts(id))
    await editor.attach(Promise.resolve({ kind: 'image', id, name: id + '.png' }))
  }
  assert.equal(await before.prepareClose(), undefined)
  const after = start('new-alias')
  await settle()
  const restored = await after.open('', undefined, intent('two'))
  assert.equal(restored.data.parts[0].text, 'two')
  restored.remove('two')
  await restored.saved()
  assert.deepEqual(prefs.get('m1/composer.uploads:two').parts, [])
  assert.deepEqual(prefs.get('m1/composer.uploads:one').parts, [{ kind: 'image', id: 'one' }])
  assert.equal((await after.open('', undefined, intent('one'))).data.parts[0].text, 'one')
  assert.deepEqual((await after.open('')).data.parts, parts('keep'))
})


test('a pending send follows a remounted editor without resending or clearing fresh typing', async () => {
  const accepted = Promise.withResolvers(), calls = []
  const store = draftStore({ async command(host, op, args, target) {
    if (op === 'draft.get') return { version: 'base', parts: parts('initial') }
    calls.push(args.parts)
    return target.id
  } }, assert.fail)
  store.online('first', 'original')
  store.online('second', 'original')
  const draft = await store.open('first', 'thread')
  const unmount = draft.bind({ clear: assert.fail, error: assert.fail, flush() {} })
  const sent = draft.submit(draft.data, () => accepted.promise)
  unmount()
  const remounted = await store.open('second', 'thread')
  assert.equal(remounted.snapshot().sending, true)
  await remounted.submit(remounted.data, assert.fail)
  const unbind = remounted.bind({
    flush() { remounted.save(remounted.data, parts('latest unsaved edit')) }, clear: assert.fail, error: assert.fail,
  })
  accepted.resolve('receipt')
  assert.equal(await sent, 'receipt')
  assert.equal(remounted.snapshot().sending, false)
  assert.deepEqual(calls, [parts('latest unsaved edit')])
  unbind()
  const submitted = remounted.data
  await remounted.submit(submitted, async () => 'sent')
  assert.deepEqual(calls.at(-1), [])
  assert.deepEqual(remounted.data.parts, [])
})

test('close waits for the outstanding send and journals its clear before exiting', async () => {
  const disk = journal(), sent = Promise.withResolvers(), slowSave = Promise.withResolvers()
  const store = draftStore({ command(host, op) {
    if (op === 'draft.get') return { version: 'base', parts: parts('in flight') }
    return slowSave.promise
  } }, assert.fail, disk)
  store.online('first', 'original')
  const draft = await store.open('first', 'thread')
  const pending = draft.submit(draft.data, () => sent.promise)
  let ready = false
  const close = store.prepareClose().then(reason => { ready = true; return reason })
  await settle()
  assert.equal(ready, false)
  sent.resolve('accepted')
  assert.equal(await pending, 'accepted')
  assert.equal(await close, undefined)
  assert.deepEqual(disk.restore()[0].queue.current.value.parts, [])
  slowSave.resolve('receipt')
  await draft.saved()
  assert.equal(disk.restore().length, 0)
})
