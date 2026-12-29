let base = ''
async function post($, kind, data) {
  try { await $.http.fetch(base + '/mod', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind, data }) }) } catch (err) {}
}
async function run($, c) {
  if (c.op === 'submit') return await $.prompt.submit(c.args)
  if (c.op === 'compact') return await $.session.compact()
  if (c.op === 'usage') return await $.session.usage()
  if (c.op === 'messages') return (await $.session.messages()).slice(-3)
  return { unknown: c.op }
}
async function one($, c) {
  try { const r = await run($, c); await post($, 'result', { id: c.id, r }) }
  catch (err) { await post($, 'error', { id: c.id, message: String(err && err.message || err) }) }
}
async function loop($) {
  await post($, 'hello', {})
  for (;;) {
    try { const r = await $.http.fetch(base + '/modpoll'); if (r.text) one($, JSON.parse(r.text)) }
    catch (err) { await $.clock.sleep(500) }
  }
}
export function register(on) {
  on('session.start', async ($, e, next) => {
    base = await $.env.get('MIMIMO_BASE')
    $.clock.after(10, () => { loop($) })
    return next(e)
  })
  on('turn.start', ($, e, next) => { post($, 'turn.start', { turnId: e.turnId }); return next(e) })
  on('turn.complete', ($, e, next) => { post($, 'turn.complete', { reason: e.reason, isAborted: e.isAborted, answer: e.answer, usage: e.usage }); return next(e) })
  on('turn.step', async function* ($, e, next) {
    const it = next(e)
    for (;;) {
      const r = await it.next()
      if (r.done) return r.value
      post($, 'chunk', r.value)
      yield r.value
    }
  })
}
