const assert = require('node:assert/strict')
const { test } = require('node:test')
const { PassThrough } = require('node:stream')
const { readFileSync } = require('node:fs')
const { Client } = require('../dist/main/client')
const { frame, control, Decoder } = require('../dist/main/frames')
const { hosts, sshArgs, pipeName, attach } = require('../dist/main/transport')

test('arbitrary splits, coalesced frames, binary channels and length limit', () => {
  const binary = frame(0xdecafbad, Buffer.from([0, 0xff]))
  assert.equal(binary.toString('hex'), '00000006decafbad00ff')
  const bytes = Buffer.concat([control({ title: '完成' }), frame(5, Buffer.alloc(0)), binary])
  for (let chunk = 1; chunk <= bytes.length; chunk++) {
    const decoder = new Decoder(), frames = []
    for (let i = 0; i < bytes.length; i += chunk) {
      decoder.push(bytes.subarray(i, i + chunk), (ch, data) => frames.push([ch, data]))
    }
    assert.deepEqual(frames, [[0, Buffer.from('{"title":"完成"}')], [5, Buffer.alloc(0)], [0xdecafbad, Buffer.from([0, 255])]])
  }
  assert.equal(frame(0, Buffer.alloc(1048572)).length, 1048580)
  assert.throws(() => frame(1, Buffer.alloc(1048573)), /1 MiB/)
  for (const n of [0, 3, 1048577]) {
    const bad = Buffer.alloc(4)
    bad.writeUInt32BE(n)
    assert.throws(() => new Decoder().push(bad, () => {}), /length/)
  }
})

test('pipe suffix, host list, SSH flags and exact Go release selection', () => {
  const name = String.raw`\\.\pipe\lumid-David`
  const path = String.raw`C:\Users\David\.lumi`
  assert.equal(pipeName(path.toUpperCase(), 'DOMAIN\\David', path), name)
  assert.equal(pipeName('D:\\Work', 'David', path),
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

function harness(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const updates = [], sent = [], terminal = []
  let input, attempts = 0
  const client = new Client(() => {
    attempts++
    input = new PassThrough()
    const output = new PassThrough()
    const decoder = new Decoder()
    output.on('data', bytes => decoder.push(bytes, (ch, data) => sent.push(ch ? [ch, data] : JSON.parse(data))))
    return { input, output, close() { input.destroy(); output.destroy() } }
  }, m => updates.push(m), f => terminal.push(f))
  t.after(() => client.close())
  const receive = packet => input.write(control(packet))
  const welcome = (id = 'm1') => receive({ t: 'welcome', machine: { id }, protocol: 1 })
  const drop = () => input.emit('error', new Error('test disconnect'))
  client.subscribe('index')
  client.start()
  assert.deepEqual(sent[0].protocol, [1, 1])
  assert.equal(sent[0].t, 'hello')
  return { client, sent, updates, receive, welcome, drop, terminal, bytes: data => input.write(data), attempts: () => attempts }
}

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
  const terminal = client.command('term.open', { thread: 'a' })
  drop()
  await assert.rejects(terminal, /断开/)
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
  assert.deepEqual(sent.at(-1), { t: 'sub', topic, gen: 3 })
  receive({ t: 'reset', topic: 'index', gen: 1 })
  assert.deepEqual(sent.at(-1), { t: 'sub', topic: 'index', gen: 4 })
})

test('connection-local binary channels, coalesced reply then paint and local errors', async t => {
  const { client, sent, terminal, welcome, bytes, receive, drop } = harness(t)
  welcome()
  const data = Buffer.from([0, 255, 27, 91])
  const open = client.command('term.open', { thread: 'a' }).then(channel => terminal.push({ open: channel }))
  const id = sent.at(-1).id
  bytes(Buffer.concat([control({ t: 'res', id, ok: true, result: 3 }), frame(3, data), frame(5, data)]))
  await open
  assert.deepEqual(terminal, [{ open: 3 }, { channel: 3, bytes: new Uint8Array(data) }, { channel: 5, bytes: new Uint8Array(data) }])
  client.input(3, data)
  assert.deepEqual(sent.at(-1), [3, data])
  receive({ t: 'error', channel: 3, error: { message: 'overflow' } })
  await Promise.resolve()
  assert.deepEqual(terminal.at(-1), { channel: 3, error: 'overflow' })
  client.input(0, data)
  client.input(0xffffffff, data)
  drop()
  client.input(5, data)
  t.mock.timers.tick(250)
  welcome()
  const reopen = client.command('term.open', { thread: 'a' })
  assert.notEqual(sent.at(-1).id, id)
  assert.equal(sent.filter(Array.isArray).length, 1)
  receive({ t: 'res', id: sent.at(-1).id, ok: true, result: 1 })
  assert.equal(await reopen, 1)
})

test('a connection with active terminals waits for a fresh index before reporting online', async t => {
  const { client, updates, sent, receive, welcome, drop } = harness(t)
  const snapshot = { t: 'snapshot', topic: 'index', gen: 1, seq: 7, data: { threads: [], inbox: [] } }
  welcome()
  receive(snapshot)
  const open = client.command('term.open', { thread: 'a' })
  receive({ t: 'res', id: sent.at(-1).id, ok: true, result: 1 })
  await open
  drop()
  t.mock.timers.tick(250)
  welcome()
  assert.deepEqual(sent.at(-1), { t: 'sub', topic: 'index', gen: 2 })
  receive({ ...snapshot, gen: 2, more: true })
  assert.equal(updates.at(-1).state, 'reconnecting')
  receive({ ...snapshot, gen: 2 })
  assert.equal(updates.at(-2).t, 'snapshot')
  assert.equal(updates.at(-1).state, 'online')
})
