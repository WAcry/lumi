const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture } = require('./fixture.cjs')

// Tracked files: rewrite them only when asked (LUMI_SCREENSHOTS=1).
const shots = !!process.env.LUMI_SCREENSHOTS

async function screenshots({ app, page }, name) {
  for (const theme of ['light', 'dark']) {
    await app.evaluate(({ nativeTheme }, value) => { nativeTheme.themeSource = value }, theme)
    await page.emulateMedia({ colorScheme: theme })
    await page.waitForFunction(value => matchMedia('(prefers-color-scheme: ' + value + ')').matches, theme)
    await page.evaluate(async () => {
      await document.fonts.ready
      await Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {})))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await page.screenshot({ path: shots && 'screenshots/' + name + '-' + theme + '.png', scale: 'css', animations: 'disabled' })
  }
}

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
  await page.getByText('选择一个线程').waitFor()
  await page.mouse.move(600, 340)
  await screenshots(f, 'first')
  const id = cli('new', '-H', 'fake', 'before')
  const row = page.locator('[data-thread="' + id + '"]')
  await row.waitFor()
  await page.locator('.thread[data-dim=false] .status[data-icon=""]').waitFor({ state: 'attached' })
  await page.evaluate(() => {
    const tree = document.querySelector('.tree')
    new MutationObserver(() => {
      if (tree.textContent.includes('重连中') && tree.textContent.includes('状态未知')) window.sawDisconnect = true
    }).observe(tree, { subtree: true, childList: true, characterData: true })
  })
  await stop()
  await start()
  await page.waitForFunction(() => window.sawDisconnect)
  await page.locator('.dot[data-state=online]').waitFor()
  await page.locator('[data-thread="' + id + '"][data-dim=true]').waitFor()
  const next = cli('new', '-H', 'fake', 'after')
  await page.locator('[data-thread="' + next + '"]').waitFor()
  assert.equal(await row.count(), 1)
  assert.deepEqual(errors, [])
})

test('30 threads, approvals, keyboard, drag source, resize, collapse and peek', async t => {
  const f = await fixture(t, 30)
  const { page, errors, cli, seeded } = f
  const tree = page.getByRole('tree')
  const group = page.locator('[data-kind=machine]')
  const parent = page.locator('[data-kind=thread]').filter({ hasText: 'shipping-fix' })
  const request = page.locator('[data-kind=request]').filter({ hasText: 'migrate-db' })
  const keys = async (...list) => { for (const key of list) await page.keyboard.press(key) }
  const active = () => tree.evaluate(el => document.getElementById(el.getAttribute('aria-activedescendant'))?.textContent)
  await page.locator('[data-kind=attention] .badge').getByText('2').waitFor()
  await page.locator('[data-kind=thread]').filter({ hasText: 'reviewer' }).getByText('运行中').waitFor()
  assert.equal(await page.locator('[data-kind=thread]').count(), 30)
  await parent.click()
  await request.hover()
  await request.getByText('允许').waitFor()
  await screenshots(f, 'threads')
  await keys('Control+s')
  await page.waitForFunction(() => document.querySelector('aside').getBoundingClientRect().right <= 0)
  await page.mouse.move(1, 230)
  await page.locator('[data-peek=true]').waitFor()
  await page.mouse.move(90, 133)
  await screenshots(f, 'peek')
  await page.mouse.move(550, 380)
  await page.locator('[data-peek=false]').waitFor()
  await keys('Control+s')
  await page.waitForFunction(() => document.querySelector('aside').getBoundingClientRect().left === 6)
  assert.equal((await page.locator('aside').boundingBox()).width, 240)
  for (const [x, w] of [[470, 400], [120, 200], [246, 240]]) {
    const rect = await page.getByRole('separator').boundingBox()
    await page.mouse.move(rect.x + 4, 400)
    await page.mouse.down()
    await page.mouse.move(x, 400, { steps: 4 })
    await page.mouse.up()
    await page.waitForFunction(width => document.querySelector('aside').offsetWidth === width, w)
  }

  await group.click()
  assert.equal(await parent.count(), 0)
  await keys('ArrowRight')
  await page.locator('[data-kind=thread]').filter({ hasText: 'migrate-db' }).click()
  await keys('ArrowLeft')
  assert.equal(await page.locator('[data-kind=thread] .badge').textContent(), '1')
  await keys('ArrowRight')
  await parent.click()
  await keys('ArrowLeft', 'ArrowDown')
  assert.doesNotMatch(await active(), /reviewer|tests/)
  await keys('ArrowUp', 'ArrowRight', 'ArrowDown')
  assert.match(await active(), /reviewer|tests/)
  const firstChild = await active()
  await keys('Enter')
  assert.equal(await tree.locator('[aria-selected=true]').textContent(), firstChild)
  await keys('ArrowLeft')
  assert.match(await active(), /shipping-fix/)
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
  const metrics = await tree.evaluate(async el => {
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
  t.diagnostic(JSON.stringify(metrics))
  assert.equal(metrics.blanks, 0)
  assert.ok(metrics.maxMounted < 100)
  assert.ok(metrics.p95 < 50, 'scroll p95 >= 50 ms')
  assert.deepEqual(errors, [])
})
