const assert = require('node:assert/strict')
const { test } = require('node:test')
const { PassThrough } = require('node:stream')
const { readFileSync, mkdtempDisposableSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { profileID } = require('../dist/main/preferences')
const { Client, Unconfirmed } = require('../dist/main/client')
const { frame, control, Decoder } = require('../dist/main/frames')
const { hosts, sshArgs, pipeName, attach } = require('../dist/main/transport')

test('arbitrary splits, coalesced frames, blob channel and length limit', () => {
  const binary = frame(0xffffffff, Buffer.from([0, 0xff]))
  assert.equal(binary.toString('hex'), '00000006ffffffff00ff')
  const bytes = Buffer.concat([control({ title: '完成' }), frame(0xffffffff, Buffer.alloc(0)), binary])
  for (let chunk = 1; chunk <= bytes.length; chunk++) {
    const decoder = new Decoder(), frames = []
    for (let i = 0; i < bytes.length; i += chunk) {
      decoder.push(bytes.subarray(i, i + chunk), (ch, data) => frames.push([ch, data]))
    }
    assert.deepEqual(frames, [[0, Buffer.from('{"title":"完成"}')], [0xffffffff, Buffer.alloc(0)], [0xffffffff, Buffer.from([0, 255])]])
  }
  assert.equal(frame(0, Buffer.alloc(1048572)).length, 1048580)
  assert.throws(() => frame(0xffffffff, Buffer.alloc(1048573)), /1 MiB/)
  for (const n of [0, 3, 1048577]) {
    const bad = Buffer.alloc(4)
    bad.writeUInt32BE(n)
    assert.throws(() => new Decoder().push(bad, () => {}), /length/)
  }
})

test('pipe suffix, host list, SSH flags and exact Go release selection', () => {
  const name = String.raw`\\.\pipe\lumid-Alice`
  const path = String.raw`C:\Users\Alice\.lumi`
  assert.equal(pipeName(path.toUpperCase(), 'DOMAIN\\Alice', path), name)
  assert.equal(pipeName('D:\\Work', 'Alice', path),
    name + '-' + require('node:crypto').createHash('sha256').update('d:\\work').digest('hex').slice(0, 16))
  assert.deepEqual(hosts(['', 'box', 'ssh://lumi@127.0.0.1:2222', 'box', '-bad']), ['', 'box', 'ssh://lumi@127.0.0.1:2222'])
  assert.throws(() => sshArgs('-bad'))
  const go = readFileSync('../internal/remote/remote.go', 'utf8').replaceAll('\r\n', '\n')
  const bin = go.match(/const binDir = `([^`]+)`/)[1]
  const latest = go.match(/const latest = `([^`]+)` \+ binDir \+ `([^`]+)`/).slice(1).join(bin)
  const version = readFileSync('../internal/proto/frame.go', 'utf8').match(/const Version = "([^"]+)"/)[1]
  assert.equal(attach, 'v=$(' + latest + ')\nexec ' + bin + '/"${v:-' + version + '}/lumid" attach')
  assert.deepEqual(sshArgs('alias'), [
    '-T', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', 'alias', attach,
  ])
})

test('the preference device follows the desktop profile across restarts', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'lumi-profile-'))
  t.after(() => dir.remove())
  const main = profileID(dir.path)
  assert.equal(profileID(dir.path), main)
  assert.notEqual(profileID(join(dir.path, 'other')), main)
})

function harness(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const updates = [], sent = []
  let input, attempts = 0
  const client = new Client(() => {
    attempts++
    input = new PassThrough()
    const output = new PassThrough()
    const decoder = new Decoder()
    output.on('data', bytes => decoder.push(bytes, (ch, data) => sent.push(ch ? [ch, data] : JSON.parse(data))))
    return { input, output, close() { input.destroy(); output.destroy() } }
  }, m => updates.push(m), 'my-profile')
  t.after(() => client.close())
  const receive = packet => input.write(control(packet))
  const welcome = (id = 'm1') => receive({ t: 'welcome', machine: { id }, protocol: 3 })
  const drop = () => input.emit('error', new Error('test disconnect'))
  client.subscribe('index')
  client.start()
  const version = Number(readFileSync('../internal/proto/frame.go', 'utf8').match(/const protocolVersion = (\d+)/)[1])
  assert.deepEqual(sent[0].protocol, [version, version])
  assert.equal(sent[0].t, 'hello')
  assert.equal(sent[0].device, 'my-profile')
  return { client, sent, updates, receive, welcome, drop, attempts: () => attempts }
}

test('an incompatible daemon cannot receive commands using the new draft format', t => {
  const { sent, receive, updates } = harness(t)
  receive({ t: 'error', error: { code: 'protocol', message: 'no common protocol' } })
  assert.equal(updates.at(-1).state, 'reconnecting')
  assert.match(updates.at(-1).error, /协议版本不匹配/)
  assert.equal(sent.length, 1)
})

test('welcome, heartbeat, 30s frame deadline and exponential reconnect', t => {
  const { updates, sent, receive, welcome, attempts } = harness(t)
  welcome()
  assert.deepEqual(sent.at(-1), { t: 'sub', topic: 'index', gen: 1 })
  const { timers } = t.mock
  timers.tick(29000)
  receive({ t: 'ping' })
  assert.equal(sent.at(-1).t, 'pong')
  timers.tick(29999)
  assert.equal(updates.at(-1).state, 'online')
  timers.tick(1)
  assert.equal(updates.at(-1).state, 'reconnecting')
  timers.tick(250)
  assert.equal(attempts(), 2)
  receive({ t: 'welcome', protocol: 99 })
  timers.tick(499)
  assert.equal(attempts(), 2)
  timers.tick(1)
  assert.equal(attempts(), 3)
})

test('retry same command and cursor after disconnect, discard incomplete pages', async t => {
  const { client, updates, sent, receive, welcome, drop } = harness(t)
  welcome()
  const page = { t: 'snapshot', topic: 'index', gen: 1, seq: 7, more: true, data: { threads: [{ id: 'a' }], inbox: [] } }
  receive(page)
  assert.equal(updates.at(-1).state, 'online')
  receive({ ...page, more: false, data: { threads: [{ id: 'b' }], inbox: [{ thread: 'a' }] } })
  assert.deepEqual(updates.at(-1).data, { threads: [{ id: 'a' }, { id: 'b' }], inbox: [{ thread: 'a' }] })
  receive({ t: 'ev', topic: 'index', gen: 1, seq: 8, ev: { id: 'a' } })
  receive({ ...page, seq: 31 })
  const result = client.command('request.resolve', { request: 'a/q', resolution: { allow: true } })
  const cmd = sent.at(-1)
  assert.equal(cmd.t, 'cmd')
  assert.ok(cmd.id)
  drop()
  t.mock.timers.tick(250)
  welcome()
  assert.deepEqual(sent.slice(-2), [{ t: 'sub', topic: 'index', since: 8, gen: 2 }, cmd])
  receive({ t: 'res', id: cmd.id, ok: true, result: true })
  assert.equal(await result, true)
  receive({ t: 'ev', topic: 'index', gen: 2, seq: 10, ev: { id: 'a' } })
  assert.equal(updates.at(-1).t, 'reset')
  assert.deepEqual(sent.at(-1), { t: 'sub', topic: 'index', gen: 3 })
  const failed = client.command('thread.archive', {})
  receive({ t: 'res', id: sent.at(-1).id, ok: false, error: { message: 'denied' } })
  await assert.rejects(failed, /denied/)
  const stale = client.command('thread.stop', {})
  drop()
  t.mock.timers.tick(250)
  welcome('different')
  await assert.rejects(stale, /目标 Lumi 已重置或更换，原操作的结果未知/)
  assert.deepEqual(sent.at(-1), { t: 'sub', topic: 'index', gen: 4 })
})

test('resubscribe ignores old pages and live frames even when the seq ranges overlap', t => {
  const { client, updates, sent, receive, welcome } = harness(t)
  welcome()
  const topic = 'thread/a'
  client.subscribe(topic, 500)
  const old = sent.at(-1).gen
  client.unsubscribe(topic)
  client.subscribe(topic, 500)
  const { gen } = sent.at(-1)
  assert.ok(gen > old)
  const events = Array.from({ length: 500 }, (_, i) => ({ kind: 'message', item: String(501 + i) }))
  const first = { t: 'snapshot', topic, first: 501, seq: 750, more: true, data: events.slice(0, 250) }
  const last = { t: 'snapshot', topic, first: 751, seq: 1000, data: events.slice(250) }
  const start = updates.length
  receive(first)
  receive({ t: 'error', topic, error: { message: 'untagged' } })
  receive({ ...first, gen: old })
  receive({ ...first, gen })
  receive({ ...last, gen })
  receive({ ...last, gen: old })
  receive({ t: 'ev', topic, gen: old, seq: 1001, ev: { kind: 'notice' } })
  receive({ t: 'delta', topic, gen: old, item: 'a', off: 0, text: 'old' })
  receive({ t: 'reset', topic, gen: old })
  receive({ t: 'error', topic, gen: old, error: { message: 'stale' } })
  assert.equal(updates.length, start + 1)
  const snapshot = updates[start]
  assert.equal(snapshot.t, 'snapshot')
  assert.equal(snapshot.first, 501)
  assert.equal(snapshot.seq, 1000)
  assert.deepEqual(snapshot.data, events)
  receive({ t: 'ev', topic, gen, seq: 1001, ev: { kind: 'input' } })
  assert.equal(updates.at(-1).ev.kind, 'input')
})

test('pending input is scoped to the active thread subscription and never advances its cursor', t => {
  const { client, updates, sent, receive, welcome, drop } = harness(t)
  const topic = 'thread/a'
  client.subscribe(topic, 500)
  welcome()
  const { gen } = sent.at(-1)
  assert.equal(sent.at(-1).includePending, true)
  const input = { t: 'pending', topic, gen, seq: 0, data: { id: 'msg_1', text: '检查' } }
  receive(input)
  assert.equal(updates.at(-1).state, 'online')
  receive({ t: 'snapshot', topic, gen, first: 91, seq: 91, data: [{ kind: 'ready' }] })
  receive(input)
  assert.deepEqual(updates.at(-1), input)
  drop()
  t.mock.timers.tick(250)
  welcome()
  const resumed = sent.at(-1)
  assert.deepEqual(resumed, { t: 'sub', topic, gen: gen + 2, since: 91, tail: 500, includePending: true })
  receive({ ...input, gen: resumed.gen, data: null })
  receive(input)
  assert.equal(updates.at(-1).data, null)
  receive({ t: 'ev', topic, gen: resumed.gen, seq: 92, ev: { kind: 'input' } })
  assert.equal(updates.at(-1).seq, 92)
})

test('thread pages, UTF-8 byte offsets, duplicates, final message, gaps and server reset', t => {
  const { client, updates, sent, receive, welcome } = harness(t)
  const topic = 'thread/a'
  client.subscribe(topic)
  welcome()
  const { gen } = sent.at(-1)
  receive({ t: 'snapshot', topic, gen, more: true, seq: 1, data: [{ kind: 'ready' }] })
  receive({ t: 'snapshot', topic, gen, seq: 2, turn: 1, data: [{ kind: 'input' }] })
  assert.deepEqual(updates.at(-1).data.map(x => x.kind), ['ready', 'input'])
  assert.equal(updates.at(-1).turn, 1)
  const delta = { t: 'delta', topic, gen, item: 'text', off: 0, text: '测' }
  receive(delta)
  receive(delta)
  receive({ ...delta, off: 3, text: '试' })
  assert.deepEqual(updates.filter(u => u.t === 'delta').map(u => u.text), ['测', '试'])
  receive({ t: 'ev', topic, gen, seq: 3, ev: { kind: 'message', item: 'text' } })
  receive(delta)
  assert.equal(updates.at(-1).t, 'delta')
  receive({ ...delta, off: 8 })
  assert.deepEqual(updates.at(-1), { t: 'reset', topic })
  assert.deepEqual(sent.at(-1), { t: 'sub', topic, gen: 3, includePending: true })
  receive({ t: 'reset', topic: 'index', gen: 1 })
  assert.deepEqual(sent.at(-1), { t: 'sub', topic: 'index', gen: 4 })
})

test('blob uploads replay the same command and binary chunks after reconnect', async t => {
  const { client, sent, receive, welcome, drop } = harness(t)
  welcome()
  const data = new Uint8Array(1 << 20)
  data.set([0, 255, 1, 2], data.length - 4)
  const upload = client.upload('image.png', data.buffer, 'm1')
  const frames = sent.slice(-3)
  const [cmd, first, last] = frames
  assert.equal(cmd.op, 'blob.put')
  assert.deepEqual(first, [0xffffffff, Buffer.from(data.subarray(0, -4))])
  assert.deepEqual(last, [0xffffffff, Buffer.from(data.subarray(-4))])
  drop()
  t.mock.timers.tick(250)
  welcome()
  assert.deepEqual(sent.slice(-3), frames)
  receive({ t: 'res', id: cmd.id, ok: true, result: { id: 'blob_1' } })
  assert.deepEqual(await upload, { id: 'blob_1' })
})

test('a logical draft write keeps its id across a two minute timeout, even after reconnect', async t => {
  const { client, sent, receive, welcome, drop } = harness(t)
  welcome()
  const write = { id: crypto.randomUUID(), machine: 'm1' }
  const save = () => client.command('draft.put', { thread: 'one', version: 'old', parts: [] }, undefined, write)
  const first = save()
  const cmd = sent.at(-1)
  assert.equal(cmd.id, 'draft:' + write.id)
  drop()
  t.mock.timers.tick(120_001)
  await assert.rejects(first, Unconfirmed)
  await assert.rejects(save(), Unconfirmed)
  welcome()
  const retry = save()
  assert.deepEqual(sent.at(-1), cmd)
  receive({ t: 'res', id: cmd.id, ok: true, result: '' })
  assert.equal(await retry, '')
  drop()
  t.mock.timers.tick(250)
  welcome('replacement')
  const count = sent.length
  await assert.rejects(save(), e => e instanceof Unconfirmed && /目标机器/.test(e.message))
  assert.equal(sent.length, count)
})

test('a file selected before an alias change never uploads to the new machine', async t => {
  const { client, sent, welcome, drop } = harness(t)
  welcome('original')
  drop()
  t.mock.timers.tick(250)
  welcome('replacement')
  const count = sent.length
  await assert.rejects(client.upload('old.png', new ArrayBuffer(8), 'original'), /目标机器已变化/)
  assert.equal(sent.length, count)
})

test('a delayed new thread command cannot apply the previous machine permissions to a new host', async t => {
  const { client, sent, welcome, drop, receive } = harness(t)
  welcome('original')
  const args = { harness: 'same', cwd: '/same', permission: 'full', task: 'private' }
  drop()
  t.mock.timers.tick(250)
  welcome('replacement')
  const count = sent.length
  await assert.rejects(client.command('thread.create', args, undefined, { machine: 'original' }), /目标机器/)
  const missing = client.command('thread.create', args)
  if (sent.length > count) receive({ t: 'res', id: sent.at(-1).id, ok: true })
  await assert.rejects(missing, /目标机器/)
  assert.equal(sent.length, count)
  const confirmed = client.command('thread.create', args, undefined, { machine: 'replacement' })
  assert.equal(sent.at(-1).op, 'thread.create')
  assert.ok(!sent.at(-1).id.startsWith('draft:'))
  receive({ t: 'res', id: sent.at(-1).id, ok: true, result: 'created' })
  assert.equal(await confirmed, 'created')
})
