const { createConnection } = require('node:net')
const { Client } = require('../dist/main/client')
const { profileID } = require('../dist/main/preferences')
const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { resolve, join } = require('node:path')
const { _electron } = require('playwright')
const { address } = require('../dist/main/transport')

const exe = process.platform === 'win32' ? '.exe' : ''
const binary = resolve(process.env.LUMI_BIN || 'resources/lumid' + exe)

// Echo has no way to issue a request. Overlay only its Submit/Resolve methods
// in the test build. Use real bus events and persist the adapter's decision so
// a disappearing row alone cannot count as a successful approval.
function buildApprovalFixture(dir) {
  const source = resolve('../internal/adapter/fake/fake.go')
  const begin = 'if !in.Steer {'
  const submit = 's.Emit(core.Event{Kind: core.EvTextDelta,'
  const resolved = 's.Emit(core.Event{Kind: core.EvRequestResolved,'
  const original = fs.readFileSync(source, 'utf8')
  if (![begin, submit, resolved].every(text => original.includes(text))) throw Error('fake adapter changed')
  const overlay = join(dir, 'overlay.json')
  const file = join(dir, 'fake.go')
  // Simulate a client that emits neither turn.started nor input until it
  // gets its first response. The test releases it after inspecting the UI.
  const gated = original.replace('"slices"', '"slices"\n "os"\n "time"').replace(begin, `
    if in.Text == "fail-before-receipt" {
      if _, err := os.Stat(os.Getenv("LUMI_HOME") + "/release-input"); err != nil { return err }
    }
    if strings.HasPrefix(in.Text, "hold-receipt") {
      for {
        if _, err := os.Stat(os.Getenv("LUMI_HOME") + "/release-input"); err == nil { break }
        select {
        case <-ctx.Done(): return ctx.Err()
        case <-time.After(10*time.Millisecond):
        }
      }
    }
    ` + begin)
  fs.writeFileSync(file, gated.replace(submit, `
    if from, ok := strings.CutPrefix(in.Text, "batch "); ok {
      a, b := core.NewMessageID(), core.NewMessageID()
      s.Emit(core.Event{Kind:core.EvInput, Origin:core.OriginAgent, Markers:[]core.MessageID{a,b},
        Delivered:[]core.Delivered{
          {ID:a, From:core.ThreadID(from), Kind:"reply", Text:"检查完成"},
          {ID:b, From:core.ThreadID(from), Kind:"reply", Text:"已经**通过验证**"},
        }})
      s.finish("收到两条消息")
      return nil
    }
    switch in.Text {
    case "run": return nil
    case "approval-history":
      s.script(ctx, "script:approve")
      s.script(ctx, "script:long 70")
      return nil
    case "long-approval":
      s.Emit(core.Event{Kind:core.EvRequest, Request:&core.Request{
        ID:"long", Kind:core.RequestPermission, Title:"Inspect generated changes", Detail:strings.Repeat("review 界 ", 110000)+"INCLUDE ALL DETAILS"}})
      return nil
    case "approval":
      s.Emit(core.Event{Kind:core.EvRequest, Request:&core.Request{
        ID:"check", Kind:core.RequestPermission, Title:"go test ./...", Detail:"运行迁移测试"}})
      return nil
    case "questions", "questions-while-working":
      s.Emit(core.Event{Kind:core.EvRequest, Request:&core.Request{
        ID:"ask", Kind:core.RequestQuestion, Title:"发布说明", Questions:[]core.Question{
          {ID:"version", Text:"发布到哪个版本？"}, {ID:"keep", Text:"保留旧版说明吗？"}}}})
      if in.Text == "questions-while-working" {
        s.Emit(core.Event{Kind:core.EvMessage, ItemID:"later", Text:strings.Repeat("先检查其余文件。\\n\\n", 20)+"其余文件没有问题。"})
      }
      return nil
    }
    ` + submit).replace(resolved, `
      decision := "denied"
      if r.Allow { decision = "allowed" }
      s.Emit(core.Event{Kind:core.EvMessage, ItemID:"decision", Text:decision})
      ` + resolved))
  fs.writeFileSync(overlay, JSON.stringify({ Replace: { [source]: file } }))
  const out = join(dir, 'lumid-test' + exe)
  execFileSync('go', ['build', '-overlay', overlay, '-o', out, '../cmd/lumid'])
  return out
}

function daemon(env) {
  let server
  const { LUMI_HOME: dir, LUMI_BIN: bin } = env
  async function start() {
    server = spawn(bin, ['serve'], { env, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true })
    const { setTimeout: delay } = require('node:timers/promises')
    for (let i = 0; i < 200 && server.exitCode === null; i++) {
      const socket = createConnection(address(dir))
      try {
        await once(socket, 'connect')
        socket.destroy()
        return
      } catch { await delay(30) }
    }
    throw Error('lumid did not listen')
  }
  async function stop() {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit')
      server.kill('SIGKILL')
      await exit
    }
  }
  return { start, stop }
}

// Read the actual ledger through a second connection, independent of the renderer.
async function connect(t, dir, desktop = dir) {
  const ready = Promise.withResolvers()
  const client = new Client(() => {
    const socket = createConnection(address(dir))
    return { input: socket, output: socket, close: () => socket.destroy() }
  }, update => {
    if (update.state === 'online') ready.resolve()
    if (update.error) ready.reject(Error(update.error))
  }, profileID(resolve(desktop, 'profile')))
  t.after(() => client.close())
  client.start()
  await ready.promise
  return client
}

async function snapshot(dir, topic, draft) {
  const { promise, resolve, reject } = Promise.withResolvers()
  const client = new Client(() => {
    const socket = createConnection(address(dir))
    return { input: socket, output: socket, close: () => socket.destroy() }
  }, update => {
    if (draft && update.state === 'online') resolve(client.command('draft.get', { thread: draft }).then(value => value.parts))
    if (update.t === 'snapshot') resolve(update.data)
    if (update.t === 'connection' && update.error) reject(Error(update.error))
  }, profileID(join(dir, 'profile')))
  if (topic) client.subscribe(topic)
  client.start()
  const timer = setTimeout(() => reject(Error('snapshot timeout')), 5000)
  try { return await promise } finally { clearTimeout(timer); client.close() }
}

async function fixture(t, count = 0, devURL = '', prepare, { seed = 'flat', idleUnloadSeconds, instances = [], scale = 1 } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lumi-ui-'))
  let app, service
  t.after(async () => {
    try { await app?.close() } finally {
      try { await service?.stop() } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) }
    }
  })
  const bin = count === 30 || seed === 'relations' ? buildApprovalFixture(dir) : binary
  const env = {
    ...process.env, LUMI_FAKE: '1', LUMI_HOME: dir, LUMI_BIN: bin,
    LUMI_DEV_URL: devURL,
  }
  delete env.ELECTRON_RUN_AS_NODE
  const profile = join(dir, 'profile')
  fs.mkdirSync(profile)
  fs.writeFileSync(join(profile, 'window.json'), JSON.stringify({ width: 1200, height: 720 }))
  fs.writeFileSync(join(dir, 'config.json'), JSON.stringify({
    default: 'fake', idleUnloadSeconds, instances: [{ id: 'fake', harness: 'fake', color: '#d97a4a' }, ...instances],
  }))
  const seeded = count ? JSON.parse(execFileSync('go', ['run', './tests/seed.go', String(count), seed], { env })) : []
  const cli = (...args) => execFileSync(bin, args, { env, encoding: 'utf8', timeout: 10000 }).trim()
  // Never browse the developer's home in a screenshot or a picker test.
  const home = join(dir, 'home')
  fs.mkdirSync(home)
  service = daemon({ ...env, HOME: home, USERPROFILE: home,
    CODEX_HOME: join(dir, 'codex'), CLAUDE_CONFIG_DIR: join(dir, 'claude') })
  const { start, stop } = service
  await start()
  await prepare?.(cli, env, seeded)
  if (count === 30) {
    for (const [i, task] of ['echo', 'run', 'echo', 'approval', 'questions'].entries()) {
      cli('send', seeded[i].id, task)
    }
  }
  const errors = []
  async function launch() {
    await app?.close()
    app = await _electron.launch({
      args: ['--force-device-scale-factor=' + scale, '--user-data-dir=' + join(dir, 'profile'), '.'], env, timeout: 25000,
    })
    const page = await app.firstWindow()
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
    await page.locator('.dot[data-state=online]').waitFor()
    return page
  }
  const page = await launch()
  return { get app() { return app }, page, launch, start, stop, cli, errors, seeded, dir, home }
}

async function startResize({ app, page }) {
  // A real cursor moving over or leaving the Electron window reports no
  // buttons and releases Chromium's capture mid-drag. Playwright's moves
  // carry the left button. Isolate just this gesture from desktop motion.
  await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents
    function isolate(event, mouse) {
      if (mouse.type === 'mouseUp') contents.off('before-mouse-event', isolate)
      if (mouse.button === 'none' && (mouse.type === 'mouseMove' || mouse.type === 'mouseLeave')) event.preventDefault()
    }
    contents.on('before-mouse-event', isolate)
  })
  await page.mouse.down()
}

async function assertApprovalAlignment(scope) {
  const rects = await scope.locator('.decision-controls').evaluate(group =>
    Array.from(group.children, child => {
      const { top, bottom, left, right } = child.getBoundingClientRect()
      return { top, bottom, left, right }
    }))
  const [input, deny, allow] = rects
  assert.equal(rects.length, 3)
  assert.equal(deny.top, allow.top)
  assert.equal(deny.bottom, allow.bottom)
  assert.ok(deny.right < allow.left)
  if (input.bottom <= deny.top) {
    assert.ok(input.left < deny.left)
    assert.equal(input.right, allow.right)
  } else {
    assert.equal(input.top, deny.top)
    assert.equal(input.bottom, deny.bottom)
    assert.ok(input.right < deny.left)
  }
}

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready
    await Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {})))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
}

// Never publish the test machine's hostname, including after a reload.
const screenshotStyle = `
  .row[data-kind=machine] .name { font-size: 0 }
  .settings .local-host { display: none }
  .composer-settings [data-field=host] bdi, .launch-path bdi { display: none }
  .composer-settings [data-field=host] span::after { content: "本机" }
  .launch-path::after { content: "~" }
  .command-destination bdi { display: none }
  .command-destination::after { content: "本机 · fake · ~/shipping" }
  .settings .machine-details span, .settings .settings-foot { font-size: 0 }
  .settings .machine-details span::after { content: "~/.lumi"; font-size: 12px }
  .settings .settings-foot::after { content: "环境变量、启动参数等高级选项请在 ~/.lumi/config.json 中编辑，重启 lumid 后生效。"; font-size: 12px }
  .row[data-kind=machine] .name::after { content: "本机"; font-size: 12px }
`
async function screenshots({ app, page }, name, width = 1200) {
  for (const theme of ['light', 'dark']) {
    await app.evaluate(({ nativeTheme }, value) => { nativeTheme.themeSource = value }, theme)
    await page.emulateMedia({ colorScheme: theme })
    await page.waitForFunction(value => matchMedia('(prefers-color-scheme: ' + value + ')').matches, theme)
    await settle(page)
    const png = await page.screenshot({ path: process.env.LUMI_SCREENSHOTS === '1' && 'screenshots/' + name + '-' + theme + '.png',
      scale: 'css', animations: 'disabled', style: screenshotStyle })
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, 720])
  }
}

// Delay delivery to the renderer, after lumid has already processed the request.
async function holdReply(page, operation, skip = 0) {
  await page.evaluate(({ operation, skip }) => {
    const post = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function(message, ...args) {
      if (message?.op === operation || message?.t === operation || message?.t === 'sub' && message.topic === operation) {
        if (skip-- > 0) return post.call(this, message, ...args)
        MessagePort.prototype.postMessage = post
        const receive = this.onmessage
        this.onmessage = event => {
          const { data } = event
          const match = message.t === 'sub'
            ? data.update?.t === 'snapshot' && data.update.topic === operation
            : data.t === 'res' && data.id === message.id
          if (!match) return receive.call(this, event)
          this.onmessage = receive
          window.release = patch => receive.call(this, patch ? { data: { ...data, ...patch } } : event)
        }
      }
      post.call(this, message, ...args)
    }
  }, { operation, skip })
}

async function pasteImage(page, wait = true) {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 128
    canvas.height = 88
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#f9e4d7'
    ctx.fillRect(0, 0, 128, 88)
    ctx.fillStyle = '#fff'
    ctx.fillRect(12, 12, 104, 64)
    ctx.fillStyle = '#d97a4a'
    for (const [i, height] of [12, 28, 20, 44, 32].entries()) ctx.fillRect(24 + i * 17, 68 - height, 12, height)
    const png = await new Promise(resolve => canvas.toBlob(resolve))
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
  })
  await page.keyboard.press('Control+v')
  if (wait) await page.locator('.composer .chip[data-kind=image] img').waitFor()
}

module.exports = { assertApprovalAlignment, connect, daemon, fixture, snapshot, settle, startResize, pasteImage, screenshots, screenshotStyle, holdReply }
