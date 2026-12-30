let base, sessionId
const hidden = new Set()
let overrides = {}

async function settings($) {
  const { value: mode } = await $.state.get({ plugin: 'engine', key: 'mode' })
  const model = await $.session.model()
  const config = await $.settings.read()
  return {
    model: overrides.model ?? model, mode,
    effort: overrides.effort ?? config.modelSettings?.[model]?.effortLevel ?? config.effortLevel,
  }
}

async function inventory($) {
  const commands = await $.command.list()
  const { value: servers } = await $.state.get({ plugin: 'engine', key: 'servers' })
  const tools = await $.tool.list()
  // summary estimates token counts locally. 'full' would make API calls.
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const breakdown = context.breakdown
  const owners = new Map(breakdown?.mcpTools.map(t => [t.name, t.serverName]))
  return {
    commands: commands.filter(c => !hidden.has(c.name)),
    skills: breakdown?.skills?.skillFrontmatter,
    servers,
    tools: tools.filter(t => t.mcp).map(t => ({ name: t.name, description: t.description, server: owners.get(t.name) })),
  }
}

async function post($, kind, data) {
  await $.http.fetch(base + 'event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind, ...data }),
  })
}

async function run($, c) {
  try {
    if (c.command) {
      const list = await $.command.list()
      if (hidden.has(c.command) || !list.some(x => x.name === c.command)) {
        return post($, 'result', { id: c.id, rejected: true, error: 'Unavailable command /' + c.command })
      }
    }
    if (c.query === 'list') {
      await post($, 'result', { id: c.id, inventory: await inventory($) })
    } else if (c.query === 'check') {
      const draft = await $.prompt.read()
      // read() alone also returns an empty string when a dialog holds
      // the keys. An empty insertion checks that the box can take input.
      const box = draft.text ? draft : await $.prompt.fill({ mode: 'insert', text: '' })
      if (!box.text && !box.isFilled) throw new Error('Composer unavailable: ' + (box.refusal ?? 'blocked'))
      await post($, 'result', { id: c.id, draft: !!box.text, ...await settings($) })
    } else if (c.query === 'configure') {
      overrides = c.settings
      await post($, 'result', { id: c.id, ...await settings($) })
    } else if (c.marker) {
      // Mid-turn deliveries are queued_command attachments. The ordinary
      // text-only transcript omits them, including after a resume.
      const rows = await $.session.messages({ as: 'api' })
      if (!Array.isArray(rows)) throw new Error(rows.deny)
      // The API can merge the reminder into the preceding tool_result.
      const found = rows.some(row => row.role === 'user' &&
        JSON.stringify(row.content).includes(c.marker))
      await post($, 'result', { id: c.id, found })
    } else if (c.command) {
      // An empty return does not confirm that the input was stored.
      // session.append carries the command envelope separately from its expansion.
      const result = await $.command.run({ command: c.command, args: c.args.text })
      if (result.text) await post($, 'notice', { text: result.text })
    } else {
      const r = await $.prompt.submit(c.args)
      if (r.drop) {
        const stopped = r.drop.includes('the session was stopped and nobody has sent input since')
        const paste = stopped && c.args.asUser && !(await $.prompt.read()).text
        await post($, 'result', { id: c.id, error: r.drop, rejected: !paste, paste })
      } else {
        await post($, 'result', { id: c.id, text: r.text })
      }
    }
  } catch (e) {
    const error = String(e?.message ?? e)
    // The host rejects slash commands before prompt.submit can enqueue them.
    const rejected = error.includes('prompt.submit:') && error.endsWith('(host check)')
    await post($, 'result', { id: c.id, error, rejected })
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
  sessionId = await $.session.id()
  await post($, 'ready', { id: sessionId, ...await settings($) })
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
  on('command.describe', async ($, e, next) => {
    const r = await next(e)
    if (r.isHidden) hidden.add(e.command)
    else hidden.delete(e.command)
    return r
  })
  on('session.start', async ($, e, next) => {
    base = await $.env.get('LUMI_BRIDGE')
    overrides = JSON.parse(await $.env.get('LUMI_STEP_SETTINGS'))
    $.clock.after(10, () => { poll($) })
    return next(e)
  })
  on('session.state', async ($, e, next) => {
    // /clear can switch IDs without firing session.start again (2.1.358).
    if (sessionId && e.status === 'idle') {
      const id = await $.session.id()
      if (id !== sessionId) {
        sessionId = id
        await post($, 'ready', { id, ...await settings($) })
      }
    }
    post($, 'state', { status: e.status })
    return next(e)
  })
  on('session.append', { door: ['prompt', 'delivery', 'command'] }, async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined && r.message?.role === 'user') {
      const text = r.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      await post($, 'input', { text, source: e.origin.kind, plugin: e.origin.name, door: e.door, meta: r.message.isMeta })
    }
    return r
  })
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await post($, 'start', { turn: e.turnId, ...await settings($) })
    return next(e)
  })
  on('turn.step', async function* ($, e, next) {
    // Reapply on every main-loop step, never to native subagents. /model
    // and /effort persist to the user's settings.json in 2.1.358.
    const it = next(e.agentId === undefined ? { ...e, ...overrides } : e)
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
    // An interrupt or API error can skip Stop. Keep a successful launch
    // until the next main-session Stop supplies a complete snapshot.
    const background = status === 'ok' && (e.run_in_background === true ||
      ['Monitor', 'ScheduleWakeup', 'CronCreate'].includes(tool))
    await post($, 'toolEnd', { item, tool, status, background, text: (r.deny ?? r.text ?? '').slice(-2048) })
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
