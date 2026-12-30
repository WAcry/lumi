const { test } = require('node:test')
const assert = require('node:assert/strict')
const { threadStore } = require('../src/renderer/threadStore.ts')

function harness(t, command, anchor) {
  let frame, receive, notifications = 0, stopped = false
  global.requestAnimationFrame = fn => {
    assert.equal(frame, undefined, 'scheduled more than one commit')
    frame = fn
    return 1
  }
  global.cancelAnimationFrame = () => { frame = undefined }
  t.after(() => {
    delete global.requestAnimationFrame
    delete global.cancelAnimationFrame
  })
  const bridge = {
    command,
    subscribe(host, topic, fn, tail) {
      assert.deepEqual([host, topic, tail], ['here', 'thread/worker', 500])
      receive = fn
      return () => { stopped = true }
    },
  }
  const store = threadStore(bridge, 'here', 'worker', assert.fail, () => anchor)
  const stop = store.subscribe(() => { notifications++ })
  return {
    store, receive,
    flush() {
      const fn = frame
      frame = undefined
      fn?.()
      return store.getSnapshot()
    },
    snapshot(first, ...data) { receive({ t: 'snapshot', first, seq: first + data.length - 1, data }) },
    stop() { stop(); assert.ok(stopped); assert.equal(frame, undefined) },
    count: () => notifications,
  }
}

test('restore seeks directly to an older record and keeps its pixel offset', async t => {
  const h = harness(t, async (host, op, args) => {
    assert.equal(op, 'thread.page')
    assert.equal(args.before, 202)
    return { first: 102, seq: 102, events: [{ kind: 'input', origin: 'agent',
      delivered: [{ id: 'task', from: 'reviewer', text: 'old' }] }] }
  }, { id: 'task', offset: 11, seq: 102 })
  h.snapshot(9501, { kind: 'message', text: 'tail' })
  assert.equal(h.flush().restoring, true)
  await Promise.resolve()
  const restored = h.flush()
  assert.deepEqual(restored.position, { id: 'task', offset: 11 })
  assert.ok(restored.historical)
  h.store.latest()
  assert.equal(h.flush().rows[0].text, 'tail')
  h.stop()
})

test('a rejected submission shows the original chips and error without a turn', t => {
  const h = harness(t)
  const parts = [{ kind: 'command', name: 'compact' }, { kind: 'text', text: ' extra' }]
  h.snapshot(1, { kind: 'notice', origin: 'user', text: '/compact extra', parts, error: 'invalid arguments' })
  const { rows } = h.flush()
  assert.deepEqual(rows.map(row => row.kind), ['user', 'notice'])
  assert.deepEqual(rows[0].parts, parts)
  assert.equal(rows[1].text, 'invalid arguments')
  h.stop()
})

test('immediate tail, one streaming notification per frame, stable row, replayed prefix and reset', async t => {
  const page = Promise.withResolvers()
  const h = harness(t, () => page.promise)
  h.snapshot(500, { kind: 'input', origin: 'user', text: 'hello' })
  assert.equal(h.store.getSnapshot().rows[0].text, 'hello')
  h.receive({ t: 'delta', item: 'a', text: '中', off: 0 })
  assert.equal(h.count(), 1)
  h.receive({ t: 'delta', item: 'a', text: '文', off: 3 })
  const s = h.flush()
  assert.equal(h.count(), 2)
  assert.equal(s.streams.get('a'), '中文')
  h.receive({ t: 'delta', item: 'a', text: '中文！', off: 0 })
  const next = h.flush()
  assert.equal(s.rows, next.rows)
  assert.equal(next.streams.get('a'), '中文！')
  h.receive({ t: 'ev', seq: 501, ev: { kind: 'message', item: 'a', text: 'final' } })
  const done = h.flush()
  assert.equal(done.rows[1].id, s.rows[1].id)
  assert.equal(done.rows[1].text, 'final')
  assert.equal(done.streams.size, 0)
  const old = h.store.older()
  h.receive({ t: 'reset' })
  assert.deepEqual(h.flush().rows, [])
  page.resolve({ first: 499, seq: 499, events: [{ kind: 'message', text: 'stale' }] })
  await old
  assert.deepEqual(h.flush().rows, [])
  h.snapshot(1, { kind: 'message', text: 'new' })
  h.stop()
})

test('structured deliveries, paired tool lifecycles, interleaved requests, post-turn usage', t => {
  const h = harness(t)
  h.snapshot(1,
    { kind: 'turn.started', at: '2026-12-29T00:00:01Z' },
    { kind: 'input', origin: 'agent', text: 'never render the wrapper', delivered: [
      { id: 'a', from: 'reviewer', text: 'reply', replyTo: 'task' },
      { id: 'b', from: 'lumi', text: 'notice' },
    ] },
    { kind: 'tool.started', item: '1', tool: { name: 'Read', title: 'Read: foo.go' } },
    { kind: 'usage', usage: { contextTokens: 100 } },
    { kind: 'tool.started', item: '2', tool: { name: 'commandExecution', title: 'Shell: go test' } },
    { kind: 'request', request: { id: 'q', kind: 'permission', title: 'go test' } },
    { kind: 'tool.completed', item: '1', tool: { name: 'Read', title: 'Read', output: 'x'.repeat(5000) } },
    { kind: 'request.resolved', request: { id: 'q' } },
    { kind: 'tool.completed', item: '2', tool: { name: 'commandExecution', title: 'Shell: go test', status: 'ok' } },
    { kind: 'turn.completed', at: '2026-12-29T00:00:02Z' },
    { kind: 'usage', usage: { contextTokens: 101 } })
  const { rows } = h.flush()
  assert.deepEqual(rows.map(x => x.kind), ['agent', 'notice', 'tools', 'request', 'turn'])
  assert.equal(rows[0].message.replyTo, 'task')
  assert.equal(rows[1].text, 'notice')
  assert.equal(rows[2].tools[0].title, 'Read: foo.go')
  assert.equal(rows[2].tools[0].output.length, 4096)
  assert.equal(rows[2].tools[1].status, 'ok')
  assert.equal(rows[3].resolved, true)
  assert.equal(rows[4].ms, 1000)
  assert.equal(rows[4].tokens, 101)
  h.stop()
})

test('around opens a separate page, fills a byte-limited gap and rejoins the live tail', async t => {
  const h = harness(t, async (host, op, args) => {
    if (op === 'thread.around') {
      assert.equal(args.message, 'target')
      return { first: 3, seq: 3, anchor: 3, events: [
        { kind: 'input', origin: 'agent', delivered: [
          { from: 's', id: 'other', text: 'first' }, { from: 's', id: 'target', text: 'task' },
        ] },
      ] }
    }
    return { first: args.before - 1, seq: args.before - 1, events: [{ kind: 'message', text: 'page' }] }
  })
  h.snapshot(6, { kind: 'message', text: 'tail' })
  await h.store.navigate({ message: 'target', seq: 3, terms: ['task'] })
  const around = h.flush()
  assert.equal(around.position.id, 'target')
  assert.deepEqual(around.position.terms, ['task'])
  assert.ok(around.historical)
  h.receive({ t: 'ev', seq: 7, ev: { kind: 'message', text: 'live' } })
  await h.store.older()
  await h.store.newer()
  const joined = h.flush()
  assert.deepEqual(joined.rows.map(r => r.seq), [2, 3, 3, 4, 5, 6, 7])
  assert.ok(!joined.historical)
  h.stop()
})
