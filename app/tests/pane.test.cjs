const { test } = require('node:test')
const { setImmediate: settle } = require('node:timers/promises')
const assert = require('node:assert/strict')
const { threadStore } = require('../src/renderer/threadStore.ts')
const { promptStops } = require('../src/renderer/pane/reading.ts')

function harness(t, command, anchor, summaries) {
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
  const store = threadStore(bridge, 'here', 'worker', assert.fail, () => anchor, summaries)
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
  await settle()
  const restored = h.flush()
  assert.deepEqual(restored.position, { id: 'task', offset: 11 })
  assert.ok(restored.historical)
  h.store.latest()
  assert.equal(h.flush().rows[0].text, 'tail')
  h.stop()
})

test('a pending user bubble survives resubscription and becomes its receipt exactly once', t => {
  const h = harness(t)
  const parts = [{ kind: 'text', text: '看这张图' }, { kind: 'image', name: 'one.png', id: 'img' }]
  const sentAt = '2026-12-31T14:32:51Z'
  const pending = { t: 'pending', data: { id: 'msg_1', text: '看这张图[image: one.png]', sentAt, parts } }
  h.receive({ t: 'snapshot', first: 0, seq: 0, data: [] })
  h.receive(pending)
  const first = h.flush()
  assert.equal(first.first, 0)
  assert.equal(first.rows.length, 1)
  assert.equal(first.rows[0].pending, true)
  assert.equal(first.rows[0].editable, false)
  assert.deepEqual(first.rows[0].parts, parts)
  h.receive({ t: 'ev', seq: 1, ev: { kind: 'turn.started' } })
  h.receive(pending)
  assert.equal(h.flush().rows.length, 1)
  h.receive({ t: 'ev', seq: 2, ev: { kind: 'input', origin: 'user', markers: ['msg_1'], parts, sentAt } })
  const delivered = h.flush().rows
  assert.equal(delivered.length, 1, 'no duplicate even before the empty pending update arrives')
  assert.equal(delivered[0].id, first.rows[0].id)
  assert.equal(delivered[0].pending, undefined)
  assert.equal(delivered[0].editable, true)
  assert.equal(delivered[0].at, sentAt)
  assert.equal(delivered[0].seq, 2)
  h.receive({ t: 'pending', data: null })
  assert.equal(h.flush().rows, delivered)
  h.receive({ ...pending, data: { ...pending.data, id: 'msg_2', steer: true } })
  assert.equal(h.flush().rows[1].steer, true)
  h.receive({ t: 'ev', seq: 3, ev: { kind: 'notice', origin: 'user', error: 'cancelled', markers: ['msg_2'], parts, steer: true } })
  const rejected = h.flush().rows
  assert.deepEqual(rejected.map(row => row.id), ['msg_1', 'msg_2', 'error:3'])
  assert.equal(rejected[1].editable, false)
  assert.equal(rejected[1].pending, undefined)
  h.receive(pending)
  h.receive({ t: 'reset' })
  h.snapshot(1, { kind: 'message', text: 'another session' })
  assert.deepEqual(h.flush().rows.map(row => row.text), ['another session'])
  h.stop()
})

test('a delayed send stays out of a detached historical page and reappears at the live tail', async t => {
  const h = harness(t, async () => ({ first: 2, seq: 2, anchor: 2, events: [{ kind: 'message', text: 'old' }] }))
  h.snapshot(600, { kind: 'message', text: 'last answer' })
  await h.store.navigate({ seq: 2 })
  h.receive({ t: 'pending', data: { id: 'msg_pending', text: 'follow up' } })
  assert.deepEqual(h.flush().rows.map(row => row.text), ['old'])
  h.store.latest()
  assert.deepEqual(h.flush().rows.map(row => row.text), ['last answer', 'follow up'])
  h.receive({ t: 'pending', data: null })
  assert.deepEqual(h.flush().rows.map(row => row.text), ['last answer'])
  h.stop()
})

test('a rejected submission shows the original chips and error without a turn', t => {
  const h = harness(t)
  const parts = [{ kind: 'skill', name: 'audit' }, { kind: 'text', text: ' extra' }]
  const sentAt = '2026-12-31T14:32:51Z'
  h.snapshot(1, { kind: 'notice', origin: 'user', text: '$audit extra', parts, error: 'invalid arguments',
    sentAt, at: '2026-12-31T14:34:22Z', steer: true, truncated: true })
  const { rows } = h.flush()
  assert.deepEqual(rows.map(row => row.kind), ['user', 'notice'])
  assert.deepEqual(rows[0].parts, parts)
  assert.equal(rows[0].at, sentAt)
  assert.equal(rows[0].steer, true)
  assert.equal(rows[0].editable, false)
  assert.equal(rows[0].truncated, true)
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
  assert.equal(rows[2].tools[0].output.length, 5000)
  assert.equal(rows[2].tools[1].status, 'ok')
  assert.equal(rows[3].resolved, true)
  assert.equal(rows[4].ms, 1000)
  assert.equal(h.flush().usage.contextTokens, 101)
  assert.equal(rows[4].tokens, undefined)
  h.stop()
})

test('search maps a completion to its individual tool even across turns and pages', async t => {
  const events = [
    { kind: 'tool.started', turn: 'a', item: '1', tool: { name: 'Bash', title: 'first' } },
    { kind: 'tool.started', turn: 'a', item: '2', tool: { name: 'Bash', title: 'second' } },
    { kind: 'tool.completed', turn: 'a', item: '2', tool: { name: 'Bash', title: 'second', status: 'ok' } },
    { kind: 'turn.completed', turn: 'a', outcome: 'done' },
    { kind: 'tool.completed', turn: 'a', item: '1', tool: { name: 'Bash', title: 'first', status: 'ok' } },
  ]
  for (const loaded of [true, false]) {
    const h = harness(t, async (host, op, args) => {
      assert.equal(host, 'here')
      assert.equal(op, 'thread.around')
      return { first: 7, anchor: args.seq, seq: 11, events }
    })
    if (loaded) h.snapshot(7, ...events)
    else h.snapshot(620, { kind: 'message', text: 'later' })
    await h.store.navigate({ seq: 11, terms: ['first'] })
    assert.equal(h.flush().position.toolSeq, 11)
    assert.equal(h.flush().position.id, '7')
    await h.store.navigate({ seq: 9, terms: ['second'] })
    assert.equal(h.flush().position.toolSeq, 9)
    assert.equal(h.flush().position.id, '7')
    h.stop()
  }
})

test('late command receipts update their original row until the native session ends', t => {
  const h = harness(t)
  const start = (turn, item) => ({ kind: 'tool.started', turn, item, tool: { name: 'commandExecution', title: item } })
  const finish = (turn, item) => ({ kind: 'tool.completed', turn, item, tool: { name: 'commandExecution', title: item, status: 'ok', output: 'done' } })
  h.snapshot(1, start('a', 'bg'), start('a', 'orphan'),
    { kind: 'turn.completed', turn: 'a', outcome: 'done' },
    start('b', 'short'), { kind: 'turn.completed', turn: 'b', outcome: 'interrupted' })
  const before = h.flush().rows
  assert.equal(before[0].tools[0].status, undefined)
  assert.equal(before[2].tools[0].status, 'unknown')
  h.receive({ t: 'ev', seq: 6, ev: finish('a', 'bg') })
  h.receive({ t: 'ev', seq: 7, ev: finish('b', 'short') })
  const { rows } = h.flush()
  assert.deepEqual(rows.map(r => r.kind), ['tools', 'turn', 'tools', 'turn'])
  assert.equal(rows[0].tools[0].output, 'done')
  assert.equal(rows[2].tools[0].status, 'ok')
  assert.equal(before[0].tools[0].status, undefined)
  for (const [i, ev] of [{ kind: 'unloaded' }, start('c', 'orphan'), finish('c', 'orphan')].entries()) {
    h.receive({ t: 'ev', seq: 8 + i, ev })
  }
  const after = h.flush().rows
  assert.equal(after[0].tools[1].status, 'unknown')
  assert.equal(after.at(-1).tools[0].status, 'ok')
  h.stop()
})

test('around opens a separate page, fills a byte-limited gap and rejoins the live tail', async t => {
  const h = harness(t, async (host, op, args) => {
    if (op === 'thread.around') {
      assert.equal(args.seq, 3)
      assert.equal(args.message, undefined)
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

test('a delegated answer renders once, including when the original question is on an older page', t => {
  const h = harness(t)
  const request = { id: 'q', kind: 'question', async: true, responders: ['p'], title: 'Choice',
    questions: [{ id: 'x', text: 'Which?' }] }
  const receipt = { kind: 'request.resolved', request, resolution: { allow: true, by: 'p', answers: { x: 'one' } } }
  const input = { kind: 'input', origin: 'agent', delivered: [
    { id: 'a', from: 'p', text: 'one', kind: 'answer' },
    { id: 'b', from: 'p', text: 'next', kind: 'message' },
  ] }
  h.snapshot(1, { kind: 'request', request }, receipt, input,
    { kind: 'sent', item: 'reply', to: 'p', text: 'complete' })
  const { rows } = h.flush()
  assert.deepEqual(rows.map(row => row.kind), ['request', 'agent', 'sent'])
  assert.equal(rows[0].resolution.by, 'p')
  assert.equal(rows[1].message.text, 'next')
  assert.equal(rows[2].to, 'p')
  h.snapshot(2, receipt, input)
  assert.equal(h.flush().rows[0].resolution.by, 'p')
  h.stop()
})

test('a fork point, sent message and resolved question have stable navigation targets', async t => {
  const prompt = { id: 'q/1', kind: 'question', title: 'Where?' }
  let calls = 0
  const h = harness(t, async (host, op, args) => {
    calls++
    assert.equal(op, 'thread.around')
    assert.equal(args.request, 'worker/q/2')
    return { first: 5, seq: 5, anchor: 5, events: [
      { kind: 'request.resolved', request: { ...prompt, id: 'q/2' }, resolution: { by: 'planner' } },
    ] }
  })
  h.snapshot(500, { kind: 'request', request: prompt },
    { kind: 'request.resolved', request: prompt, resolution: { by: 'planner' } },
    { kind: 'sent', to: 'p', text: 'ready' },
    { kind: 'turn.completed', outcome: 'done', forkPoint: 'a' },
    { kind: 'message', text: 'later' })
  for (const [where, id] of [[{ seq: 503 }, '503'], [{ seq: 502 }, '502'], [{ seq: 501 }, '500'],
    [{ request: 'worker/q/1' }, '500'], [{ request: 'worker/q/2' }, '5']]) {
    await h.store.navigate(where)
    assert.equal(h.flush().position.id, id)
  }
  assert.equal(calls, 1)
  h.stop()
})

const ancestry = new Map([
  ['worker', { forkedFrom: 'empty' }],
  ['empty', { forkedFrom: 'branch', forkSeq: 2 }],
  ['branch', { forkedFrom: 'source', forkSeq: 3 }],
])

function forkPage(host, op, { thread, before, limit }) {
  assert.equal(op, 'thread.page')
  const last = { source: 3, branch: 2, worker: 4 }[thread]
  assert.ok(before <= last + 1, 'read past the fork in ' + thread)
  const first = Math.max(1, before - Math.min(limit, 2))
  const events = Array.from({ length: before - first }, (_, i) =>
    ({ kind: 'message', text: thread + (first + i) }))
  return Promise.resolve({ first, seq: before - 1, events })
}

test('prompt steps use the selected bubble at a clamped end and the reading position after manual scroll', async t => {
  const h = harness(t, assert.fail)
  h.snapshot(1,
    { kind: 'input', origin: 'agent', delivered: [{ id: 'assignment', from: 'parent', text: 'task' }] },
    { kind: 'input', origin: 'user', parts: [{ kind: 'image' }], markers: ['photo'] },
    { kind: 'input', origin: 'user', answerTo: 'question', text: 'already on the card' },
    { kind: 'sent', to: 'parent', text: 'update' },
    { kind: 'input', origin: 'user', steer: true, markers: ['steer'] },
    { kind: 'input', origin: 'agent', delivered: [{ id: 'question', from: 'sibling', text: 'hello' }] })
  h.receive({ t: 'pending', data: { id: 'sending', text: 'follow up' } })
  const { rows } = h.flush()
  assert.equal(promptStops(rows, 0).next.id, 'photo')
  assert.equal(promptStops(rows, 1).previous, undefined)
  assert.equal(promptStops(rows, 1, undefined, true).previous.id, 'photo')
  const last = promptStops(rows, rows.length).previous
  await h.store.jumpUser('previous', last)
  assert.equal(h.flush().position.id, 'sending')
  const prompt = promptStops(rows, 0, 'sending').previous
  assert.equal(prompt.id, 'steer')
  assert.equal(promptStops(rows, 0, prompt.id).previous.id, 'photo')
  assert.equal(promptStops(rows, 0, prompt.id).next.id, 'sending')
  h.stop()
})

test('a prompt jump through fork history reads only the selected segment and comes back to live', async t => {
  const calls = []
  const h = harness(t, async (host, op, args) => {
    if (op === 'thread.userMessage') {
      calls.push([args.thread, args.mode, args.seq])
      return args.mode === 'previous' ? 2 : 6
    }
    const page = await forkPage(host, op, args)
    page.events[0] = { kind: 'input', origin: 'user', markers: ['ancestor'] }
    return page
  }, undefined, ancestry)
  h.snapshot(1, { kind: 'input', origin: 'user', markers: ['child'] })
  await h.store.jumpUser('previous')
  const before = h.flush()
  assert.equal(before.historical, true)
  assert.deepEqual(before.position, { id: 'ancestor', prompt: true, offset: 0 })
  assert.equal(before.laterPrompts, true)
  await h.store.jumpUser('next')
  assert.equal(h.flush().position.id, 'child')
  assert.equal(h.flush().historical, false)
  assert.deepEqual(calls, [['worker', 'previous', 6], ['worker', 'next', 3]])
  h.stop()
})

test('manual scroll, latest and a newer jump each win over an outstanding prompt lookup', async t => {
  let lookup
  const h = harness(t, async (_, op) => {
    assert.equal(op, 'thread.userMessage')
    return lookup.promise
  })
  h.snapshot(600, { kind: 'input', origin: 'user', markers: ['task'] }, { kind: 'message', text: 'tail' })
  for (const interrupt of [
    () => h.store.cancelUserJump(),
    () => h.store.latest(),
    () => h.store.jumpUser('previous', h.flush().rows[0]),
  ]) {
    lookup = Promise.withResolvers()
    const jump = h.store.jumpUser('previous')
    interrupt()
    const before = h.flush()
    lookup.resolve(25)
    await jump
    assert.equal(h.flush(), before, 'stale lookup must not load a page or move the viewport')
  }
  assert.equal(h.flush().position.id, 'task')
  h.stop()
})

test('a new prompt after a long answer enables next even if its position arrives before the subscription', async t => {
  const h = harness(t, async (_, op, args) => {
    if (op === 'thread.userMessage') return args.mode === 'previous' ? 10 : 601
    return { first: 10, seq: 10, events: [{ kind: 'input', origin: 'user', text: 'initial' }] }
  })
  h.snapshot(600, { kind: 'message', text: 'long answer' })
  await h.store.jumpUser('previous')
  assert.equal(h.flush().laterPrompts, false)
  h.receive({ t: 'pending', data: { id: 'followup', text: 'continue' } })
  assert.equal(h.flush().laterPrompts, true)
  await h.store.jumpUser('next')
  h.receive({ t: 'ev', seq: 601, ev: { kind: 'notice', origin: 'user', markers: ['followup'], error: 'cancelled' } })
  assert.equal(h.flush().historical, false)
  assert.deepEqual(h.flush().position, { id: 'followup', prompt: true, offset: 0 })
  assert.equal(h.flush().rows.filter(row => row.kind === 'user').length, 1)
  h.stop()
})

test('a nested fork pages through immutable prefixes and addresses the local turn after new input', async t => {
  const h = harness(t, forkPage, undefined, ancestry)
  h.snapshot(1)
  assert.equal(h.flush().first, 6)
  for (const first of [4, 2, 1]) {
    await h.store.older()
    assert.equal(h.flush().first, first)
  }
  h.receive({ t: 'ev', seq: 1, ev: { kind: 'input', origin: 'user', text: 'request' } })
  h.receive({ t: 'ev', seq: 2, ev: { kind: 'turn.completed', outcome: 'done', forkPoint: 'x' } })
  assert.deepEqual(h.flush().rows.map(r => r.text ?? r.kind),
    ['source1', 'source2', 'source3', 'branch1', 'branch2', 'request', 'turn'])
  await h.store.navigate({ seq: 2 })
  assert.equal(h.flush().position.id, '7')
  assert.equal(h.store.locate(2).thread, 'source')
  assert.equal(h.store.locate(5).thread, 'branch')
  assert.equal(h.store.locate(7).thread, 'worker')
  h.stop()
})

test('scoped search resolves the source and exact message without fetching beyond a fork', async t => {
  const calls = []
  const h = harness(t, async (host, op, args) => {
    calls.push([op, args.thread, args.before])
    const result = await forkPage(host, op, args)
    if (args.thread === 'branch') result.events[0] = { kind: 'input', origin: 'agent', delivered: [
      { id: 'first', from: 'one', text: 'ordinary' }, { id: 'second', from: 'two', text: 'needle' },
    ] }
    return result
  }, undefined, ancestry)
  h.snapshot(1, { kind: 'message', text: 'worker1' })
  await h.store.navigate({ seq: 1, source: 'branch', message: 'second', terms: ['needle'] })
  assert.equal(h.flush().position.id, 'second')
  await h.store.navigate({ seq: 1, source: 'source', terms: ['source1'] })
  assert.equal(h.flush().position.id, '1')
  await h.store.navigate({ seq: 4, source: 'source' }) // after the cut
  await h.store.navigate({ seq: 1, source: 'unrelated' })
  assert.deepEqual(calls, [['thread.page', 'branch', 3], ['thread.page', 'source', 4], ['thread.page', 'source', 2]])
  assert.equal(h.flush().position.id, '1')
  await h.store.newer()
  assert.equal(h.flush().rows.at(-1).text, 'worker1')
  assert.equal(h.flush().historical, false)
  h.stop()
})

function messages(first, end) {
  const events = Array.from({ length: end - first }, (_, i) => ({ kind: 'message', text: String(first + i) }))
  return { first, seq: end - 1, events }
}

test('an inherited search result arriving after a forward scroll reuses the joined tail', async t => {
  const pending = Promise.withResolvers()
  const h = harness(t, async (host, op, { thread, before, limit }) => {
    assert.equal(op, 'thread.page')
    assert.equal(thread, 'root')
    if (before === 740) await pending.promise
    return messages(before - limit, before)
  }, undefined, new Map([['worker', { forkedFrom: 'root', forkSeq: 800 }]]))
  h.snapshot(1, { kind: 'message', text: '801' })
  await h.store.navigate({ source: 'root', seq: 501 })
  assert.equal(h.flush().first, 401)
  const jump = h.store.navigate({ source: 'root', seq: 640 })
  await h.store.newer()
  const before = h.flush()
  assert.ok(!before.historical)
  h.receive({ t: 'ev', seq: 2, ev: { kind: 'message', text: '802' } })
  pending.resolve()
  await jump
  const { first, rows, position, historical } = h.flush()
  assert.equal(first, 401)
  assert.equal(rows.length, 402)
  assert.ok(rows.every((row, i) => row.seq === 401 + i))
  assert.equal(position.id, '640')
  assert.ok(!historical)
  h.stop()
})

test('a late restored window keeps already loaded messages and the reading offset', async t => {
  const pending = Promise.withResolvers()
  const h = harness(t, async (host, op, { before, limit }) => {
    if (before === 750) await pending.promise
    return messages(before - limit, before)
  }, { seq: 650, id: '650', offset: 17 })
  h.snapshot(801, { kind: 'message', text: '801' })
  h.flush()
  await h.store.older()
  assert.equal(h.flush().first, 601)
  pending.resolve()
  await settle()
  const { first, rows, position, historical } = h.flush()
  assert.ok(!historical)
  assert.equal(first, 550)
  assert.equal(rows.length, 252)
  assert.ok(rows.every((row, i) => row.seq === 550 + i))
  assert.deepEqual(position, { id: '650', offset: 17 })
  h.stop()
})

test('an inherited reading anchor restores without following the source and joins a live fork across boundaries', async t => {
  const h = harness(t, forkPage, { id: '2', offset: 11, seq: 2 }, ancestry)
  h.snapshot(4, { kind: 'message', text: 'worker4' })
  await settle()
  assert.deepEqual(h.flush().position, { id: '2', offset: 11 })
  h.receive({ t: 'ev', seq: 5, ev: { kind: 'message', text: 'worker5' } })
  await h.store.newer()
  const joined = h.flush()
  assert.deepEqual(joined.rows.map(r => r.text), ['source2', 'source3', 'branch1', 'branch2',
    'worker1', 'worker2', 'worker3', 'worker4', 'worker5'])
  assert.ok(!joined.historical)
  h.stop()
})

test('an answer reaches the historical question without moving its page or cursor', async t => {
  const request = { id: 'q', kind: 'question', async: true, title: 'Which?' }
  const h = harness(t, async (host, op, args) => {
    if (op === 'thread.around') return { first: 45, anchor: 45, seq: 45, events: [{ kind: 'request', request }] }
    assert.equal(args.before, 45)
    return { first: 44, seq: 44, events: [{ kind: 'message', text: 'prior' }] }
  })
  h.snapshot(1500, { kind: 'message', text: 'tail' })
  await h.store.navigate({ request: 'worker/q' })
  const original = h.flush()
  assert.equal(original.rows[0].resolved, undefined)
  const resolution = { allow: true, answers: { a: 'Express' }, by: 'parent' }
  h.receive({ t: 'ev', seq: 1501, ev: { kind: 'request.resolved', request, resolution } })
  const answered = h.flush()
  assert.equal(answered.position, original.position)
  assert.equal(answered.rows[0].seq, 45)
  assert.deepEqual(answered.rows[0].resolution, resolution)
  assert.ok(answered.historical)
  await h.store.older()
  assert.deepEqual(h.flush().rows.at(-1).resolution, resolution)
  h.stop()
})

test('a native task needs only a sequence, including far outside the live tail', async t => {
  const h = harness(t, async (host, op, args) => {
    assert.equal(op, 'thread.around')
    assert.equal(args.seq, 9)
    return { first: 9, anchor: 9, seq: 9, events: [{ kind: 'input', origin: 'agent',
      delivered: [{ id: '', from: 'root', kind: 'task', text: 'review' }] }] }
  })
  h.snapshot(501, { kind: 'message', text: 'tail' })
  await h.store.navigate({ seq: 9 })
  assert.equal(h.flush().position.id, '9')
  h.stop()
})

test('a zero fork boundary opens the first visible row instead of the live tail', async t => {
  const h = harness(t, async (host, op, args) => {
    assert.equal(args.seq, 1)
    return { first: 1, seq: 2, anchor: 1, events: [{ kind: 'turn.started' }, { kind: 'input', origin: 'user', text: 'first' }] }
  })
  h.snapshot(501, { kind: 'message', text: 'tail' })
  await h.store.navigate({ seq: 0 })
  assert.equal(h.flush().position.id, '2')
  h.stop()
})

test('the beginning of a branch is the end of its inherited prefix', async t => {
  const h = harness(t, async (host, op, args) => {
    assert.equal(op, 'thread.page')
    assert.equal(args.thread, 'branch')
    assert.equal(args.before, 3)
    return { first: 1, seq: 2, events: [{ kind: 'message', text: 'original' }, { kind: 'turn.completed' }] }
  }, undefined, ancestry)
  h.snapshot(1, { kind: 'input', origin: 'user', text: 'local' })
  await h.store.navigate({ seq: 0 })
  const next = h.flush()
  assert.equal(next.position.id, '5')
  assert.deepEqual(next.rows.map(row => row.seq), [4, 5, 6])
  h.stop()
})

test('a reply to an old message skips unrelated pending cards and seeks the original batch', async t => {
  let calls = 0
  const h = harness(t, async (host, op, args) => {
    assert.equal(op, 'thread.around')
    assert.equal(args.message, 'task')
    calls++
    return { first: 10, seq: 10, anchor: 10, events: [{ kind: 'input', origin: 'agent', delivered: [
      { from: 'parent', id: 'other', text: 'another' },
      { from: 'parent', id: 'task', text: 'original' },
    ] }] }
  })
  h.snapshot(1001, { kind: 'request', request: { id: 'pending', kind: 'permission', title: 'Allow?' } })
  await h.store.navigate({ message: 'task' })
  const view = h.flush()
  assert.equal(calls, 1)
  assert.equal(view.position.id, 'task')
  assert.equal(view.historical, true)
  h.stop()
})

test('a search hit can arrive before its own event without dropping the highlight or duplicating rows', async t => {
  const batch = { kind: 'input', origin: 'agent', delivered: [
    { from: 's', id: 'other', text: 'first' }, { from: 's', id: 'target', text: 'task' },
  ] }
  const h = harness(t, async (_, op, { seq }) => {
    assert.equal(op, 'thread.around')
    return { first: 10, seq, anchor: seq, events: [{ kind: 'message', text: 'tail' }, batch] }
  })
  h.snapshot(10, { kind: 'message', text: 'tail' })
  await h.store.navigate({ message: 'target', seq: 11, terms: ['task'] })
  h.flush()
  h.receive({ t: 'ev', seq: 11, ev: batch })
  const view = h.flush()
  assert.equal(view.position.id, 'target')
  assert.deepEqual(view.position.terms, ['task'])
  assert.deepEqual(view.rows.map(r => r.id), ['10', 'other', 'target'])
  assert.ok(!view.historical)
  h.stop()
})

test('a delayed event cannot steal focus back from a more recent jump', async t => {
  const h = harness(t, async (_, op, { seq }) => ({
    first: seq, seq, anchor: seq, events: [{ kind: 'message', text: 'later' }],
  }))
  h.snapshot(10, { kind: 'message', text: 'tail' })
  await h.store.navigate({ seq: 11, terms: ['later'] })
  await h.store.navigate({ seq: 10, terms: ['tail'] })
  h.receive({ t: 'ev', seq: 11, ev: { kind: 'message', text: 'later' } })
  const view = h.flush()
  assert.equal(view.position.id, '10')
  assert.deepEqual(view.position.terms, ['tail'])
  h.stop()
})

test('a reset and replacement snapshot in the same frame still honor a pending search hit', async t => {
  const first = { kind: 'message', text: 'tail' }, hit = { kind: 'message', text: 'instant' }
  const h = harness(t, async (_, op, { seq }) => ({ first: seq, seq, anchor: seq, events: [hit] }))
  h.snapshot(10, first)
  await h.store.navigate({ seq: 11, terms: ['instant'] })
  h.receive({ t: 'reset' })
  h.snapshot(10, first, hit)
  const view = h.flush()
  assert.equal(view.position.id, '11')
  assert.deepEqual(view.position.terms, ['instant'])
  assert.deepEqual(view.rows.map(row => row.id), ['10', '11'])
  h.stop()
})

test('an in-flight seek survives a subscription reset and ignores its stale page', async t => {
  const pending = Promise.withResolvers()
  const h = harness(t, async () => pending.promise)
  h.snapshot(10, { kind: 'message', text: 'tail' })
  const seek = h.store.navigate({ seq: 9, terms: ['restored'] })
  h.receive({ t: 'reset' })
  h.snapshot(9, { kind: 'message', text: 'restored' }, { kind: 'message', text: 'tail' })
  pending.resolve({ seq: 9, first: 9, anchor: 9, events: [{ kind: 'message', text: 'stale' }] })
  await seek
  const view = h.flush()
  assert.equal(view.position.id, '9')
  assert.deepEqual(view.position.terms, ['restored'])
  assert.deepEqual(view.rows.map(row => row.text), ['restored', 'tail'])
  h.stop()
})

test('a streamed summary stays separate from the answer, across interleaving and interruption', t => {
  const h = harness(t)
  h.snapshot(1, {kind:'turn.started'})
  h.receive({ t: 'delta', item: 's', reasoning: true, text: '检查', off: 0 })
  h.receive({ t: 'delta', item: 'a', text: '正文', off: 0 })
  let view = h.flush()
  assert.deepEqual(view.rows.map(row => row.kind), ['reasoning', 'text'])
  const key = view.rows[0].id
  h.receive({ t: 'ev', seq: 2, ev: { kind:'reasoning', item:'s', text:'检查文件' } })
  h.receive({ t: 'ev', seq: 3, ev: { kind:'turn.completed', outcome:'interrupted' } })
  view = h.flush()
  assert.equal(view.rows[0].id, key)
  assert.equal(view.rows[0].text, '检查文件')
  assert.equal(view.rows[1].text, '正文')
  assert.equal(view.streams.size, 0)
  h.stop()
})

test('empty summaries never make a timeline row', t => {
  const h = harness(t)
  h.snapshot(1, { kind: 'turn.started' })
  h.receive({ t: 'delta', item: 's', reasoning: true, text: ' \n', off: 0 })
  assert.equal(h.flush().rows.length, 0)
  h.receive({ t: 'ev', seq: 2, ev: { kind: 'reasoning', item: 's', text: ' ' } })
  assert.equal(h.flush().rows.length, 0)
  h.stop()
})
