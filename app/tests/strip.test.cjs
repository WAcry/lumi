const assert = require('node:assert/strict')
const { test } = require('node:test')
const { resolve } = require('node:path')
const { mkdirSync, writeFileSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
const { address } = require('../dist/main/transport')
const { connect, daemon, fixture, settle, startResize, screenshots, holdReply, pasteImage } = require('./fixture.cjs')

const row = (page, id) => page.locator('.row[data-kind=thread][data-thread="' + id + '"]').last()
const pane = (page, id) => page.locator('.pane[data-thread="' + id + '"]')
const order = page => page.locator('.pane').evaluateAll(cards => cards.map(card => card.dataset.thread ?? null))
const focused = page => page.locator('.pane[data-focused=true]').getAttribute('data-thread')
const widths = page => page.locator('.pane').evaluateAll(cards => cards.map(card => card.getBoundingClientRect().width))

// Where a conversation was left, in a saved layout.
const spot = (layout, id) => layout.anchors.find(([key]) => key.endsWith('/' + id))?.[1]

async function saved(client, predicate, key = 'layout') {
  for (let i = 0; i < 60; i++) {
    const value = await client.command('prefs.get', { key })
    if (value && predicate(value)) return value
    await delay(50)
  }
  assert.fail(key + ' was not saved')
}

async function history(cli, id, count) {
  cli('send', id, 'script:long ' + count)
  for (let i = 0; i < 100; i++) {
    const log = cli('log', id)
    if (log.includes('第 ' + count + ' 批验证完成') && log.endsWith('turn.completed done')) return
    await delay(100)
  }
  assert.fail('fake history did not finish')
}

async function anchor(box) {
  return box.evaluate(el => {
    const top = el.getBoundingClientRect().top
    const row = [...el.querySelectorAll('.record')].find(r => r.getBoundingClientRect().bottom > top)
    return { id: row.dataset.id, offset: top - row.getBoundingClientRect().top }
  })
}

async function drag(page, source, x, y) {
  // Cross Chromium's drag threshold while the pointer is still over
  // the source. Enter the target before sending the final dragover.
  const rect = await source.boundingBox()
  const startX = rect.x + Math.min(42, rect.width / 2)
  const startY = rect.y + Math.min(14, rect.height / 2)
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(startX + (x < startX ? -8 : 8), startY)
  await page.mouse.move(x - 1, y, { steps: 10 })
  await page.mouse.move(x, y)
}

async function resize({ page, app }, i, delta) {
  const gap = page.locator('.gap').nth(i)
  await gap.hover()
  const { x, width } = await gap.boundingBox()
  const before = (await widths(page))[i]
  await page.mouse.move(x + width / 2, 300)
  await startResize({ app, page })
  await page.mouse.move(x + width / 2 + delta, 300, { steps: 5 })
  await page.waitForFunction(([i, w]) => document.querySelectorAll('.pane')[i].getBoundingClientRect().width === w,
    [i, Math.max(360, before + delta)])
  await page.mouse.up()
}

test('two panes, live resize, drag hints, overflowing strip, keyboard and new pane', async t => {
  const f = await fixture(t, 8)
  const { page, errors, cli, seeded } = f
  const [a, b, c, d, e] = seeded.map(s => s.id)
  for (const [id, script] of [[a, 'tools'], [b, 'markdown'], [c, 'diff'], [d, 'approve']]) cli('send', id, 'script:' + script)
  await row(page, a).click()
  await row(page, b).click({ modifiers: ['Control'] })
  await pane(page, b).locator('.shiki').nth(2).waitFor()
  await pane(page, a).locator('.turn').waitFor()
  assert.deepEqual(await order(page), [a, b])
  assert.equal(await focused(page), b)
  const [left, right] = await widths(page)
  assert.equal(left, right)
  assert.equal(left * 2 + 8, await page.locator('main').evaluate(el => el.clientWidth))
  assert.equal(await page.locator('.strip-indicator').isVisible(), false)
  await page.mouse.move(600, 20)
  await screenshots(f, 'strip-two')
  await resize(f, 0, 80)
  assert.deepEqual(await widths(page), [left + 80, right - 80])
  await page.locator('.gap').dblclick()
  assert.deepEqual(await widths(page), [left, right])
  await resize(f, 0, -240)
  assert.deepEqual(await widths(page), [360, left + right - 360])

  const gap = await page.locator('.gap').boundingBox()
  await drag(page, row(page, c), gap.x + gap.width / 2, 280)
  await page.locator('[data-drop=before]').waitFor()
  await screenshots(f, 'strip-insert')
  await page.mouse.up()
  await pane(page, c).locator('.diff').waitFor()
  assert.deepEqual(await order(page), [a, c, b])
  await drag(page, row(page, d), 460, 300)
  await page.locator('[data-drop=replace]').waitFor()
  await screenshots(f, 'strip-replace')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await page.locator('[data-drop]').waitFor({ state: 'detached' })
  assert.deepEqual(await order(page), [a, c, b])

  await row(page, d).click({ button: 'middle' })
  await pane(page, d).locator('.decision').waitFor()
  await page.locator('.strip-indicator').waitFor()
  assert.deepEqual(await order(page), [a, c, d, b])
  await row(page, a).click({ modifiers: ['Control'] })
  assert.deepEqual(await order(page), [a, c, d, b])
  assert.equal(await focused(page), a)
  assert.equal(await page.locator('.strip').evaluate(el => el.scrollLeft), 0)
  await page.keyboard.press('Control+Alt+ArrowRight')
  assert.equal(await focused(page), c)
  await page.keyboard.press('Control+Alt+ArrowLeft')
  assert.equal(await focused(page), a)
  await page.keyboard.press('Control+b')
  await page.waitForFunction(() => document.querySelector('main').clientWidth === innerWidth - 16)
  await settle(page)
  await resize(f, 1, -202)
  await page.keyboard.press('Control+Alt+ArrowRight')
  await page.keyboard.press('Control+Alt+ArrowRight')
  await page.locator('.strip').evaluate(el => { el.scrollLeft += 160 })
  await resize(f, 2, -202)
  await page.locator('.strip').evaluate(el => { el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2 })
  await page.mouse.move(600, 20)
  await screenshots(f, 'strip-four')
  await page.keyboard.press('Control+b')
  await page.locator('[data-collapsed=false]').waitFor()
  await settle(page)
  await row(page, b).click()
  const box = await pane(page, b).boundingBox()
  assert.ok(box.x + box.width <= 1194)
  await page.keyboard.press('Control+n')
  await page.locator('.pane[data-new] .cm-content:focus').waitFor()
  await row(page, a).click()
  await page.getByRole('button', { name: '新建会话' }).click()
  await page.locator('.pane[data-new] .cm-content:focus').waitFor()
  assert.deepEqual(await order(page), [a, c, d, b, null])
  await row(page, e).click()
  assert.deepEqual(await order(page), [a, c, d, b, e])
  await pane(page, e).getByLabel('关闭窗格').click()
  assert.equal(await focused(page), b)
  assert.deepEqual(errors, [])
})

test('three columns share one screen, side drops split and title swaps keep drafts', async t => {
  const f = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const { page, app, seeded, errors } = f
  const [a, b, c, d] = seeded.map(s => s.id)
  const left = pane(page, a)
  const main = page.locator('main')
  const workspace = () => main.evaluate(el => el.clientWidth)
  const windowWidth = async width => {
    await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 720), width)
    await page.waitForFunction(w => innerWidth === w, width)
    await settle(page)
  }
  const aim = async (source, target, fraction, action) => {
    const rect = await target.boundingBox()
    await drag(page, source, rect.x + rect.width * fraction, rect.y + 200)
    await page.locator('.drop-preview').getByText(action).waitFor()
    await page.mouse.up()
  }
  await windowWidth(1580)
  await row(page, a).click()
  await left.locator('.cm-content').fill('还有哪些订单会受到影响？')
  await aim(row(page, b), left, .82, '并排')
  assert.deepEqual(await order(page), [a, b])
  assert.deepEqual(await widths(page), Array(2).fill(((await workspace()) - 8) / 2))
  await aim(row(page, c), pane(page, b), .19, '并排')
  assert.deepEqual(await order(page), [a, c, b])
  const three = ((await workspace()) - 16) / 3
  assert.ok((await widths(page)).every(w => Math.abs(w - three) < .05))
  assert.equal(await page.locator('.strip-indicator').isVisible(), false)
  await pane(page, b).locator('.shiki').waitFor()
  await left.locator('.markdown table').waitFor()
  const thought = left.locator('.reasoning > button')
  assert.equal(await thought.getAttribute('aria-expanded'), 'false')
  assert.equal(await thought.innerText(), '核对临界金额和优惠券的计算顺序。')
  const center = pane(page, c)
  await center.locator('.tools > .tool-head').click()
  await center.locator('.diff .tool-head').click()
  await center.locator('.patch-line').last().waitFor()
  assert.equal(await center.locator('.patch-line').count(), 6)
  assert.ok(await page.locator('.composer-settings').evaluateAll(bars => bars.length === 3 && bars.every(bar =>
    bar.scrollWidth <= bar.clientWidth && bar.offsetHeight < 40)))
  await page.mouse.move(720, 20)
  await screenshots(f, 'strip-three', 1580)
  const before = await widths(page)
  await resize(f, 1, 48)
  const after = await widths(page)
  assert.ok(Math.abs(after[0] - before[0]) < .05, 'first column moved')
  assert.ok(Math.abs(after[1] - before[1] - 48) < .05)
  assert.ok(Math.abs(after[2] - before[2] + 48) < .05)
  await page.locator('.gap').nth(1).dblclick()
  assert.ok((await widths(page)).every(w => Math.abs(w - three) < .05))
  await aim(left.locator('.pane-header'), pane(page, b), .5, '交换')
  assert.deepEqual(await order(page), [b, c, a])
  assert.equal(await left.locator('.cm-content').innerText(), '还有哪些订单会受到影响？')
  await pane(page, c).locator('.pane-header').dragTo(left.locator('.cm-content'))
  await left.locator('.chip[data-kind=thread]').waitFor()
  assert.deepEqual(await order(page), [b, c, a])
  await row(page, d).click({ modifiers: ['Control'] })
  assert.deepEqual(await order(page), [b, c, a, d])
  await page.locator('.strip-indicator').waitFor()
  assert.ok((await widths(page)).every(w => Math.abs(w - three) < .05))
  await windowWidth(1200)
  const two = ((await workspace()) - 8) / 2
  assert.ok((await widths(page)).every(w => w === two))
  const last = pane(page, d)
  assert.ok(await last.evaluate(el => el.getBoundingClientRect().right <= innerWidth))
  await windowWidth(900)
  const single = await workspace()
  assert.ok((await widths(page)).every(w => w === single))
  assert.ok(await last.evaluate(el => el.getBoundingClientRect().right <= innerWidth))
  await windowWidth(1580)
  await row(page, b).click()
  await page.locator('.gap').first().press('ArrowRight')
  assert.ok(Math.abs((await widths(page))[0] - three - 12) < .05)
  await page.locator('.gap').first().press('Enter')
  assert.ok((await widths(page)).every(w => Math.abs(w - three) < .05))
  assert.deepEqual(errors, [])
})

test('four visible panes stream concurrently without losing the bottom', async t => {
  let client
  const { page, app, errors, seeded } = await fixture(t, 8, '', async (_, env, seeded) => {
    client = await connect(t, env.LUMI_HOME)
    const panes = seeded.slice(0, 4).map(({ id }) => ({ thread: id, host: '', width: 380 }))
    await client.command('prefs.put', { key: 'layout', value: { panes, focused: 0, scroll: 0 } })
  })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1840, 720))
  await page.waitForFunction(() => document.querySelectorAll('.pane .cm-content').length === 4)
  assert.equal(await page.locator('.strip').evaluate(el => el.clientWidth >= el.scrollWidth), true)
  await settle(page)
  await Promise.all(seeded.slice(0, 4).map(({ id }) => client.command('thread.send', { to: id, message: 'script:stream' })))
  await page.waitForFunction(() => document.querySelectorAll('[data-writing=true]').length === 4)
  const metrics = await page.evaluate(async () => {
    const live = [...document.querySelectorAll('[data-writing=true]')]
    const boxes = live.map(el => el.closest('.transcript'))
    const previous = live.map(() => '')
    const changes = live.map(() => 0)
    const frames = [], tasks = []
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(t => t.duration)))
    observer.observe({ type: 'longtask' })
    const next = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())))
    const start = performance.now()
    let last = start, maxGap = 0
    while (live.some(el => el.isConnected && el.dataset.writing === 'true') && last - start < 8000) {
      const now = await next()
      frames.push(now - last)
      last = now
      for (const [i, box] of boxes.entries()) {
        maxGap = Math.max(maxGap, box.scrollHeight - box.clientHeight - box.scrollTop)
        const text = live[i].textContent
        if (text !== previous[i]) changes[i]++
        previous[i] = text
      }
    }
    await next()
    tasks.push(...observer.takeRecords().map(t => t.duration))
    observer.disconnect()
    frames.sort((a, b) => a - b)
    const p = q => +frames[Math.ceil(frames.length * q) - 1].toFixed(2)
    return { panes: 4, frames: frames.length, changes, p50: p(.5), p95: p(.95), max: p(1), tasks, maxGap,
      complete: previous.every(text => text.includes('第 50 组')) }
  })
  t.diagnostic(JSON.stringify(metrics))
  assert.ok(metrics.complete && metrics.changes.every(n => n > 50))
  assert.ok(metrics.p95 < 16.7)
  assert.deepEqual(metrics.tasks, [])
  assert.ok(metrics.maxGap <= 1)
  assert.deepEqual(errors, [])
})

test('header moves, centre replaces, file drop on transcript, chip pins, edge scroll', async t => {
  const { page, errors, seeded, cli } = await fixture(t, 8)
  const [a, b, c, d] = seeded.map(s => s.id)
  cli('send', c, 'echo')
  await row(page, a).click()
  await row(page, b).click({ modifiers: ['Control'] })
  await drag(page, pane(page, b).locator('.pane-header'), 290, 300)
  await page.mouse.up()
  assert.deepEqual(await order(page), [b, a])
  await drag(page, row(page, c), 480, 300)
  await page.mouse.up()
  await pane(page, c).locator('.cm-content').waitFor()
  await pane(page, c).locator('.turn').waitFor()
  assert.deepEqual(await order(page), [c, a])
  const cdp = await page.context().newCDPSession(page)
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', { type, x: 420, y: 300,
      data: { items: [], files: [resolve('package.json')], dragOperationsMask: 1 } })
  }
  await pane(page, c).locator('.chip[data-kind=file]').waitFor()
  await row(page, b).dragTo(pane(page, c).locator('.cm-content'))
  const chip = pane(page, c).locator('.chip[data-kind=thread]')
  await chip.waitFor()
  await drag(page, chip, 120, 108)
  const pin = await page.locator('.drop-targets > div').first().boundingBox()
  await page.mouse.move(pin.x + 15, pin.y + 10)
  await page.mouse.up()
  await page.locator('.row[data-kind=pinned]').waitFor()
  assert.equal(await page.locator('.row[data-thread="' + b + '"]').count(), 1)
  assert.equal(await page.locator('[data-kind=pinned] + .row').getAttribute('data-thread'), b)
  await row(page, d).click({ modifiers: ['Control'] })
  await row(page, c).click()
  await drag(page, row(page, a), 1180, 300)
  await page.waitForFunction(() => document.querySelector('.strip').scrollLeft > 180)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  assert.deepEqual(errors, [])
})

test('a file drop survives the first snapshot replacing the drag target', async t => {
  const { page, errors, seeded, cli } = await fixture(t, 8)
  const id = seeded[0].id
  cli('send', id, 'echo')
  await holdReply(page, 'thread/' + id)
  await row(page, id).click()
  await page.locator('.cm-content').waitFor()
  await page.waitForFunction(() => !!window.release)
  const cdp = await page.context().newCDPSession(page)
  const dispatch = type => cdp.send('Input.dispatchDragEvent', { type, x: 420, y: 300,
    data: { items: [], files: [resolve('package.json')], dragOperationsMask: 1 } })
  await dispatch('dragEnter')
  await dispatch('dragOver')
  await page.evaluate(() => window.release())
  await page.locator('.turn').waitFor()
  const files = page.locator('.chip[data-kind=file]')
  assert.equal(await files.count(), 0)
  await dispatch('drop')
  await settle(page)
  assert.equal(await files.count(), 1)
  assert.deepEqual(errors, [])
})

test('inbox and message jumps leave a following live transcript before positioning', async t => {
  const { page, seeded, errors, dir } = await fixture(t, 30)
  const thread = seeded[0].id
  const client = await connect(t, dir)
  const message = await client.command('thread.send', { to: thread, message: 'approval-history' })
  const inbox = page.locator('.row[data-kind=request][data-thread="' + thread + '"]')
  await inbox.waitFor()
  await row(page, thread).click()
  const box = page.locator('.transcript')
  const last = box.getByText('第 70 批验证完成', { exact: false })
  await last.waitFor()
  await settle(page)
  await inbox.click()
  const inViewport = target => target.evaluate(el => {
    const { top, bottom } = el.getBoundingClientRect()
    const viewport = el.closest('.transcript').getBoundingClientRect()
    return top >= viewport.top && bottom <= viewport.bottom
  })
  const decision = box.locator('.decision button:focus')
  await decision.waitFor()
  await settle(page)
  assert.ok(await inViewport(decision), 'focused approval is outside the transcript viewport')
  await page.locator('.latest').click()
  await last.waitFor()
  await settle(page)
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('lumi-open', { detail })),
    { host: '', thread, message })
  const target = box.locator('[data-id="' + message + '"] .user-message')
  await target.waitFor()
  await settle(page)
  assert.equal(await target.innerText(), 'approval-history')
  assert.ok(await inViewport(target), 'jumped to the wrong message')
  await page.locator('.latest').waitFor()
  assert.deepEqual(errors, [])
})

test('a single scroll to a history window end loads forward without following the live tail', async t => {
  const { page, errors } = await fixture(t, 8, '', async (cli, env, seeded) => {
    const thread = seeded[0].id
    await history(cli, thread, 160)
    const client = await connect(t, env.LUMI_HOME)
    const anchors = [['/' + thread, { id: '165', seq: 165, offset: 0 }]]
    await client.command('prefs.put', { key: 'layout', value: { panes: [{ host: '', thread, width: null }], focused: 0, anchors, scroll: 0 } })
  })
  const box = page.locator('.transcript[data-first="65"]')
  await box.locator('[data-id="165"]').waitFor()
  await settle(page)
  await box.evaluate(el => { el.scrollTop = el.scrollHeight })
  await box.locator('[data-id="265"]').waitFor({ state: 'attached' })
  await settle(page)
  const top = +(await anchor(box)).id
  assert.ok(top > 225 && top < 265, 'lost the history window at ' + top)
  await page.locator('.latest').click()
  await box.locator('[data-id="800"]').waitFor()
  await page.locator('.latest').waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('density shrink keeps the top record live and when restoring a saved layout', async t => {
  const { app, page, launch, cli, dir, seeded, errors } = await fixture(t, 5)
  const client = await connect(t, dir)
  const thread = seeded[0].id
  await history(cli, thread, 40)
  await row(page, thread).click()
  const box = pane(page, thread).locator('.transcript')
  await box.getByText(/第 40 批验证完成/).waitFor()
  await box.press('Home')
  await pane(page, thread).locator('.latest').waitFor()
  await box.evaluate(el => { el.scrollTop = el.scrollHeight / 2 })
  await settle(page)
  await page.locator('aside [aria-label=设置]').click()
  await page.getByRole('button', { name: '宽松' }).click()
  await page.locator('html[data-density=comfortable]').waitFor()
  await settle(page)
  const position = await box.evaluate(el => {
    const top = el.getBoundingClientRect().top
    const message = [...el.querySelectorAll('[data-record=user]')].find(r => r.getBoundingClientRect().top >= top)
    const offset = message.offsetHeight - 6
    el.scrollTop += message.getBoundingClientRect().top - top + offset
    return { id: message.dataset.id, offset }
  })
  await settle(page)
  assert.deepEqual(await anchor(box), position)
  const comfortable = await saved(client, value => spot(value, thread)?.id === position.id &&
    spot(value, thread).offset === position.offset)

  await page.getByRole('button', { name: '紧凑' }).click()
  await page.locator('html[data-density=compact]').waitFor()
  await settle(page)
  const height = await box.locator('[data-id="' + position.id + '"]').evaluate(el => el.offsetHeight)
  assert.ok(position.offset > height)
  const expected = { id: position.id, offset: height - 1 }
  assert.deepEqual(await anchor(box), expected)

  // Restore the same comfortable layout while the app starts in compact mode.
  await app.close()
  await client.command('prefs.put', { key: 'layout', value: comfortable })
  const restarted = await launch()
  await restarted.locator('html[data-density=compact]').waitFor()
  const restored = pane(restarted, thread).locator('.transcript')
  await restored.locator('[data-id="' + position.id + '"]').waitFor()
  const stored = await saved(client, value => spot(value, thread)?.offset !== position.offset)
  assert.deepEqual(await anchor(restored), expected)
  assert.deepEqual(spot(stored, thread), { ...spot(comfortable, thread), offset: expected.offset })
  assert.deepEqual(errors, [])
})

test('viewport resize while pinned, older record and layout survive an Electron restart', async t => {
  const f = await fixture(t, 8)
  const { page, launch, cli, errors, dir, seeded } = f
  const client = await connect(t, dir)
  const [a, b, c] = seeded.map(s => s.id)
  await history(cli, a, 160)
  await row(page, a).click()
  const box = pane(page, a).locator('.transcript')
  await box.locator('.markdown').filter({ hasText: '第 160 批验证完成' }).waitFor()
  await settle(page)
  const gap = () => box.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  const height = await box.evaluate(el => el.clientHeight)
  await pane(page, a).locator('.cm-content').fill('一\n二\n三\n四')
  await settle(page)
  assert.ok(await box.evaluate(el => el.clientHeight) < height)
  assert.equal(await gap(), 0)
  await row(page, b).click({ modifiers: ['Control'] })
  await resize(f, 0, 60)
  await settle(page)
  assert.equal(await gap(), 0)
  const first = Number(await box.getAttribute('data-first'))
  await box.evaluate(el => { el.scrollTop = 150 })
  await pane(page, a).locator('[data-first="' + (first - 200) + '"]').waitFor()
  await box.evaluate(el => { el.scrollTop = 1151 })
  await settle(page)
  const position = await anchor(box)
  assert.ok(+position.id < 301)
  await row(page, c).click({ modifiers: ['Control'] })
  const stored = await saved(client, value => value.panes.length === 3 && value.scroll > 0 && spot(value, a))
  assert.equal(spot(stored, a).id, position.id)
  assert.equal(spot(stored, a).offset, position.offset)
  assert.deepEqual(stored.panes.map(p => p.width), [514, 394, null])
  const restarted = await launch()
  await pane(restarted, c).locator('.cm-content').waitFor()
  assert.deepEqual(await order(restarted), [a, b, c])
  assert.equal(await focused(restarted), c)
  assert.equal(await restarted.locator('.strip').evaluate(el => el.scrollLeft), stored.scroll)
  await row(restarted, a).click()
  const restored = pane(restarted, a)
  await restored.locator('[data-id="' + position.id + '"]').waitFor()
  await restored.locator('.cm-content').getByText('四').waitFor()
  await restored.locator('.transcript[aria-busy=false]').waitFor()
  assert.deepEqual(await anchor(restored.locator('.transcript')), position)
  assert.deepEqual(errors, [])
})

async function remoteAlias(app, page, home, ...aliases) {
  if (!aliases.length) aliases = ['remote']
  // Substitute only the SSH transport. Both protocols, indexes and status
  // replies come from independent daemons with the same instance id.
  await app.evaluate(({ app }, { path, aliases }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/dist/main/main.js')
    const transport = load('./transport')
    const dial = transport.dial
    transport.hosts = () => ['', ...aliases]
    globalThis.remotes = new Map()
    globalThis.routes = []
    transport.dial = (host, bin) => host ? () => {
      if (remotes.get(host) === 'away') throw Error('unreachable')
      const socket = load('node:net').createConnection(path)
      remotes.set(host, socket)
      const write = socket.write
      socket.write = (data, ...rest) => {
        const op = /"thread\.(archive|restoreTriage)"/.exec(data)?.[1]
        if (op) routes.push(host + ' ' + op)
        return write.call(socket, data, ...rest)
      }
      return { input: socket, output: socket, close: () => socket.destroy() }
    } : dial(host, bin)
  }, { path: address(home), aliases })
  await page.reload()
  await page.locator('.dot[data-state=online]').nth(1).waitFor()
}

test('a remote image stays on the original machine and removing it survives a restart', async t => {
  let original, other
  const f = await fixture(t, 0, '', async (_, env) => {
    function server(name) {
      const home = resolve(env.LUMI_HOME, name)
      mkdirSync(home)
      writeFileSync(resolve(home, 'config.json'), JSON.stringify({
        default: 'fake', instances: [{ id: 'second', name: '另一个实例', harness: 'fake' }],
      }))
      return { home, ...daemon({ ...env, LUMI_HOME: home }) }
    }
    original = server('original')
    other = server('replacement')
  })
  const { page, dir } = f
  const local = await connect(t, dir)
  try {
    await original.start()
    const first = await connect(t, original.home, dir)
    const originalID = (await first.command('status', {})).machine.id
    await local.command('prefs.put', { key: 'composer.new', value: {
      host: 'remote', machine: originalID, instance: 'fake', cwd: original.home,
      settings: { permission: 'full' }, parts: [{ kind: 'text', text: '留在草稿里' }],
    } })
    await remoteAlias(f.app, page, original.home)
    const composer = page.locator('.pane[data-new] .composer')
    await page.getByRole('button', { name: '新建会话' }).click()
    await composer.getByText('remote', { exact: true }).waitFor()
    await composer.locator('.cm-content').focus()
    await pasteImage(page)
    const draft = await saved(local, value => value.parts.length === 2, 'composer.new')
    const held = await saved(first, value => value.parts.length === 1, 'composer.uploads')
    assert.equal(draft.machine, originalID)
    assert.deepEqual(held.parts, [{ id: draft.parts[1].id, kind: 'image' }])
    // Renaming the alias leaves both the upload and the user's choice intact.
    await remoteAlias(f.app, page, original.home, 'renamed')
    await page.getByRole('button', { name: '新建会话' }).click()
    await composer.getByText('renamed', { exact: true }).waitFor()
    await composer.getByText('完全访问', { exact: true }).waitFor()
    await composer.getByRole('button', { name: '移除图片' }).waitFor()
    assert.ok(await composer.getByRole('button', { name: '发送' }).isEnabled())
    first.close()
    await original.stop()
    await other.start()
    const replacement = await connect(t, other.home, dir)
    await remoteAlias(f.app, page, other.home)
    await page.getByRole('button', { name: '新建会话' }).click()
    await composer.getByRole('alert').filter({ hasText: '请连接原机器' }).waitFor()
    assert.ok(await composer.getByRole('button', { name: '发送' }).isDisabled())
    await composer.getByRole('button', { name: '移除图片' }).click()
    const text = await saved(local, value => value.parts.length === 1, 'composer.new')
    assert.equal(text.machine, originalID)
    assert.equal(text.settings.permission, 'full')
    assert.deepEqual(text.parts, [{ kind: 'text', text: '留在草稿里' }])
    assert.equal(await replacement.command('prefs.get', { key: 'composer.uploads' }), null)
    await composer.getByRole('alert').filter({ hasText: '重新选择目标机器' }).waitFor()
    assert.ok(await composer.getByRole('button', { name: '发送' }).isDisabled())
    await page.evaluate(() => {
      window.creations = []
      const post = MessagePort.prototype.postMessage
      MessagePort.prototype.postMessage = function(m, ...args) {
        if (m?.op === 'thread.create') window.creations.push(m)
        return post.call(this, m, ...args)
      }
    })
    await composer.locator('.cm-content').press('Enter')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    const search = page.locator('.command-input input')
    await search.fill('仍需确认')
    await page.keyboard.press('Enter')
    await page.getByText('没有匹配的会话').waitFor()
    assert.equal(await page.locator('.command-create .create-send').count(), 0)
    assert.equal(await composer.locator('.cm-content').innerText(), '留在草稿里')
    await search.press('Tab')
    await composer.locator('.cm-content').getByText('仍需确认').waitFor()
    assert.deepEqual(await page.evaluate(() => window.creations), [])

    const { id: nextID, home: nextHome } = (await replacement.command('status', {})).machine
    await composer.locator('[data-field=host]').click()
    await composer.locator('.settings-popup').getByText('remote', { exact: true }).click()
    await composer.getByText('询问', { exact: true }).waitFor()
    await composer.locator('button[data-field=cwd]').getByText(nextHome, { exact: true }).waitFor()
    const rebound = await saved(local, value => value.machine === nextID, 'composer.new')
    assert.deepEqual(rebound.settings, { permission: 'ask' })
    assert.equal(rebound.cwd, nextHome)
    await composer.locator('button[data-field=instance]').click()
    await composer.locator('.settings-popup').getByText('另一个实例', { exact: true }).click()
    await composer.locator('button[data-field=permission]').getByText('询问').waitFor()
    await composer.locator('[data-field=cwd]').click()
    await composer.getByLabel('工作目录').fill(original.home)
    await page.keyboard.press('Enter')
    await composer.getByLabel('工作目录').waitFor({ state: 'detached' })
    await composer.getByRole('button', { name: '发送' }).click()
    await page.locator('.user-message').getByText(/仍需确认/).waitFor()
    assert.deepEqual(await page.evaluate(() => window.creations.map(c => [c.target.machine, c.args.harness, c.args.permission])), [[nextID, 'second', 'ask']])
    await f.app.close()
    await original.start()
    const resumed = await connect(t, original.home, dir)
    const again = await f.launch()
    await remoteAlias(f.app, again, original.home)
    await saved(resumed, value => !value.parts.length, 'composer.uploads')
    assert.deepEqual(f.errors, [])
  } finally {
    await Promise.all([original.stop(), other.stop()])
  }
})

test('a project on another machine starts with a draft of its own', async t => {
  let remote
  const { app, page, dir, errors } = await fixture(t, 1, '', async (_, env) => {
    const home = resolve(env.LUMI_HOME, 'remote')
    mkdirSync(resolve(home, 'lighthouse'), { recursive: true })
    writeFileSync(resolve(home, 'config.json'), JSON.stringify({ default: 'fake', instances: [{ id: 'fake', harness: 'fake' }] }))
    remote = daemon({ ...env, LUMI_HOME: home })
  })
  const home = resolve(dir, 'remote'), cwd = resolve(home, 'lighthouse')
  await remote.start()
  try {
    const here = await connect(t, dir), there = await connect(t, home)
    await there.command('thread.create', { harness: 'fake', cwd, task: '第一个任务' }, undefined, { machine: (await there.command('status', {})).machine.id })
    await remoteAlias(app, page, home)
    const box = page.locator('.pane[data-new] .cm-content')
    const primary = process.platform === 'darwin' ? 'Meta' : 'Control'
    const start = async () => {
      await page.keyboard.press(primary + '+k')
      await page.locator('.command-input input').fill('lighthouse')
      await page.locator('.command-results').getByText('在 lighthouse 新建会话').click()
    }
    await page.keyboard.press(primary + '+n')
    await box.fill('给本机写的草稿')
    await start()
    await page.locator('.pane[data-new] .composer').getByText('remote', { exact: true }).waitFor({ state: 'attached' })
    await page.waitForFunction(() => document.querySelector('.pane[data-new] .cm-content:focus')?.textContent.trim() !== '给本机写的草稿')
    await page.keyboard.type('给远程的任务')
    await page.keyboard.press('Enter')
    const sent = async client => (await client.command('search', { query: '给远程的任务' })).conversations.length
    for (let i = 0; i < 100 && !await sent(there); i++) await delay(50)
    assert.deepEqual([await sent(here), await sent(there)], [0, 1])
    assert.equal((await saved(here, value => value.parts.length, 'composer.new')).parts[0].text, '给本机写的草稿')
    // An image on its way belongs to this machine as well.
    await page.locator('.scope-clear').click()
    await page.keyboard.press(primary + '+n')
    await box.fill('')
    await holdReply(page, 'upload')
    await pasteImage(page, false)
    await page.waitForFunction(() => window.release)
    await start()
    await page.locator('.pane[data-new] .composer').getByText('remote', { exact: true }).waitFor({ state: 'attached' })
    await page.evaluate(() => window.release())
    // The project has a draft of its own, so the list shows that project.
    await page.locator('.scope-clear').waitFor()
    await saved(here, value => value.parts.some(p => p.kind === 'image'), 'composer.new')
    assert.equal(await page.locator('.pane[data-new] .composer').getByRole('alert').count(), 0)
    assert.deepEqual(errors, [])
  } finally { await remote.stop() }
})

test('taking back works over any route to the machine', async t => {
  let remote
  const { app, page, dir, errors } = await fixture(t, 0, '', async (_, env) => {
    const home = resolve(env.LUMI_HOME, 'remote')
    mkdirSync(home)
    writeFileSync(resolve(home, 'config.json'), JSON.stringify({ default: 'fake', instances: [{ id: 'fake', harness: 'fake' }] }))
    remote = daemon({ ...env, LUMI_HOME: home })
  })
  const home = resolve(dir, 'remote')
  await remote.start()
  try {
    const there = await connect(t, home)
    const machine = (await there.command('status', {})).machine.id
    const id = await there.command('thread.create', { harness: 'fake', cwd: home, task: '远程任务' }, undefined, { machine })
    await remoteAlias(app, page, home, 'first', 'second')
    // One machine is listed once, so the second route can't be seen.
    while (await app.evaluate(() => remotes.size) < 2) await delay(50)
    await delay(500)
    await row(page, id).hover()
    await row(page, id).getByRole('button', { name: '搞定' }).click()
    await page.locator('.undo').waitFor()
    await page.mouse.move(700, 300)
    await row(page, id).waitFor({ state: 'detached' })
    await app.evaluate(() => {
      const socket = remotes.get('first')
      remotes.set('first', 'away')
      socket.destroy()
    })
    await delay(300)
    await page.keyboard.press((process.platform === 'darwin' ? 'Meta' : 'Control') + '+z')
    await row(page, id).waitFor()
    assert.deepEqual(await app.evaluate(() => routes), ['first archive', 'second restoreTriage'])
    assert.deepEqual(errors, [])
  } finally { await remote.stop() }
})

test('remote status, cross-host drag, merged search, offline startup and reconnect with a second private lumid', async t => {
  let remote
  const { app, page, seeded, dir, errors } = await fixture(t, 8, '', async (_, env) => {
    const home = resolve(env.LUMI_HOME, 'remote')
    mkdirSync(home)
    writeFileSync(resolve(home, 'config.json'), JSON.stringify({
      default: 'fake', instances: [{ id: 'fake', name: '远程助手', harness: 'fake', color: '#4a7fd9' }],
    }))
    remote = daemon({ ...env, LUMI_HOME: home })
  })
  const home = resolve(dir, 'remote')
  const client = await connect(t, dir)
  await remote.start()
  try {
    const other = await connect(t, home)
    const id = await other.command('thread.create', { harness: 'fake', cwd: home, task: '远程任务' }, undefined, { machine: (await other.command('status', {})).machine.id })
    await remoteAlias(app, page, home)
    const local = seeded[0].id
    await page.locator('.row[data-kind=more]').filter({hasText: '再显示 3 个'}).click()
    await row(page, local).click()
    await row(page, id).click({ modifiers: ['Control'] })
    await pane(page, id).locator('.cm-content').waitFor()
    await settle(page)
    const tint = el => el.evaluate(el => getComputedStyle(el).getPropertyValue('--accent').trim())
    assert.equal(await tint(row(page, id).locator('.mark')), '#4a7fd9')
    assert.equal(await tint(pane(page, id)), '#4a7fd9')
    assert.equal(await tint(pane(page, local)), '#d97a4a')
    assert.equal(await page.locator('.frame').evaluate(el => el.style.getPropertyValue('--accent')), '#4a7fd9')
    await row(page, id).dragTo(pane(page, local).locator('.cm-content'))
    await pane(page, local).getByText('只能引用同一台机器上的会话').waitFor()
    assert.equal(await pane(page, local).locator('.chip').count(), 0)
    await saved(client, value => value.panes[1]?.host === 'remote')
    await client.command('thread.send', { to: local, message: '本机任务' })
    await pane(page, local).locator('.markdown').getByText('本机任务').waitFor()
    await other.command('thread.send', { to: id, message: 'script:long 34' })
    await pane(page, id).getByText(/第 34 批验证完成/).waitFor()
    await client.command('thread.send', { to: local, message: 'script:long 34' })
    await pane(page, local).getByText(/第 34 批验证完成/).waitFor()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    const input = page.locator('.command-input input')
    const hits = page.locator('.command-results [role=option]')
    const threads = () => hits.evaluateAll(rows => rows.map(row => row.dataset.thread))
    await input.fill('验证完成')
    await hits.nth(1).waitFor()
    assert.deepEqual(await threads(), [local, id]) // the newer one first
    assert.deepEqual(await hits.locator('.command-second small').allTextContents(), ['34 条', '34 条'])
    // The user said 任务 in both, but the archived one comes last.
    await client.command('thread.archive', { thread: local, archived: true })
    await input.fill('任务')
    await hits.first().getByText('已搞定').waitFor({ state: 'detached' })
    await page.waitForFunction(id => document.querySelector('.command-results [role=option]')?.dataset.thread === id, id)
    assert.deepEqual(await threads(), [id, local])
    const name = (await other.command('status', {})).machine.name
    assert.ok((await hits.first().locator('small').first().textContent()).includes(name + ' · '))
    await client.command('thread.archive', { thread: local, archived: false })
    // Let the real daemon reject one malformed cursor while the other succeeds.
    await page.evaluate(() => {
      const post = MessagePort.prototype.postMessage
      MessagePort.prototype.postMessage = function(m, ...args) {
        if (m?.op === 'search' && m.host === 'remote') {
          m.args.cursor = 'invalid'
          MessagePort.prototype.postMessage = post
        }
        post.call(this, m, ...args)
      }
    })
    await input.fill('任')
    await page.locator('.command-notice').getByText(/ 搜索失败$/).waitFor()
    // Names are known here, whatever a machine says about its messages.
    assert.deepEqual((await threads()).toSorted(), [id, local].toSorted())
    await remote.stop()
    await page.locator('.command-notice').getByText(/ 离线，未搜索$/).waitFor()
    assert.deepEqual((await threads()).toSorted(), [id, local].toSorted())
    await page.keyboard.press('Escape')
    await page.reload()
    await pane(page, id).getByText('等待会话信息…').waitFor()
    await remote.start()
    await pane(page, id).locator('.cm-content').waitFor()
    assert.equal(await tint(pane(page, id)), '#4a7fd9')
    assert.deepEqual(errors, [])
  } finally { await remote.stop() }
})

test('unload after 1.5s, retain recent eight, running and approval panes, restore draft and anchor', async t => {
  const { page, cli, errors, seeded } = await fixture(t, 30)
  const [a, running, , approval] = seeded.map(s => s.id)
  await page.evaluate(() => {
    const post = MessagePort.prototype.postMessage
    window.unsubscribed = []
    MessagePort.prototype.postMessage = function(message, ...args) {
      if (message?.t === 'unsub') window.unsubscribed.push(message.topic)
      post.call(this, message, ...args)
    }
  })
  await history(cli, a, 20)
  await row(page, a).click()
  await row(page, running).click({ modifiers: ['Control'] })
  const first = pane(page, a)
  const box = first.locator('.transcript')
  await box.locator('.markdown').filter({ hasText: '第 20 批验证完成' }).waitFor()
  await first.locator('.cm-content').fill('留在这里')
  await box.evaluate(el => { el.scrollTop = 600 })
  await settle(page)
  const position = await anchor(box)
  await row(page, running).click()
  await row(page, approval).click({ modifiers: ['Control'] })
  const ids = await page.locator('.row[data-kind=thread]').evaluateAll(rows => rows.map(r => r.dataset.thread))
  const rest = ids.filter(id => ![a, running, approval, seeded[4].id].includes(id)).slice(0, 10)
  for (const id of rest) await row(page, id).click({ modifiers: ['Control'] })
  assert.equal(await box.count(), 1)
  await box.waitFor({ state: 'detached' })
  assert.ok(await page.evaluate(id => window.unsubscribed.includes('thread/' + id), a))
  assert.equal(await pane(page, running).locator('.transcript').count(), 1)
  assert.equal(await pane(page, approval).locator('.transcript').count(), 1)
  assert.equal(await page.locator('.transcript').count(), 12)
  await row(page, a).click()
  await first.locator('.cm-content').getByText('留在这里').waitFor()
  await first.locator('[data-id="' + position.id + '"]').waitFor()
  await settle(page)
  assert.deepEqual(await anchor(box), position)
  assert.deepEqual(errors, [])
})
