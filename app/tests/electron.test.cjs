const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { test } = require('node:test')
const { assertApprovalAlignment, fixture, settle, startResize, pasteImage, screenshots, screenshotStyle } = require('./fixture.cjs')

// Tracked files: rewrite them only when asked (LUMI_SCREENSHOTS=1).
const shots = process.env.LUMI_SCREENSHOTS === '1'

test('private lumid, renderer isolation, reconnect and resume', async t => {
  const f = await fixture(t)
  const { page, app, errors, cli, stop, start } = f
  assert.deepEqual(await page.evaluate(() => [typeof window.require, typeof window.process]), ['undefined', 'undefined'])
  const prefs = await app.evaluate(({ BrowserWindow }) => {
    const { nodeIntegration, contextIsolation, sandbox } = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences()
    return { nodeIntegration, contextIsolation, sandbox }
  })
  assert.deepEqual(prefs, { nodeIntegration: false, contextIsolation: true, sandbox: true })
  if (process.platform === 'win32') {
    assert.equal(await page.evaluate(() => navigator.windowControlsOverlay.visible), true)
  }
  await page.locator('.pane[data-new]').waitFor()
  await page.mouse.move(600, 340)
  await screenshots(f, 'first')
  const id = cli('new', '-H', 'fake', 'before')
  const row = page.locator('[data-thread="' + id + '"]')
  await row.waitFor()
  await page.locator('.thread[data-dim=false] .status[data-icon=unread]').waitFor({ state: 'attached' })
  await page.evaluate(() => {
    const tree = document.querySelector('aside')
    new MutationObserver(() => {
      if (tree.textContent.includes('重连中') && tree.querySelector('.thread[data-dim=true]')?.textContent.includes('状态未知')) window.sawDisconnect = true
    }).observe(tree, { subtree: true, childList: true, characterData: true })
  })
  await stop()
  await start()
  await page.waitForFunction(() => window.sawDisconnect)
  await page.locator('.dot[data-state=online]').waitFor()
  const next = cli('new', '-H', 'fake', 'after')
  await page.locator('[data-thread="' + next + '"]').waitFor()
  assert.equal(await row.count(), 1)
  assert.deepEqual(errors, [])
})

test('30 threads, approvals, keyboard, drag source, resize, collapse and peek', async t => {
  const f = await fixture(t, 30)
  const { page, errors, cli, seeded } = f
  const tree = page.getByRole('tree')
  const group = page.locator('[data-kind=recent]')
  const parent = page.locator('[data-kind=thread]').filter({ hasText: 'shipping-fix' })
  const request = page.locator('[data-kind=request]').filter({ hasText: 'migrate-db' })
  const keys = async (...list) => { for (const key of list) await page.keyboard.press(key) }
  const active = () => tree.evaluate(el => document.getElementById(el.getAttribute('aria-activedescendant'))?.textContent)
  await page.locator('[data-kind=attention] .badge').getByText('2').waitFor()
  await page.locator('[data-kind=thread]').filter({ hasText: 'reviewer' }).locator('.status[data-icon=running]').waitFor()
  assert.equal(await page.locator('[data-kind=thread]').count(), 30)
  // No input was sent to this seeded idle thread, so its session is unloaded.
  assert.equal(await page.locator('.thread').filter({ hasText: 'refactor auth' }).getAttribute('data-dim'), 'false')
  await parent.click()
  await request.hover()
  await request.getByText('允许').waitFor()
  await screenshots(f, 'threads')
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme })
    const ink = await page.locator('.badge, .actions .allow').evaluateAll(els => els.map(el => getComputedStyle(el).color))
    assert.deepEqual(ink, ['rgb(36, 24, 5)', 'rgb(36, 24, 5)'])
  }
  await keys('Control+b')
  await page.locator('[data-collapsed=true]').waitFor()
  await settle(page)
  // Hit the actual target once the outgoing sidebar no longer overlaps it.
  await page.locator('.edge').hover({ position: { x: 4, y: 230 } })
  await page.locator('[data-peek=true]').waitFor()
  await settle(page)
  await page.locator('aside').hover({ position: { x: 90, y: 133 } })
  await screenshots(f, 'peek')
  await page.mouse.move(550, 380)
  await page.locator('[data-peek=false]').waitFor()
  await keys('Control+b')
  await page.locator('[data-collapsed=false]').waitFor()
  await settle(page)
  assert.equal((await page.locator('aside').boundingBox()).width, 260)
  const handle = page.getByRole('separator')
  for (const [delta, w] of [[230, 400], [-280, 200], [60, 260]]) {
    const { x, y } = await handle.boundingBox()
    await page.mouse.move(x + 2, y + 150)
    await startResize(f)
    await page.locator('[data-resizing=true]').waitFor()
    await page.mouse.move(x + 2 + delta, y + 150)
    await page.mouse.up()
    await page.locator('[data-resizing=false]').waitFor()
    assert.equal((await page.locator('aside').boundingBox()).width, w)
  }
  await handle.press('ArrowRight')
  await handle.press('Shift+ArrowRight')
  assert.equal(await handle.getAttribute('aria-valuenow'), '320')
  await handle.press('Enter')
  assert.equal(await handle.getAttribute('aria-valuenow'), '260')
  await handle.press('ArrowLeft')
  await handle.dblclick()
  assert.equal(await handle.getAttribute('aria-valuenow'), '260')

  await group.click()
  assert.equal(await parent.count(), 0)
  await keys('ArrowRight')
  await page.locator('[data-kind=thread]').filter({ hasText: 'migrate-db' }).click()
  await keys('ArrowLeft')
  assert.equal(await active(), await group.textContent())
  await keys('ArrowRight')
  assert.equal(await active(), await page.locator('[data-kind=thread]').first().textContent())
  await keys('ArrowDown')
  const selected = await active()
  await keys('Enter')
  await page.waitForFunction(() => {
    const current = document.querySelector('.tree').getAttribute('aria-activedescendant')
    return document.getElementById(current)?.getAttribute('aria-selected') === 'true'
  })
  assert.equal(await tree.locator('[aria-selected=true]').textContent(), selected)
  await keys('ArrowLeft')
  assert.equal(await active(), await group.textContent())
  await page.evaluate(() => document.addEventListener('dragstart', e => {
    window.dragged = e.dataTransfer.getData('application/x-lumi-thread')
  }, { once: true }))
  const rect = await parent.boundingBox()
  await page.mouse.move(60, rect.y + 16)
  await page.mouse.down()
  await page.mouse.move(300, rect.y + 16, { steps: 8 })
  await page.mouse.up()
  assert.equal(await page.evaluate(() => window.dragged), seeded[0].id)

  await request.hover()
  await request.getByText('允许').click()
  await request.waitFor({ state: 'detached' })
  assert.equal(await page.locator('[data-kind=attention] .badge').textContent(), '1')
  assert.match(cli('log', seeded[3].id), /allowed/)
  cli('send', seeded[2].id, 'approval')
  const deny = page.locator('[data-kind=request]').filter({ hasText: 'tests' })
  await deny.hover()
  await deny.getByText('拒绝').click()
  await deny.waitFor({ state: 'detached' })
  assert.match(cli('log', seeded[2].id), /denied/)
  assert.deepEqual(errors, [])
})

test('approval labels agree throughout Electron', async t => {
  const { page, cli, seeded, errors } = await fixture(t, 30)
  const id = seeded[2].id
  await threadRow(page, id).click()
  cli('send', id, 'script:approve')
  const title = 'Shell: npm test'
  const item = page.locator('.row[data-kind=request][data-thread="' + id + '"]')
  await item.waitFor()
  assert.equal(await item.locator('.what').innerText(), title)
  assert.ok((await item.locator('.what').getAttribute('title')).includes(title))
  assert.equal(await item.locator('.allow').innerText(), '允许')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await page.locator('.command-request').filter({ hasText: title }).waitFor()
  await page.keyboard.press('Escape')
  const card = page.locator('.decision')
  await card.locator('strong').waitFor()
  assert.equal(await card.locator('strong').innerText(), title)
  await card.getByRole('button', { name: '允许' }).click()
  await page.locator('.notice').filter({ hasText: '已允许 · ' + title }).waitFor()
  await item.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('2,000 thread scroll in Electron', async t => {
  const { page, errors } = await fixture(t, 2000)
  const tree = page.getByRole('tree')
  await page.waitForFunction(() => document.querySelector('.rows').offsetHeight === 2001 * 32)
  await tree.focus()
  await page.keyboard.press('End')
  await page.waitForFunction(() => document.querySelector('.tree').scrollTop > 63000)
  // The active descendant is set once the last row has rendered.
  await page.waitForFunction(() => {
    const el = document.querySelector('.tree')
    return el === document.activeElement && !!el.getAttribute('aria-activedescendant')
  }, null, { timeout: 3000 }).catch(async () => {
    const state = await tree.evaluate(el => ({ focused: el === document.activeElement, active: document.activeElement?.className, desc: el.getAttribute('aria-activedescendant') }))
    assert.fail('tree not focused on the last row: ' + JSON.stringify(state))
  })
  await page.keyboard.press('Home')
  await page.waitForFunction(() => document.querySelector('.tree').scrollTop === 0)
  const measure = () => tree.evaluate(async el => {
    const next = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())))
    const rect = el.getBoundingClientRect()
    const frames = []
    const tasks = []
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(x => x.duration)))
    const distance = el.scrollHeight - el.clientHeight
    const steps = 180
    let blanks = 0, maxMounted = 0
    for (let i = 0; i < 10; i++) await next()
    observer.observe({ type: 'longtask' })
    let last = await next()
    for (let i = 1; i <= steps; i++) {
      el.scrollTop = distance * i / steps
      const time = await next()
      frames.push(time - last)
      last = time
      maxMounted = Math.max(maxMounted, el.querySelectorAll('[role=treeitem]').length)
      const row = document.elementFromPoint(rect.left + 50, rect.top + rect.height / 2)
      if (!row?.closest('[role=treeitem]')) blanks++
    }
    await next()
    observer.disconnect()
    frames.sort((a, b) => a - b)
    const p = q => Number(frames[Math.ceil(steps * q) - 1].toFixed(2))
    return { steps, distance, p50: p(.5), p95: p(.95), p99: p(.99), max: p(1), longTasks: tasks.length, blanks, maxMounted }
  })
  for (const [density, label, size] of [['default', '标准', 32], ['compact', '紧凑', 28], ['comfortable', '宽松', 36]]) {
    if (density !== 'default') {
      await tree.evaluate(el => { el.scrollTop = 1000 * el.querySelector('.row.thread').offsetHeight + 5 })
      await settle(page)
      await page.locator('aside [aria-label=设置]').click()
      await page.locator('.settings').getByText(label, { exact: true }).click()
      await page.waitForFunction(size => document.querySelector('.rows').offsetHeight === 2001 * size, size)
      assert.equal(await page.locator('.row.thread').first().evaluate(el => el.offsetHeight), size)
      await settle(page)
      assert.equal(await tree.evaluate(el => el.scrollTop), 1000 * size + 5)
      await page.keyboard.press('Escape')
      await tree.evaluate(el => { el.scrollTop = 0 })
    }
    const metrics = await measure()
    t.diagnostic(JSON.stringify({ density, ...metrics }))
    assert.equal(metrics.blanks, 0)
    assert.ok(metrics.maxMounted < 100)
    assert.ok(metrics.p95 < 50, 'scroll p95 >= 50 ms')
  }
  assert.deepEqual(errors, [])
})

const threadRow = (page, id) => page.locator('.row[data-kind=thread][data-thread="' + id + '"]')

async function send(page, text) {
  const input = page.getByRole('textbox', { name: '消息', exact: true })
  await input.fill(text)
  await input.press('Enter')
  await page.locator('.user-message').filter({ hasText: text }).last().waitFor()
}

test('fork from a past turn or the sidebar, then jump to its source', async t => {
  const { page, cli, errors } = await fixture(t)
  const source = cli('new', '-H', 'fake', 'first point')
  await threadRow(page, source).click()
  const first = page.locator('.pane[data-thread="' + source + '"]')
  await first.locator('.turn').waitFor()
  cli('send', source, 'source only')
  await first.locator('.turn').nth(1).waitFor()
  const turn = first.locator('.turn').first()
  const actions = turn.locator('.turn-actions')
  const reply = first.locator('.assistant-record').first()
  const show = opacity => page.waitForFunction(value =>
    getComputedStyle(document.querySelector('.turn-actions')).opacity === value, opacity, { timeout: 2800 })
  await page.mouse.move(0, 0)
  await show('0')
  const rect = await turn.boundingBox()
  await reply.hover()
  await show('1')
  assert.equal(await turn.evaluate(el => getComputedStyle(el, '::before').content), 'none')
  assert.equal(await reply.getByRole('button', { name: '复制回复' }).count(), 0)
  assert.match(await actions.locator('time').innerText(), /^\d\d\/\d\d \d\d:\d\d$/)
  const copy = actions.getByRole('button', { name: '复制回复' })
  assert.ok(Math.abs((await copy.boundingBox()).x + 5 - (await reply.boundingBox()).x) < 1)
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text } })
  await copy.click()
  assert.equal(await page.evaluate(() => window.copied.trim()), (await reply.innerText()).trim())
  await page.mouse.move(0, 0)
  await show('0')
  await page.keyboard.press('Tab')
  await show('1')
  assert.equal(await actions.locator('.fork-turn:focus-visible').count(), 1)
  assert.deepEqual(await turn.boundingBox(), rect)
  const prompt = first.locator('.user-record').first()
  await prompt.locator('.user-message').hover()
  await prompt.locator('.user-actions').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
  assert.equal(await prompt.locator('.user-actions').evaluate(el => getComputedStyle(el).opacity), '1')
  const time = prompt.locator('time')
  assert.match(await time.innerText(), /^\d\d\/\d\d \d\d:\d\d$/)
  assert.ok(Date.parse(await time.getAttribute('datetime')) <= Date.parse(await actions.locator('time').getAttribute('datetime')))
  assert.equal(await prompt.getByRole('button', { name: '重新编辑' }).count(), 1)
  await prompt.getByRole('button', { name: '复制消息' }).click()
  assert.equal(await page.evaluate(() => window.copied), 'first point')
  await turn.hover()
  await first.getByRole('button', { name: '从此处分叉' }).first().click()
  const branch = page.locator('.pane').nth(1)
  await branch.getByRole('button', { name: '回到分叉点' }).waitFor()
  const other = await branch.getAttribute('data-thread')
  assert.ok(other && other !== source)
  await branch.locator('.user-message').getByText('first point').waitFor()
  assert.equal(await branch.locator('.inherited-turn button').count(), 1)
  assert.equal(await branch.getByRole('button', { name: '重新编辑' }).count(), 0)
  assert.equal(await branch.locator('.turn').count(), 0)
  await branch.locator('.cm-content').fill('branch only')
  await page.keyboard.press('Enter')
  await branch.locator('.turn').waitFor()
  assert.doesNotMatch(await first.innerText(), /branch only/)
  assert.doesNotMatch(await branch.innerText(), /source only/)
  // Move the source past its subscribed tail. Returning should center the
  // exact turn, even after the later turns evict it from the DOM.
  const point = await first.locator('[data-record=turn]').first().getAttribute('data-id')
  cli('send', source, 'script:long 160')
  await first.getByText(/第 160 批验证完成/).waitFor()
  await first.locator('[data-id="' + point + '"]').waitFor({ state: 'detached' })
  await branch.getByRole('button', { name: '回到分叉点' }).click()
  await page.locator('.pane[data-focused=true][data-thread="' + source + '"]').waitFor()
  await page.waitForFunction(({ source, point }) => {
    const view = document.querySelector('.pane[data-thread="' + source + '"] .transcript')
    const row = view?.querySelector('[data-id="' + point + '"]')
    if (!row || view.ariaBusy === 'true') return false
    const rect = row.getBoundingClientRect()
    const bounds = view.getBoundingClientRect()
    return rect.top >= bounds.top && rect.bottom <= bounds.bottom
  }, { source, point })
  await threadRow(page, source).click({ button: 'right' })
  await page.getByRole('button', { name: '从上个完整回合分叉' }).click()
  await page.locator('.pane').nth(2).waitFor()
  const latest = await page.locator('.pane[data-focused=true]').getAttribute('data-thread')
  assert.ok(latest && latest !== source && latest !== other)
  assert.deepEqual(errors, [])
})

test('one pixel up from the scrollbar leaves follow until the reader returns', async t => {
  const { page, cli, seeded, errors } = await fixture(t, 8)
  const id = seeded[0].id
  cli('send', id, 'script:long 5')
  await threadRow(page, id).click()
  const box = page.locator('.transcript')
  await box.getByText(/第 5 批验证完成/).waitFor()
  await settle(page)
  const before = await box.evaluate(el => el.scrollTop)
  assert.ok(before > 0)
  const { x, y, width, height } = await box.boundingBox()
  await page.mouse.move(x + width - 5, y + height - 24)
  await page.mouse.down()
  await page.mouse.move(x + width - 5, y + height - 25)
  await page.mouse.up()
  await settle(page)
  const delta = before - await box.evaluate(el => el.scrollTop)
  assert.ok(delta === 1 || delta === 2, 'scrollbar moved ' + delta)
  await page.locator('.latest').click()
  await settle(page)
  assert.equal(await box.evaluate(el => el.scrollTop), before)
  assert.equal(await page.locator('.latest').count(), 0)
  assert.deepEqual(errors, [])
})

test('transcript keys and wheel respect controls, composition and nested scrolling', async t => {
  const { page, cli, seeded, errors } = await fixture(t, 8)
  const id = seeded[0].id
  cli('send', id, 'script:long 8')
  await threadRow(page, id).click()
  const box = page.locator('.transcript')
  await box.getByText(/第 8 批验证完成/).waitFor()
  await send(page, 'script:approve')
  const input = box.getByLabel('拒绝原因')
  await input.fill('请检查')
  await input.press('Home')
  await settle(page)
  const latest = page.locator('.latest')
  assert.equal(await latest.count(), 0)
  await box.evaluate(el => {
    const home = new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })
    home.preventDefault()
    el.dispatchEvent(home)
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, isComposing: true }))
    const detail = el.querySelector('.detail')
    detail.style.maxHeight = '64px'
    detail.textContent = '检查项目\n'.repeat(30)
    detail.tabIndex = 0
    detail.scrollTop = 200
  })
  await settle(page)
  const detail = box.locator('.detail')
  await detail.hover()
  await page.mouse.wheel(0, -40)
  await page.waitForFunction(() => document.querySelector('.detail').scrollTop < 200)
  await detail.press('Home')
  await page.waitForFunction(() => document.querySelector('.detail').scrollTop === 0)
  assert.equal(await latest.count(), 0)
  // A synthetic key has no native scroll. Resume must work without a scroll event.
  const atBottom = await box.evaluate(el => el.scrollTop)
  await box.dispatchEvent('keydown', { key: 'PageUp' })
  assert.equal(await box.evaluate(el => el.scrollTop), atBottom)
  await latest.click()
  await latest.waitFor({ state: 'detached' })
  await box.press('Home')
  await latest.waitFor()
  await page.waitForFunction(() => document.querySelector('.transcript').scrollTop === 0)
  await latest.click()
  await latest.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('End resumes following the live transcript through later streaming growth', async t => {
  const { page, cli, seeded, errors } = await fixture(t, 8)
  const id = seeded[0].id
  cli('send', id, 'script:long 10')
  await threadRow(page, id).click()
  const box = page.locator('.transcript')
  await box.getByText(/第 10 批验证完成/).waitFor()
  await send(page, 'script:stream')
  await box.locator('[data-writing=true]').waitFor()
  // Use the wheel, as a person would. The pane stops following on the input
  // itself, while a bare scrollTop write can lose to the next delta.
  await box.hover()
  await page.mouse.wheel(0, -320)
  await page.locator('.latest').waitFor()
  const height = await box.evaluate(el => el.scrollHeight)
  await box.press('End')
  await page.waitForFunction(h => document.querySelector('.transcript').scrollHeight > h + 240, height)
  assert.equal(await box.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight), 0)
  assert.equal(await page.locator('.latest').count(), 0)
  assert.deepEqual(errors, [])
})

test('external links require a web host and a failed launch is handled', async t => {
  const { page, app, cli, seeded, errors } = await fixture(t, 8)
  const id = seeded[0].id
  cli('send', id, 'script:markdown')
  await threadRow(page, id).click()
  await app.evaluate(({ shell }) => {
    globalThis.links = []
    process.on('unhandledRejection', error => globalThis.links.push(error.message))
    shell.openExternal = async url => {
      globalThis.links.push(url)
      throw Error('launch failed')
    }
  })
  await page.locator('.markdown a').first().evaluate(link => {
    for (const url of ['https://', 'http://?q', 'https://bad host/', 'file:///example', 'https://example.org/']) {
      link.setAttribute('href', url)
      link.click()
    }
  })
  await settle(page)
  assert.deepEqual(await app.evaluate(() => globalThis.links), ['https://example.org/'])
  assert.deepEqual(errors, [])
})

test('conversation, Markdown, tools, changes, decisions and stop in Electron', async t => {
  const f = await fixture(t, 8)
  const { page, cli, seeded, errors } = f
  const id = seeded[0].id
  cli('send', id, 'script:markdown')
  await threadRow(page, id).click()
  const pane = page.locator('.pane')
  const screenshot = async name => {
    await page.mouse.move(600, 20)
    await settle(page)
    await page.screenshot({ path: shots && 'screenshots/pane-' + name + '.png', scale: 'css', animations: 'disabled', style: screenshotStyle })
  }
  await pane.locator('.shiki').nth(2).waitFor()
  await pane.locator('.turn').waitFor()
  assert.equal(await pane.locator('table tbody tr').count(), 2)
  assert.equal(await pane.locator('a').count(), 2)
  assert.match(await pane.locator('.usage').getAttribute('title'), /38,720.*128,000/)
  // Exercise both handlers without modifying the system clipboard or
  // actually launching a browser outside the private test window.
  await page.evaluate(() => {
    navigator.clipboard.writeText = async text => { window.copied = text }
  })
  await pane.getByRole('button', { name: '复制代码' }).first().click()
  assert.match(await page.evaluate(() => window.copied), /export const freeShipping/)
  await f.app.evaluate(({ shell }) => {
    shell.openExternal = async url => { globalThis.openedLink = url }
  })
  await pane.getByText('Go 测试文档').click()
  assert.equal(await f.app.evaluate(() => globalThis.openedLink), 'https://go.dev/doc/tutorial/add-a-test')
  await pane.locator('.cm-content').fill('再用 $look')
  await pane.getByRole('option').filter({ hasText: 'lookup' }).click()
  await page.keyboard.insertText(' 对照这张图核对运费。')
  await pasteImage(page)
  await page.keyboard.press('Enter')
  await pane.locator('.user-message .chip[data-kind=tool] svg').waitFor()
  await pane.locator('.user-message img').evaluate(el => el.decode())
  await pane.locator('.turn').nth(1).waitFor()
  await page.mouse.move(600, 20)
  await screenshots(f, 'pane')
  await pane.locator('.turn').last().hover()
  await screenshots(f, 'turn-actions')
  await pane.locator('.user-message').last().hover()
  await screenshots(f, 'user-actions')
  await f.app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'light' })
  await page.emulateMedia({ colorScheme: 'light' })
  await pane.locator('.pane-header strong').dblclick()
  const name = pane.getByRole('textbox', { name: '线程名' })
  await name.fill('运费计算')
  await name.press('Enter')
  await threadRow(page, id).getByText('运费计算').waitFor()
  await send(page, 'script:tools')
  // Wait for the turn to finish so the group is not re-rendered mid-click.
  await pane.locator('.markdown').filter({ hasText: '3 项测试全部通过' }).waitFor()
  await pane.getByText('运行了 2 个命令，读了 2 个文件').click()
  await pane.locator('.tool').nth(3).waitFor()
  assert.equal(await pane.locator('.tool').count(), 4)
  assert.equal(await pane.locator('.tool pre').count(), 0)
  await pane.getByText('Shell: npm test').click()
  await pane.locator('.tool pre').waitFor()
  assert.match(await pane.locator('.tool pre').textContent(), /3 项测试通过/)
  await screenshot('tools')
  await send(page, 'script:diff')
  await pane.locator('.markdown').filter({ hasText: '已将免运费门槛改为包含' }).waitFor()
  const diff = pane.locator('.diff')
  await diff.getByText('+2').waitFor()
  assert.match(await diff.innerText(), /−1/)
  await diff.getByRole('button').click()
  await diff.getByText(/return cents >=/).first().waitFor()
  await pane.getByRole('button', { name: '关闭窗格' }).click()
  await page.locator('.pane[data-new]').waitFor()
  cli('send', id, 'script:approve')
  const attention = page.locator('.row[data-kind=request]')
  await attention.click()
  const card = pane.locator('.decision')
  await card.waitFor()
  await assertApprovalAlignment(card)
  await screenshot('approval')
  await card.getByLabel('拒绝原因').fill('请先检查依赖')
  await card.getByText('拒绝', { exact: true }).click()
  await pane.getByText(/已拒绝 · Shell/).waitFor()
  await pane.getByText(/已取消操作。请先检查依赖/).waitFor()
  await attention.waitFor({ state: 'detached' })
  await send(page, 'script:ask')
  await card.getByText('预览', { exact: false }).click()
  await card.getByText('单元测试').click()
  await card.getByText('集成测试').click()
  await card.getByLabel('需要哪些检查？').fill('静态分析')
  await card.getByText('提交回答').click()
  await pane.getByText(/已回答 · /).waitFor()
  const receipt = await pane.locator('.markdown').filter({ hasText: '静态分析' }).innerText()
  assert.match(receipt, /env:预览/)
  assert.match(receipt, /checks:单元测试, 集成测试, 静态分析/)
  await send(page, 'script:ask-same')
  const first = card.locator('fieldset').first().getByRole('radio', { name: '是' })
  await first.check()
  assert.equal(await card.locator('.confirm').getAttribute('aria-disabled'), 'true')
  await card.locator('fieldset').last().getByRole('radio', { name: '否' }).check()
  assert.ok(await first.isChecked())
  await card.getByText('提交回答').click()
  await pane.locator('.markdown').filter({ hasText: 'a:是 b:否' }).waitFor()
  await send(page, 'script:stream')
  await pane.locator('[data-writing=true]').waitFor()
  await pane.getByRole('button', { name: '停止', exact: true }).click()
  await pane.locator('.turn').filter({ hasText: '已打断' }).waitFor()
  const input = pane.getByLabel('消息', { exact: true })
  await input.fill('<strong>原样显示</strong>')
  await input.press('Shift+Enter')
  await input.pressSequentially('[abc](file:///not-a-web-link)')
  await input.press('Enter')
  const literal = pane.locator('.markdown').filter({ hasText: '<strong>原样显示</strong>' })
  await literal.waitFor()
  assert.equal(await literal.locator('strong, a').count(), 0)
  assert.deepEqual(errors, [])
})


test('stored approvals, denial reason and question answers survive a reload', async t => {
  const { page, seeded, errors } = await fixture(t, 8)
  const id = seeded[0].id
  await threadRow(page, id).click()
  const card = page.locator('.decision')
  await send(page, 'script:approve')
  await card.getByText('允许', { exact: true }).click()
  const decisions = page.locator('.decision-result')
  await decisions.filter({ hasText: '已允许 · Shell: npm test' }).waitFor()
  await send(page, 'script:approve')
  await card.getByLabel('拒绝原因').fill('先修复测试环境')
  await card.getByText('拒绝', { exact: true }).click()
  await decisions.getByText('理由：先修复测试环境').waitFor()
  await send(page, 'script:ask')
  await card.getByText('正式', { exact: true }).click()
  await card.getByText('集成测试').click()
  await card.getByText('提交回答').click()
  await page.locator('.markdown').filter({ hasText: 'checks:集成测试' }).waitFor()
  await page.reload()
  await threadRow(page, id).click()
  await decisions.nth(2).waitFor()
  assert.deepEqual(await decisions.allInnerTexts(), [
    '已允许 · Shell: npm test',
    '已拒绝 · Shell: npm test\n理由：先修复测试环境',
    '已回答 · 发布设置\n发布到哪个环境？ → 正式\n需要哪些检查？ → 集成测试',
  ])
  assert.deepEqual(errors, [])
})

test('Electron tail paint, three history prepends, deep search jump and streaming', { timeout: 180000 }, async t => {
  let id, events = 0
  // Prepare before launching Electron, so neither earlier thread traffic nor
  // a warm transcript can enter the measurement. Wait on the durable log.
  const { page, errors } = await fixture(t, 0, '', async (cli, env) => {
    id = cli('new', '-H', 'fake', 'script:long 4000')
    const log = spawn(env.LUMI_BIN, ['log', '-f', id], { env, windowsHide: true, timeout: 120000 })
    try {
      let last = false
      for await (const line of createInterface({ input: log.stdout })) {
        events++
        if (line.includes('第 4000 批验证完成')) last = true
        if (last && line.endsWith('turn.completed done')) return
      }
      assert.fail('fake did not finish the last turn')
    } finally { log.kill() }
  })
  const row = threadRow(page, id)
  // ready + four events in the first turn + 3,999 five-event turns.
  assert.equal(events, 20000)
  await settle(page)
  const paint = await row.evaluate(async el => {
    const next = () => new Promise(resolve => requestAnimationFrame(resolve))
    const start = performance.now()
    let firstFrame
    el.click()
    while (performance.now() - start < 2000) {
      await next()
      firstFrame ??= +(performance.now() - start).toFixed(2)
      const box = document.querySelector('.transcript')
      const last = box?.querySelector('[data-id="20000"]')
      if (!last || last.getBoundingClientRect().bottom > box.getBoundingClientRect().bottom + 1) continue
      const message = box.querySelector('[data-id="19999"]')
      if (!message?.innerText.includes('第 4000 批验证完成') ||
        message.getBoundingClientRect().top < box.getBoundingClientRect().top) continue
      await next()
      return { ms: +(performance.now() - start).toFixed(2), firstFrame, first: +box.dataset.first }
    }
    throw Error('tail was not visible')
  })
  t.diagnostic(JSON.stringify({ events, paint }))
  assert.equal(paint.first, 19501)
  assert.ok(paint.ms < 300)
  await settle(page)
  const box = page.locator('.transcript')
  const drift = await box.evaluate(async el => {
    const next = () => new Promise(resolve => requestAnimationFrame(resolve))
    const result = []
    for (let page = 0; page < 3; page++) {
      const before = +el.dataset.first
      // Approach through the overscan region so the first page's rows
      // have real heights before crossing the pagination threshold.
      el.scrollTop = 400
      for (let i = 0; i < 5; i++) await next()
      el.scrollTop = 150
      // At the first rendered frame after scrolling, sample the row that
      // crosses the viewport top, then track its actual rect on every frame.
      await next()
      const { top, left } = el.getBoundingClientRect()
      const anchor = document.elementFromPoint(left + el.clientWidth / 2, top + 1)?.closest('.record')
      if (!anchor || +el.dataset.first !== before) throw Error('missing pre-insert anchor ' + before)
      const y = anchor.getBoundingClientRect().top
      let peak = 0, after = 0
      for (let i = 0; i < 300 && after < 10; i++) {
        await next()
        if (!anchor.isConnected) throw Error('lost anchor ' + anchor.dataset.id)
        peak = Math.max(peak, Math.abs(anchor.getBoundingClientRect().top - y))
        if (+el.dataset.first === before - 200) after++
      }
      if (!after) throw Error('page not prepended')
      result.push(peak)
    }
    return result
  })
  t.diagnostic(JSON.stringify({ drift }))
  assert.deepEqual(drift, [0, 0, 0])
  await page.locator('aside [aria-label=设置]').click()
  await settle(page)
  const densityDrift = await box.evaluate(async el => {
    const next = () => new Promise(resolve => requestAnimationFrame(resolve))
    const top = el.getBoundingClientRect().top
    const anchor = [...el.querySelectorAll('.record')].find(row => row.getBoundingClientRect().bottom > top)
    const y = anchor.getBoundingClientRect().top
    const results = []
    for (const [label, density] of [['紧凑', 'compact'], ['宽松', 'comfortable'], ['标准', 'default']]) {
      const buttons = document.querySelectorAll('.settings .segments button')
      const button = [...buttons].find(b => b.textContent === label)
      button.click()
      let peak = 0, after = 0
      for (let i = 0; i < 300 && after < 12; i++) {
        await next()
        if (!anchor.isConnected) throw Error('lost density anchor ' + anchor.dataset.id)
        peak = Math.max(peak, Math.abs(anchor.getBoundingClientRect().top - y))
        if (document.documentElement.dataset.density === density) after++
      }
      if (!after) throw Error('density switch failed')
      results.push(peak)
    }
    return results
  })
  t.diagnostic(JSON.stringify({ densityDrift }))
  assert.deepEqual(densityDrift, [0, 0, 0])
  await page.keyboard.press('Escape')
  const mod = process.platform === 'darwin' ? 'Meta+' : 'Control+'
  await page.keyboard.press(mod + 'w')
  await page.locator('.pane[data-new]').waitFor()
  await page.keyboard.press(mod + 'k')
  await page.getByRole('combobox').fill('712 批验证')
  const hit = page.locator('.command-messages [role=option]')
  assert.equal(await hit.getAttribute('data-seq'), '3559')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => CSS.highlights.get('lumi-search')?.size === 2)
  const target = box.locator('[data-id="3559"]')
  await target.getByText(/第 712 批验证完成/).waitFor()
  await settle(page)
  const jump = await target.evaluate(async row => {
    const highlight = [...CSS.highlights.get('lumi-search')]
    const box = row.closest('.transcript')
    const center = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }
    const y = center(row)
    let drift = 0
    for (let i = 0; i < 40; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      drift = Math.max(drift, Math.abs(center(row) - y))
    }
    return { first: +box.dataset.first, distance: Math.abs(y - center(box)), drift,
      terms: highlight.map(r => row.contains(r.startContainer) && r.toString()),
      animations: row.getAnimations().map(a => a.effect.getTiming().duration) }
  })
  t.diagnostic(JSON.stringify({ jump }))
  assert.ok(jump.first > 3400 && jump.first < 3559)
  assert.ok(jump.distance <= 1 && jump.drift <= 1)
  assert.deepEqual(jump.terms, ['712', '批验证'])
  assert.deepEqual(jump.animations, [2000])
  await page.locator('.latest').click()
  await page.locator('.latest').waitFor({ state: 'detached' })
  await settle(page)
  await send(page, 'script:stream')
  await page.locator('.markdown[data-writing=true]').waitFor()
  const metrics = await box.evaluate(async el => {
    const next = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())))
    const live = el.querySelector('[data-writing=true]')
    const frames = [], tasks = []
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(e => e.duration)))
    observer.observe({ type: 'longtask' })
    const start = performance.now()
    let last = start, changes = 0, previous = '', maxGap = 0
    while (live.dataset.writing === 'true' && live.isConnected && last - start < 8000) {
      const now = await next()
      frames.push(now - last)
      last = now
      if (live.textContent !== previous) {
        previous = live.textContent
        changes++
      }
      maxGap = Math.max(maxGap, el.scrollHeight - el.clientHeight - el.scrollTop)
    }
    await next()
    observer.disconnect()
    frames.sort((a, b) => a - b)
    const p = q => +frames[Math.ceil(frames.length * q) - 1].toFixed(2)
    return { ms: Math.round(last - start), changes, frames: frames.length, p50: p(.5), p95: p(.95),
      max: p(1), tasks, maxGap, complete: live.textContent.includes('第 50 组') }
  })
  t.diagnostic(JSON.stringify(metrics))
  assert.ok(metrics.complete && metrics.changes > 50)
  const streamed = box.locator('.assistant-record').filter({ hasText: '第 50 组' })
  assert.equal(await streamed.locator('.expand-text').count(), 0)
  assert.ok(metrics.p95 < 16.7)
  assert.deepEqual(metrics.tasks, [])
  assert.ok(metrics.maxGap <= 1, 'stream lost bottom')
  await send(page, 'script:stream')
  await page.locator('[data-writing=true]').waitFor()
  await box.hover()
  await page.mouse.wheel(0, -1)
  await page.locator('.latest').waitFor()
  const offset = await box.evaluate(el => ({ y: el.scrollTop, height: el.scrollHeight }))
  await page.waitForFunction(h => document.querySelector('.transcript').scrollHeight > h + 120, offset.height)
  assert.equal(await box.evaluate(el => el.scrollTop), offset.y)
  await page.locator('.latest').click()
  await page.locator('.latest').waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '停止', exact: true }).click()
  await page.locator('.turn').filter({ hasText: '已打断' }).waitFor()
  assert.deepEqual(errors, [])
})

test('reasoning, complete replies, command previews, distinct file counts and context controls', async t => {
  const f = await fixture(t, 2)
  const { page, cli, seeded, errors } = f
  const id = seeded[0].id
  cli('send', id, 'script:inspect')
  await threadRow(page, id).click()
  const pane = page.locator('.pane')
  await pane.locator('.turn').last().waitFor()
  assert.doesNotMatch(await pane.locator('.turn').last().innerText(), /token/i)
  const summary = pane.locator('.reasoning > button')
  const firstLine = '验证订单门槛与运费的关系。'
  assert.equal(await summary.innerText(), firstLine)
  assert.equal(await summary.getAttribute('aria-expanded'), 'false')
  await summary.click()
  const body = pane.locator('.reasoning-body')
  await body.waitFor()
  assert.equal(await summary.innerText(), '')
  assert.equal(await summary.getAttribute('aria-label'), '收起思考内容')
  assert.equal((await pane.locator('.reasoning').textContent()).split(firstLine).length, 2)
  assert.equal(await body.locator('strong').innerText(), '验证订单门槛')
  assert.ok(await body.evaluate(el => el.scrollHeight > el.clientHeight))
  await summary.press('Enter')
  await body.waitFor({ state: 'detached' })
  assert.equal(await summary.innerText(), firstLine)
  const group = pane.locator('.tools > .tool-head').last()
  assert.match(await group.innerText(), /修改了 1 个文件/)
  await group.click()
  const long = pane.locator('.tool').first()
  await long.locator('.tool-head').click()
  assert.match(await long.innerText(), /命令过长，已截短/)
  assert.equal(await long.getByRole('button', { name: '复制命令' }).count(), 0)
  await long.locator('.tool-head').click()
  const cmd = pane.locator('.tool .tool-head').last()
  assert.equal(await cmd.innerText(), 'Get-Content shipping.ts')
  await cmd.click()
  assert.match(await pane.locator('.tool-command').innerText(), /pwsh.exe/)
  assert.equal(await pane.getByRole('button', { name: '复制命令' }).count(), 1)
  const output = pane.locator('.tool .tool-output')
  assert.equal(await output.getByRole('button', { name: '复制输出预览' }).count(), 1)
  assert.match(await output.innerText(), /first[\s\S]*最后一行/)
  await output.locator('.output-gap').click()
  assert.match(await output.innerText(), /已省略/)
  const file = pane.locator('.diff').first()
  await file.locator('.tool-head').click()
  assert.match(await file.innerText(), /\+1.*−1/s)
  await file.locator('.output-gap').click()
  assert.match(await file.innerText(), /-before[\s\S]*\+after/)
  assert.equal(await file.locator('.patch-line').count(), 300)
  await file.getByRole('button', { name: '下一段' }).click()
  assert.equal(await file.locator('.patch-line').first().getAttribute('data-line'), '299')
  await file.getByRole('button', { name: '收起', exact: true }).click()
  assert.equal(await file.locator('.patch-line').count(), 12)
  assert.doesNotMatch(await pane.innerText(), /没有输出/)
  assert.equal(await pane.locator('.assistant-record .expand-text').count(), 0)
  assert.match(await pane.locator('.assistant-record').last().innerText(), /最后一条说明/)
  await pane.getByRole('button', { name: '上下文用量' }).click()
  const panel = pane.getByRole('dialog', { name: '上下文详情' })
  assert.match(await panel.innerText(), /36,000[\s\S]*27,000[\s\S]*1,000[\s\S]*75%[\s\S]*2,720[\s\S]*1,050/)
  await panel.getByRole('button', { name: '压缩上下文' }).click()
  await pane.locator('.notice').filter({ hasText: '上下文已压缩' }).waitFor()
  assert.deepEqual(errors, [])
})

test('small file changes lay out vertically and do not imply unread activity', async t => {
  const { page, cli, seeded, errors } = await fixture(t, 2)
  const id = seeded[0].id
  cli('send', id, 'script:diff')
  await threadRow(page, id).click()
  const pane = page.locator('.pane')
  await pane.locator('.diff > button').click()
  await settle(page)
  const lines = await pane.locator('.patch-line').evaluateAll(rows => rows.map(el => ({
    y: el.getBoundingClientRect().top, x: el.getBoundingClientRect().left, n: el.dataset.line,
  })))
  assert.ok(lines.length >= 7)
  assert.ok(lines.every(({ x, y }, i) => x === lines[0].x && (i === 0 || y > lines[i - 1].y)))
  assert.deepEqual(lines.slice(-4).map(line => line.n), ['2', '2', '3', '4'])
  assert.ok(await pane.locator('.diff pre').evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.equal(await pane.locator('.latest').count(), 0)
  assert.deepEqual(errors, [])
})

test('only prompts taller than 32 lines and one and a half viewports get a preview', async t => {
  const { page, errors } = await fixture(t)
  await send(page, Array.from({ length: 32 }, (_, i) => '要求 ' + i).join('\n'))
  const prompt = page.locator('.user-message')
  await prompt.waitFor()
  const box = page.locator('.transcript')
  await box.evaluate(el => { el.style.height = '360px' })
  await settle(page)
  assert.equal(await prompt.getByRole('button', { name: '展开全文' }).count(), 0)
  await send(page, Array.from({ length: 40 }, (_, i) => '任务 ' + i).join('\n'))
  const second = prompt.last()
  const toggle = second.locator('.expand-text')
  await toggle.waitFor()
  const lines = await second.locator('.fold-body').evaluate(el =>
    el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))
  assert.ok(Math.abs(lines - 16) < 0.1)
  await box.evaluate(el => { el.style.height = '960px' })
  await toggle.waitFor({ state: 'hidden' })
  await box.evaluate(el => { el.style.height = '360px' })
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await page.locator('.assistant-record .expand-text').count(), 0)
  assert.deepEqual(errors, [])
})

test('multi-line input is one edit and search reveals matches in open replies and folded prompts', async t => {
  const { page, errors } = await fixture(t)
  const mod = process.platform === 'darwin' ? 'Meta+' : 'Control+'
  const editor = page.locator('.cm-content')
  await editor.focus()
  const text = Array.from({ length: 640 }, (_, i) => '订单 **' + i + '** 已送达，' +
    '核查跨境和本地订单的折扣条件。'.repeat(i % 5 + 1) + (i === 620 ? '已经确认' : '')
  ).join('\n\n') + '\n\n最后一条记录'
  await page.keyboard.insertText(text)
  await page.keyboard.press(mod + 'z')
  await editor.locator('.cm-placeholder').waitFor()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+y')
  await editor.locator('.cm-placeholder').waitFor({ state: 'detached' })
  await page.keyboard.press('Enter')
  const reply = page.locator('.assistant-record')
  await reply.getByText('最后一条记录', { exact: true }).waitFor()
  assert.equal(await reply.locator('.expand-text').count(), 0)
  assert.ok(await reply.locator('p').count() >= 640)
  const prompt = page.locator('.user-message')
  const toggle = prompt.locator('.expand-text')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  await page.locator('.tile').evaluate(el => { el.style.maxWidth = '360px' })
  for (const [term, user] of [['最后一条记录', false], ['已经确认', false], ['已经确认', true]]) {
    await page.keyboard.press(mod + 'f')
    await page.getByRole('combobox').fill(term)
    const hits = page.locator('.command-messages [role=option]')
    await (user ? hits.last() : hits.first()).click()
    await page.waitForFunction(term => CSS.highlights.get('lumi-search')?.values().next().value?.toString() === term &&
      document.querySelector('.transcript').ariaBusy !== 'true', term)
    await settle(page)
    if (user) assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
    assert.ok(await (user ? prompt : reply).evaluate(el => {
      const [range] = CSS.highlights.get('lumi-search')
      const bounds = el.closest('.transcript').getBoundingClientRect()
      const hit = range.getBoundingClientRect()
      return el.contains(range.startContainer) && hit.top >= bounds.top && hit.bottom <= bounds.bottom
    }))
  }
  await page.reload()
  await reply.getByText('最后一条记录', { exact: true }).waitFor()
  assert.equal(await reply.locator('.expand-text').count(), 0)
  assert.deepEqual(errors, [])
})

test('live reasoning follows new lines, then folds to its first line without an extra label', async t => {
  const { page, errors } = await fixture(t)
  await send(page, 'script:thinking')
  const thought = page.locator('.reasoning')
  const body = thought.locator('.reasoning-body')
  const toggle = thought.locator('button[aria-expanded]')
  await body.getByText(/第 15 组/).waitFor()
  assert.equal(await thought.count(), 1)
  assert.equal(await toggle.innerText(), '')
  assert.ok(await body.evaluate(el => {
    const bounds = el.getBoundingClientRect()
    const tail = el.querySelector('.markdown').lastElementChild
    return el.scrollHeight > el.clientHeight && tail.getBoundingClientRect().bottom <= bounds.bottom + 1
  }))
  await page.locator('.assistant-record').getByText('边界检查完成。').waitFor()
  await body.waitFor({ state: 'detached' })
  assert.equal(await thought.count(), 1)
  assert.equal(await toggle.innerText(), '第 1 组 · 正在检查边界条件，通过。')
  await toggle.click()
  assert.match(await body.textContent(), /第 50 组/)
  assert.ok(await body.evaluate(el => el.scrollTop === 0))
  await body.hover()
  await page.mouse.wheel(0, 2000)
  await page.waitForFunction(() => document.querySelector('.reasoning-body').scrollTop > 0)
  await body.locator('strong').last().dblclick()
  assert.ok(await page.evaluate(() => !!window.getSelection().toString().trim()))
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(errors, [])
})
