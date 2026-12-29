let base

async function post($, kind, data) {
  await $.http.fetch(base + 'event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind, ...data }),
  })
}

async function run($, c) {
  try {
    if (c.marker) {
      // Mid-turn deliveries are queued_command attachments. The ordinary
      // text-only transcript omits them, including after a resume.
      const rows = await $.session.messages({ as: 'api' })
      if (!Array.isArray(rows)) throw new Error(rows.deny)
      // The API can merge the reminder into the preceding tool_result.
      const found = rows.some(row => row.role === 'user' &&
        JSON.stringify(row.content).includes(c.marker))
      await post($, 'result', { id: c.id, found })
    } else {
      const r = await $.prompt.submit(c.args)
      if (r.drop) {
        const stopped = r.drop.includes('the session was stopped and nobody has sent input since')
        const paste = stopped && c.args.asUser && !(await $.prompt.read()).text
        await post($, 'result', { id: c.id, error: r.drop, paste })
      } else {
        await post($, 'result', { id: c.id, text: r.text })
      }
    }
  } catch (e) {
    await post($, 'result', { id: c.id, error: String(e?.message ?? e) })
  }
}

async function poll($) {
  // session.start can fire before Claude has loaded the command-line MCP
  // servers. Otherwise the very first prompt has no Lumi tools.
  let mcp
  for (let i = 0; i < 40; i++) {
    mcp = await $.mcp.connect('lumi')
    if (mcp.isConnected) break
    await $.clock.sleep(100)
  }
  if (!mcp.isConnected) await post($, 'notice', { text: mcp.message })
  await post($, 'ready', { id: await $.session.id() })
  for (;;) {
    try {
      const r = await $.http.fetch(base + 'poll')
      if (r.text) run($, JSON.parse(r.text))
    } catch {
      await $.clock.sleep(500)
    }
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    base = await $.env.get('LUMI_BRIDGE')
    $.clock.after(10, () => { poll($) })
    return next(e)
  })
  on('session.state', ($, e, next) => {
    post($, 'state', { status: e.status })
    return next(e)
  })
  on('session.append', { door: ['prompt', 'delivery', 'command'] }, async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined && r.message?.role === 'user') {
      const text = r.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      await post($, 'input', { text, source: e.origin.kind, plugin: e.origin.name })
    }
    return r
  })
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await post($, 'start', { turn: e.turnId })
    return next(e)
  })
  on('turn.step', async function* ($, e, next) {
    const it = next(e)
    const item = e.turnId + ':' + e.index
    for (;;) {
      const r = await it.next()
      if (r.done) {
        if (e.agentId === undefined && r.value.answer) {
          await post($, 'message', { turn: e.turnId, item, text: r.value.answer })
        }
        return r.value
      }
      if (e.agentId === undefined && r.value.kind === 'text') {
        await post($, 'delta', { turn: e.turnId, item, text: r.value.text })
      }
      yield r.value
    }
  })
  on('tool.call', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const tool = e.tool
    const item = e.tool_use_id
    const detail = String(e.command ?? e.file_path ?? e.description ?? e.pattern ?? '')
    await post($, 'tool', { item, tool, text: detail.split('\n')[0].slice(0, 180) })
    const r = await next(e)
    const status = r.deny ? 'denied' : r.isError ? 'error' : 'ok'
    await post($, 'toolEnd', { item, tool, status, text: (r.deny ?? r.text ?? '').slice(-2048) })
    return r
  })
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      await post($, 'complete', { turn: e.turnId, reason: e.reason, text: e.answer, error: e.refusal?.explanation })
      const { context, rateLimits, promptCache } = await $.session.usage()
      await post($, 'usage', { turn: e.turnId, context, rateLimits, expires: promptCache?.expiresAt })
    }
    return next(e)
  })
}
