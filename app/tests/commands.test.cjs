const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, settle, screenshots } = require('./fixture.cjs')

const mod = process.platform === 'darwin' ? 'Meta+' : 'Control+'
const toggle = 'Control+Backquote'
const row = (page, id) => page.locator('.row[data-kind=thread][data-thread="' + id + '"]').first()
const active = page => page.locator('.pane[data-focused=true]')
const bar = page => page.locator('.command-bar[open]')
const focused = (page, thread) => page.locator('.pane[data-focused=true][data-thread="' + thread + '"]').waitFor()
const order = page => page.locator('.pane').evaluateAll(cards => cards.map(c => c.dataset.thread ?? null))

async function setup(t, count = 12) {
  const f = await fixture(t, count, '', undefined, true)
  const { page } = f
  await page.locator('.cm-content').waitFor()
  await page.evaluate(() => {
    const post = MessagePort.prototype.postMessage
    const decoder = new TextDecoder()
    window.calls = []
    window.saved = {}
    window.typed = []
    window.output = ''
    MessagePort.prototype.postMessage = function(message, ...args) {
      if (!window.port && message?.host === '') {
        window.port = this
        this.addEventListener('message', ({ data }) => {
          if (data?.t === 'res' && data.ok) {
            const cmd = window.calls.find(m => m.id === data.id)
            if (cmd?.op === 'prefs.put') window.saved[cmd.args.key] = cmd.args.value
          }
          if (data?.t === 'terminal' && data.frame.bytes) window.output += decoder.decode(data.frame.bytes, { stream: true })
        })
      }
      if (message?.t === 'cmd') window.calls.push(message)
      if (message?.t === 'terminal') window.typed.push([...message.bytes])
      post.call(this, message, ...args)
    }
  })
  const press = key => page.keyboard.press(key)
  const calls = op => page.evaluate(op => window.calls.filter(m => m.op === op), op)
  return { ...f, press, calls, ids: f.seeded.map(s => s.id) }
}

test('command bar, fuzzy match, split, MRU, Escape and IME', async t => {
  const f = await setup(t)
  const { page, press, ids: [a, b, c], errors } = f
  const box = page.locator('.cm-content')
  await box.focus()
  await page.evaluate(() => {
    const el = document.activeElement
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    for (const key of ['k', 'n', 's', 'Tab', '\\']) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true }))
    }
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  })
  assert.equal(await bar(page).count(), 0)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await press(mod + 'k')
  await bar(page).getByText(process.platform === 'darwin' ? '⌘N' : 'Ctrl+N').waitFor()
  assert.equal(await bar(page).evaluate(el => getComputedStyle(el).animationName), 'pop')
  await press('Escape')
  await page.locator('.command-input').waitFor({ state: 'detached' })
  assert.ok(await box.evaluate(el => el === document.activeElement))
  await page.locator('.search').click()
  await bar(page).getByRole('combobox').fill('shpfx')
  await press('ArrowDown')
  await press('Enter')
  await focused(page, a)
  await press(mod + 'k')
  await bar(page).getByRole('combobox').fill('rvwr')
  await press('ArrowDown')
  await press(mod + 'Enter')
  await focused(page, b)
  assert.deepEqual(await order(page), [a, b])
  await press(mod + '1')
  await focused(page, a)
  await press(mod + '9')
  await focused(page, b)
  await press(mod + '\\')
  await bar(page).getByPlaceholder('在右边分屏').waitFor()
  assert.deepEqual(await order(page), [a, b])
  await press('Escape')
  assert.deepEqual(await order(page), [a, b])
  await press(mod + '\\')
  await bar(page).getByRole('combobox').fill('tests')
  await press('ArrowDown')
  await press('Enter')
  await focused(page, c)
  assert.deepEqual(await order(page), [a, b, c])
  await press(mod + 'k')
  await page.mouse.move(20, 80)
  await screenshots(f, 'commands')
  await press('Escape')
  await page.keyboard.down('Control')
  await press('Tab')
  const chosen = bar(page).locator('[aria-selected=true]')
  assert.equal(await chosen.getAttribute('data-thread'), b)
  await focused(page, c)
  await press('Tab')
  assert.equal(await chosen.getAttribute('data-thread'), a)
  await press('Shift+Tab')
  assert.equal(await chosen.getAttribute('data-thread'), b)
  await screenshots(f, 'recent')
  await page.keyboard.up('Control')
  await focused(page, b)
  await press('Control+Tab')
  await focused(page, c)
  await press(mod + 'w')
  await focused(page, b)
  await press(mod + 'w')
  await focused(page, a)
  await press(mod + 'w')
  await page.locator('[data-new] .cm-content').waitFor()
  await press(mod + 'w')
  assert.deepEqual(await order(page), [null])
  assert.deepEqual(errors, [])
})

test('new task handoff, remembered destination and immediate create', async t => {
  const f = await setup(t)
  const { page, press, calls, errors } = f
  await press(mod + 'k')
  await bar(page).getByRole('combobox').fill('缺少目录')
  await press('Enter')
  const box = page.locator('[data-new] .cm-content')
  await box.getByText('缺少目录').waitFor()
  assert.deepEqual(await calls('thread.create'), [])
  await press(mod + 'a')
  await press('Backspace')
  await page.locator('[data-field=cwd]').click()
  const cwd = process.platform === 'win32' ? 'C:\\project' : '/project'
  await page.getByLabel('工作目录').fill(cwd)
  await press('Enter')
  await page.locator('[data-field=model]').click()
  await page.getByText('echo-plus', { exact: true }).click()
  await press(mod + 'k')
  const task = '检查运费计算的边界条件'
  await bar(page).getByRole('combobox').fill(task)
  await bar(page).getByText('本机 · fake · ' + cwd).waitFor()
  await screenshots(f, 'commands-new')
  await press('Tab')
  await box.getByText(task).waitFor()
  await page.keyboard.insertText('。')
  await box.getByText(task + '。').waitFor()
  await press(mod + 'k')
  await bar(page).getByRole('combobox').fill('直接创建')
  await press('Enter')
  await active(page).locator('.user-message').getByText('直接创建').waitFor()
  assert.equal((await order(page)).length, 1)
  const [create] = await calls('thread.create')
  assert.equal(create.args.harness, 'fake')
  assert.equal(create.args.cwd, cwd)
  assert.equal(create.args.model, 'echo-plus')
  assert.deepEqual(create.args.parts, [{ kind: 'text', text: '直接创建' }])
  assert.deepEqual(errors, [])
})

test('inbox navigates without resolving, keyboard decisions and interrupt use the observed turn', async t => {
  const { page, cli, press, calls, ids: [a, b], errors } = await setup(t)
  cli('send', a, 'script:approve')
  await page.locator('.row[data-kind=request]').waitFor()
  await press(mod + 'k')
  await bar(page).getByRole('combobox').fill('npm test')
  await press('ArrowDown')
  await press('Enter')
  await focused(page, a)
  await page.locator('.decision button:focus').getByText('拒绝').waitFor()
  assert.deepEqual(await calls('request.resolve'), [])
  await press('Tab')
  await page.locator('.decision .confirm:focus').waitFor()
  await press('Enter')
  await page.locator('.decision').waitFor({ state: 'detached' })
  assert.equal((await calls('request.resolve'))[0].args.resolution.allow, true)
  cli('send', b, 'first')
  cli('send', b, 'script:approve')
  await row(page, b).click()
  await active(page).locator('.decision').waitFor()
  await press(mod + '.')
  await active(page).locator('.turn').filter({ hasText: '已打断' }).waitFor()
  assert.deepEqual((await calls('thread.interrupt'))[0].args, { thread: b, turn: 2 })
  await press(mod + '.')
  assert.equal((await calls('thread.interrupt')).length, 1)
  cli('send', a, 'script:ask')
  await page.locator('.row[data-kind=request]').waitFor()
  await press(mod + 'k')
  await bar(page).getByRole('combobox').fill('发布设置')
  await press('ArrowDown')
  await press('Enter')
  await active(page).locator('.decision .confirm:focus[aria-disabled=true]').waitFor()
  await press('Enter')
  await active(page).locator('.decision input:focus').waitFor()
  assert.equal((await calls('request.resolve')).length, 1)
  assert.deepEqual(errors, [])
})

test('2,000 real summaries, cold open and per-keystroke search through layout', async t => {
  const { page, errors } = await setup(t, 2000)
  await page.locator('.thread').first().waitFor()
  await settle(page)
  const timing = await page.evaluate(async mac => {
    const tasks = []
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(e => e.duration)))
    observer.observe({ type: 'longtask' })
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const now = () => performance.now()
    const start = now()
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key: 'k', ctrlKey: !mac, metaKey: mac,
    }))
    await Promise.resolve()
    const box = document.querySelector('.command-bar[open] input')
    if (!box || document.activeElement !== box) throw Error('bar did not take focus')
    const opened = now() - start
    const samples = []
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    let text = ''
    for (const ch of 'thread-0123') {
      await frame()
      const before = now()
      setter.call(box, text += ch)
      box.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' }))
      await Promise.resolve()
      const rows = document.querySelectorAll('.command-results [role=option]')
      if (!rows[0].textContent.includes(text) || rows.length > 50) throw Error('stale results')
      rows[rows.length - 1].getBoundingClientRect()
      samples.push(now() - before)
    }
    await frame()
    await frame()
    observer.disconnect()
    return { opened, samples, tasks }
  }, process.platform === 'darwin')
  t.diagnostic(JSON.stringify(timing))
  assert.ok(timing.opened < 50)
  assert.ok(Math.max(...timing.samples) < 16.7)
  assert.deepEqual(timing.tasks, [])
  assert.deepEqual(errors, [])
})

// Copy from xterm's real selection, without touching the user's clipboard.
// This checks the rendered buffer even when WebGL doesn't create DOM rows.
async function terminalText(page) {
  const screen = page.locator('.xterm-screen')
  const { x, y, width, height } = await screen.boundingBox()
  await page.mouse.move(x + 1, y + 2)
  await page.mouse.down()
  await page.mouse.move(x + width - 4, y + height - 4, { steps: 5 })
  await page.mouse.up()
  const result = await page.locator('.xterm-helper-textarea').evaluate(el => {
    const clipboardData = new DataTransfer()
    el.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }))
    return clipboardData.getData('text/plain')
  })
  await screen.click({ position: { x: 8, y: 3 } })
  return result
}

test('fake terminal: load, fit, bytes, retained view, timeout, reconnect, channel errors', async t => {
  const f = await setup(t)
  const { page, press, calls, ids: [a, b], cli, errors, stop, start } = f
  cli('send', b, 'script:tools')
  await row(page, a).click({ button: 'right' })
  await page.getByRole('button', { name: '在终端打开' }).click()
  await page.waitForFunction(() => window.output.includes('[resize '))
  assert.equal((await calls('thread.load')).length, 1)
  assert.equal((await calls('term.open')).length, 1)
  assert.equal(await active(page).locator('.composer').count(), 0)
  assert.match(await terminalText(page), /会话已就绪.*セッション開始/)
  await page.keyboard.type('echo')
  await press('Enter')
  await page.waitForFunction(() => window.output.includes('echo\r\n'))
  assert.match(await terminalText(page), /echo/)
  await row(page, b).click({ modifiers: ['Control'] })
  await page.locator('.turn').waitFor()
  await page.waitForFunction(() => window.calls.filter(c => c.op === 'term.resize').length >= 2)
  await screenshots(f, 'terminal')
  const width = (await calls('term.resize')).at(-1).args.cols
  const gap = page.locator('.gap')
  const r = await gap.boundingBox()
  await page.mouse.move(r.x + r.width / 2, 250)
  await page.mouse.down()
  await page.mouse.move(r.x + r.width / 2 + 60, 250, { steps: 5 })
  await page.waitForFunction(w => window.calls.filter(c => c.op === 'term.resize').at(-1).args.cols > w, width)
  await page.mouse.up()
  await press(mod + '1')
  await page.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' })
  // Advance only the retention timer. Leave the real daemon heartbeat alone.
  await page.evaluate(() => {
    const timer = window.setTimeout
    window.setTimeout = (fn, ms, ...args) => {
      const handle = timer(fn, ms, ...args)
      if (ms === 30000) window.expire = () => { clearTimeout(handle); fn() }
      return handle
    }
  })
  await press(toggle)
  await active(page).locator('.cm-content').waitFor()
  await press(toggle)
  await page.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' })
  await page.keyboard.type('retained')
  await page.waitForFunction(() => window.output.includes('retained'))
  assert.equal((await calls('term.open')).length, 1)
  assert.equal((await calls('term.close')).length, 0)
  await press(toggle)
  await active(page).locator('.cm-content').waitFor()
  await page.evaluate(() => window.expire())
  await page.waitForFunction(() => window.calls.some(c => c.op === 'term.close'))
  await press(toggle)
  await page.waitForFunction(() => window.output.split('retained').length === 3)
  assert.equal((await calls('term.open')).length, 2)
  await page.evaluate(() => {
    window.output = ''
    new MutationObserver(() => {
      if (document.querySelector('.terminal-overlay')?.textContent === '重连中…') window.disconnected = true
    }).observe(document.querySelector('.terminal-view'), { subtree: true, childList: true, characterData: true })
  })
  await stop()
  await start()
  await page.waitForFunction(() => window.disconnected && window.output.includes('[resize '))
  const opens = await calls('term.open')
  assert.equal(opens.length, 3)
  assert.notEqual(opens[1].id, opens[2].id)
  const after = await terminalText(page)
  assert.equal(after.split('会话已就绪').length, 2)
  assert.doesNotMatch(after, /retained/)
  await page.evaluate(() => {
    const channel = window.calls.filter(c => c.op === 'term.resize').at(-1).args.channel
    window.port.dispatchEvent(new MessageEvent('message', { data: {
      t: 'terminal', host: '', frame: { channel, error: '通道已断开' },
    } }))
  })
  await page.getByRole('button', { name: '重新连接' }).click()
  await page.locator('.terminal-overlay').waitFor({ state: 'detached' })
  assert.equal((await calls('term.open')).length, 4)
  await page.keyboard.type('/exit')
  await press('Enter')
  await page.locator('.terminal-overlay').filter({ hasText: '终端已退出' }).waitFor()
  await page.getByRole('button', { name: '重新打开' }).click()
  await page.locator('.terminal-overlay').waitFor({ state: 'detached' })
  assert.equal((await calls('term.open')).length, 5)
  await page.keyboard.type('reopened')
  await page.waitForFunction(() => window.output.includes('reopened'))
  assert.match(await terminalText(page), /会话已就绪.*セッション開始[\s\S]*reopened/)
  await page.waitForFunction(() => window.saved.layout?.panes[0].view === 'terminal' && window.saved.layout.focused === 0)
  await page.reload()
  await active(page).locator('.xterm-screen').waitFor()
  await page.locator('.terminal-overlay').waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('terminal-only slash commands and application shortcut ownership', async t => {
  const { page, press, calls, ids: [a, b], errors } = await setup(t)
  await row(page, b).click()
  await row(page, a).click({ modifiers: ['Control'] })
  await active(page).locator('.cm-content').focus()
  await page.keyboard.insertText('/hel')
  await page.getByRole('option').filter({ hasText: '在终端打开' }).waitFor()
  await press('Enter')
  await page.waitForFunction(() => window.output.includes('/help'))
  assert.deepEqual(await page.evaluate(() => window.typed), [Array.from(Buffer.from('/help'))])
  await page.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' })
  for (const k of ['w', 's', 'c']) await press('Control+' + k)
  await page.waitForFunction(() => window.typed.length >= 4)
  assert.deepEqual(await page.evaluate(() => window.typed.slice(1)), [[23], [19], [3]])
  assert.deepEqual(await order(page), [b, a])
  assert.equal(await page.locator('[data-collapsed=true]').count(), 0)
  await press(mod + 'k')
  await bar(page).waitFor()
  await press('Escape')
  await press(mod + '\\')
  await bar(page).getByPlaceholder('在右边分屏').waitFor()
  await press('Escape')
  await press(mod + '.')
  assert.deepEqual(await calls('thread.interrupt'), [])
  await press(mod + 'Alt+ArrowLeft')
  await focused(page, b)
  await press(mod + '9')
  await focused(page, a)
  await press('Control+Tab')
  await focused(page, b)
  await press('Control+Tab')
  await focused(page, a)
  await press(mod + 'n')
  await page.locator('.pane[data-new] .cm-content').waitFor()
  assert.equal(await page.evaluate(() => window.typed.length), 4)
  await press(mod + '2')
  await press(toggle)
  await active(page).locator('.cm-content').waitFor()
  await active(page).locator('.cm-placeholder').waitFor()
  assert.deepEqual(errors, [])
})

test('number keys through eight, last pane, saved recent order and command actions', async t => {
  const { page, press, errors } = await setup(t)
  const ids = await page.locator('.row[data-kind=thread]').evaluateAll(rows => rows.slice(0, 10).map(r => r.dataset.thread))
  for (const [i, id] of ids.entries()) {
    await row(page, id).click({ modifiers: i ? ['Control'] : [] })
    await focused(page, id)
  }
  for (let n = 1; n <= 8; n++) {
    await press(mod + n)
    await focused(page, ids[n - 1])
  }
  await press(mod + '9')
  await focused(page, ids[9])
  await page.waitForFunction(([last, previous]) =>
    window.saved.recent?.[0].thread === last && window.saved.recent[1].thread === previous &&
    window.saved.layout?.focused === 9, [ids[9], ids[7]])
  await page.reload()
  await focused(page, ids[9])
  await press('Control+Tab')
  await focused(page, ids[7])
  async function command(name) {
    await press(mod + 'k')
    await bar(page).getByRole('combobox').fill(name)
    await bar(page).getByText(name, { exact: true }).click()
  }
  await command('改名')
  await page.getByLabel('线程名').fill('重命名验证')
  await press('Enter')
  await active(page).getByText('重命名验证').waitFor()
  await command('置顶')
  await page.locator('.row[data-kind=pinned]').waitFor()
  await command('取消置顶')
  await page.locator('.row[data-kind=pinned]').waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('instance without a terminal has no menu entry, switch or shortcut', async t => {
  const { page, seeded, errors } = await fixture(t, 8)
  const first = row(page, seeded[0].id)
  await first.click()
  await page.locator('.composer[data-thread] .cm-content').waitFor()
  await page.keyboard.press(toggle)
  assert.equal(await page.locator('.view-switch, .terminal-view').count(), 0)
  await first.click({ button: 'right' })
  await page.locator('.menu[open]').waitFor()
  assert.equal(await page.getByText('在终端打开').count(), 0)
  assert.deepEqual(errors, [])
})
