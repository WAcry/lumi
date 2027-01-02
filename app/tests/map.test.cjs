const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const assert = require('node:assert/strict')
const { connect, fixture, screenshots, settle, snapshot, startResize } = require('./fixture.cjs')

const pane = (page, id) => page.locator('.strip .pane[data-thread="' + id + '"]')
const float = (page, id) => page.locator('.float[data-thread="' + id + '"]')
const map = page => page.getByRole('region', { name: 'Agent 地图' })
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const card = (page, id) => map(page).locator('[role=treeitem][data-thread="' + id + '"]')
const toggle = page => page.getByRole('complementary', { name: '侧边栏' }).getByRole('button', { name: 'Agent 地图', exact: true })
const selected = page => map(page).getByRole('treeitem', { selected: true }).getAttribute('data-thread')
const fire = (page, name, detail) => page.evaluate(([name, detail]) =>
  window.dispatchEvent(new CustomEvent(name, { detail })), [name, detail])
// What the map must give back exactly as it was.
const columns = page => page.evaluate(() => ({
  panes: [...document.querySelectorAll('.strip .pane')].map(p => [p.dataset.thread, p.dataset.focused, p.getBoundingClientRect().left, p.getBoundingClientRect().width]),
  scroll: document.querySelector('.strip').scrollLeft,
  reading: document.querySelector('.strip .pane[data-focused=true] .transcript')?.scrollTop,
}))

async function show(page, thread) {
  // The window opens before the index arrives.
  await page.locator('.row[data-kind=thread]').first().waitFor()
  await fire(page, 'lumi-map', { host: '', thread })
  await map(page).waitFor()
  await settle(page)
}

async function inView(page, id) {
  await settle(page)
  assert.ok(await card(page, id).evaluate(el => {
    const a = el.getBoundingClientRect(), b = el.closest('[role=tree]').getBoundingClientRect()
    return a.top >= b.top && a.left >= b.left && a.bottom <= b.bottom && a.right <= b.right
  }), 'card is in view')
}

// Sending acknowledges the input before the fake adapter finishes. Wait for
// the local turn boundary that a subsequent fork or edit actually needs.
async function turn({ cli, dir }, thread, text) {
  cli('send', thread, text)
  for (let i = 0; i < 120; i++) {
    const events = await snapshot(dir, 'thread/' + thread)
    if (events.some(e => e.kind === 'turn.completed')) {
      return events.findIndex(e => e.kind === 'input' && e.origin === 'user') + 1
    }
    await delay(25)
  }
  assert.fail('fake turn did not finish')
}

test('a large family shows its conversations on the cards and reads only those on screen', async t => {
  const { page, dir, errors, seeded } = await fixture(t, 505, '', undefined, { seed: 'relations' })
  const [root, child, native, nested] = seeded.map(t => t.id)
  const client = await connect(t, dir)
  await client.command('thread.archive', { thread: nested, archived: true })
  await page.evaluate(() => {
    const post = MessagePort.prototype.postMessage
    window.reads = []
    MessagePort.prototype.postMessage = function (m, ...args) {
      if (m?.op === 'thread.preview') window.reads.push(m.args.thread)
      return post.call(this, m, ...args)
    }
  })
  await fire(page, 'lumi-open', { host: '', thread: root })
  await pane(page, root).getByText(/迁移脚本已经核实/).waitFor()
  const before = await columns(page)
  await toggle(page).click()
  assert.equal(await toggle(page).getAttribute('aria-pressed'), 'true')
  await card(page, root).getByText('这次发版前，还有哪些风险要处理？').waitFor()
  await card(page, root).getByText(/迁移脚本已经核实/).waitFor()
  assert.equal(await card(page, root).getAttribute('aria-current'), 'true')
  await inView(page, root)
  const mounted = await map(page).getByRole('treeitem').count()
  assert.ok(mounted < 40, mounted + ' cards')
  assert.ok((await page.evaluate(() => new Set(window.reads).size)) <= mounted)
  // The sidebar and the search stay available beside the map.
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox').waitFor()
  await page.keyboard.press('Escape')
  assert.ok(await map(page).isVisible())
  await button(map(page), '关闭地图').click()
  await map(page).waitFor({ state: 'hidden' })
  assert.deepEqual(await columns(page), before)
  assert.equal(await toggle(page).getAttribute('aria-pressed'), 'false')

  // Zooming out keeps the titles and stops reading.
  await show(page, root)
  const box = await map(page).getByRole('tree').boundingBox()
  await page.mouse.move(box.x + 500, box.y + 300)
  const interfaceZoom = await page.evaluate(() => innerWidth)
  await page.keyboard.down('Control')
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 120)
  await page.keyboard.up('Control')
  await button(map(page), '42%').or(button(map(page), '40%')).or(button(map(page), '41%')).waitFor()
  assert.equal(await page.evaluate(() => innerWidth), interfaceZoom)
  await map(page).locator('.digest').first().waitFor({ state: 'detached' })
  const reads = await page.evaluate(() => window.reads.length)
  await page.mouse.wheel(400, 400)
  await delay(500)
  assert.equal(await page.evaluate(() => window.reads.length), reads)
  // Resting on a small card brings up the same preview as in the sidebar.
  await page.keyboard.press('Home')
  await inView(page, root)
  await card(page, root).hover()
  await page.getByRole('region', { name: '预览 shipping-fix' }).getByText(/迁移脚本已经核实/).waitFor()
  await page.keyboard.press('Escape')
  await map(page).getByTitle('还原到 100%').click()
  await inView(page, root)

  // Ctrl opens beside and leaves. Another family or a stale machine doesn't.
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  const beside = await selected(page)
  assert.notEqual(beside, root)
  await page.keyboard.press('Control+Enter')
  await map(page).waitFor({ state: 'hidden' })
  await pane(page, beside).waitFor()
  assert.equal(await page.locator('.strip .pane').count(), 2)
  await fire(page, 'lumi-map', { host: '', machine: 'previous-machine', thread: root })
  await settle(page)
  assert.equal(await map(page).count(), 0)
  // One that is done is folded away, but not when the map opens on it.
  await show(page, nested)
  await card(page, nested).getByText('已搞定').waitFor()
  await inView(page, nested)
  assert.equal(await card(page, child).getAttribute('aria-expanded'), 'true')
  await show(page, native)
  await card(page, native).getByText('原生代理已核实迁移脚本。').waitFor()
  await inView(page, native)
  assert.deepEqual(errors, [])
})

test('the canvas moves past its cards, keeps them in place while folding and shows how they are related', async t => {
  const f = await fixture(t, 5, '', undefined, { seed: 'relations' })
  const { app, page, cli, dir, errors, seeded } = f
  const [root, child, native] = seeded.map(t => t.id)
  const client = await connect(t, dir)
  await turn(f, child, '确认发布前的检查范围')
  const branch = cli('fork', child)
  cli('rename', branch, '调整发布顺序')
  const side = await client.command('thread.fork', { thread: child, mode: 'side' })
  // The fake adapter echoes the side chat's instructions with its first prompt.
  await turn(f, side, '预发布环境')
  const seq = await turn(f, side, '预发布环境的数据是昨天同步的吗？')
  const edit = await client.command('thread.fork', { thread: side, mode: 'edit', seq })
  await turn(f, edit, '复核预发订单')
  await fire(page, 'lumi-open', { host: '', thread: root })
  await show(page, root)
  await map(page).getByRole('treeitem').nth(7).waitFor()
  // Fitted again, now that every branch has arrived.
  await toggle(page).click()
  await show(page, root)
  await card(page, edit).getByText('复核预发订单').first().waitFor({ state: 'attached' })
  assert.deepEqual(await map(page).locator('.map-lines [data-link]').evaluateAll(lines =>
    [...new Set(lines.map(line => line.dataset.link))].sort()), ['fork', 'side', 'spawn'])
  assert.equal(await card(page, side).locator('.map-actions').evaluate(el => getComputedStyle(el).opacity), '0')
  await screenshots(f, 'map')

  // Drag from a card. It pans, past the cards, and opens nothing.
  const tree = map(page).getByRole('tree'), box = await tree.boundingBox()
  await page.mouse.move(box.x + 120, box.y + 300)
  const from = await card(page, root).boundingBox()
  await startResize(f)
  await page.mouse.move(box.x + 620, box.y + 500, { steps: 8 })
  await page.mouse.up()
  await settle(page)
  const to = await card(page, root).boundingBox()
  assert.ok(Math.abs(to.x - from.x - 500) < 2 && Math.abs(to.y - from.y - 200) < 2, JSON.stringify([from, to]))
  assert.ok(await map(page).isVisible())
  await page.keyboard.press('Home')
  await inView(page, root)

  // Folding the branch leaves everything else where it was.
  const open = button(map(page), '折叠 reviewer')
  const place = await card(page, child).boundingBox()
  await card(page, child).hover()
  await open.click()
  await button(map(page), '展开 4 个会话 reviewer').waitFor()
  await settle(page)
  const after = await card(page, child).boundingBox()
  assert.ok(Math.abs(after.x - place.x) < 1 && Math.abs(after.y - place.y) < 1)
  assert.equal(await card(page, edit).count(), 0)
  assert.equal(await selected(page), child)
  // It is remembered, except where it would hide the current conversation.
  await page.keyboard.press('Escape')
  await show(page, root)
  assert.equal(await card(page, edit).count(), 0)
  await page.keyboard.press('Escape')
  await show(page, edit)
  await inView(page, edit)
  assert.equal(await card(page, edit).getAttribute('aria-current'), 'true')

  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setContentSize(640, 400)
    win.webContents.setZoomFactor(1.75)
  })
  await page.waitForFunction(() => innerWidth < 400)
  await page.keyboard.press('ArrowLeft')
  assert.equal(await selected(page), side)
  await inView(page, side)
  await page.keyboard.press('Home')
  await inView(page, edit)
  await page.keyboard.press('Escape')
  await map(page).waitFor({ state: 'hidden' })
  assert.deepEqual(errors, [])
})

test('the map keeps its place and the keyboard when a card goes away or the window shrinks', async t => {
  const f = await fixture(t, 8, '', undefined, { seed: 'relations' })
  const { page, dir, seeded, errors } = f
  const parent = seeded[0].id
  const client = await connect(t, dir)
  await show(page, parent)
  await card(page, parent).focus()
  await page.keyboard.press('ArrowRight')
  const gone = await selected(page)
  assert.notEqual(gone, parent)
  const before = await card(page, parent).boundingBox()
  await client.command('thread.archive', { thread: gone, archived: true })
  await card(page, gone).waitFor({ state: 'detached' })
  await settle(page)
  const after = await card(page, parent).boundingBox()
  assert.ok(Math.hypot(after.x - before.x, after.y - before.y) < 2, JSON.stringify([before, after]))
  assert.equal(await page.evaluate(() => document.activeElement.dataset.thread), parent)
  // It still has children on show, so it is not announced as folded.
  assert.equal(await card(page, parent).getAttribute('aria-expanded'), 'true')
  await page.keyboard.press('ArrowRight')
  const reading = await selected(page)
  assert.notEqual(reading, parent)
  await f.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(700, 420))
  await page.waitForFunction(() => innerWidth === 700)
  await delay(200)
  await inView(page, reading)
  assert.deepEqual(errors, [])
})

test('a request is answered on its card when it fits, and opens its conversation when it does not', async t => {
  const { page, seeded, errors } = await fixture(t, 8, '', (cli, env, seeded) => {
    cli('send', seeded[1].id, 'approval')
    cli('send', seeded[3].id, 'long-approval')
    cli('send', seeded[4].id, 'script:ask-one')
  }, { seed: 'relations' })
  const [root, short, , long, one] = seeded.map(t => t.id)
  await fire(page, 'lumi-open', { host: '', thread: root })
  await show(page, root)
  const waiting = map(page).getByTitle('下一个等你处理的会话')
  await waiting.getByText('等你处理 3').waitFor()
  await card(page, short).getByText('运行迁移测试').waitFor()
  // With a part of it out of sight, the button brings it into view first.
  await card(page, short).evaluate(el => {
    const box = el.closest('[role=tree]')
    box.scrollBy(el.getBoundingClientRect().left - box.getBoundingClientRect().left + 90, 0)
  })
  await settle(page)
  const allow = await button(card(page, short), '允许').boundingBox()
  await page.mouse.click(allow.x + allow.width / 2, allow.y + allow.height / 2)
  await inView(page, short)
  assert.equal(await button(card(page, short), '允许').isEnabled(), true)
  await button(card(page, short), '允许').click()
  await card(page, short).getByText('allowed').waitFor()
  assert.equal(await page.evaluate(() => document.activeElement.dataset.thread), short)
  await button(card(page, one), '提交回答').click({ force: true })
  assert.ok(await map(page).isVisible())
  await card(page, one).getByText('周末', { exact: true }).click()
  await button(card(page, one), '提交回答').click()
  await card(page, one).getByText('map[when:周末]').waitFor()
  await waiting.getByText('等你处理 1').waitFor()
  assert.equal(await map(page).locator('[data-waiting]').count(), 1)

  // A folded branch says that something inside is waiting.
  await card(page, short).focus()
  await page.keyboard.press('Space')
  await map(page).locator('.map-fold[data-urgent=waiting]').waitFor()
  assert.equal(await card(page, long).count(), 0)
  await waiting.click()
  await card(page, long).waitFor()
  assert.equal(await card(page, long).getByRole('button', { name: /允许|拒绝/ }).count(), 0)
  await card(page, long).getByText('Inspect generated changes').click()
  await map(page).waitFor({ state: 'hidden' })
  await pane(page, long).getByRole('button', { name: '允许' }).waitFor()
  assert.deepEqual(errors, [])
})

test('picture-in-picture stays above the map, and only going to a column leaves it', async t => {
  const { page, seeded, errors } = await fixture(t, 8, '', undefined, { seed: 'relations' })
  const [a, b, c, , d] = seeded.map(t => t.id)
  await fire(page, 'lumi-open', { host: '', thread: a })
  const input = pane(page, a).locator('.cm-content')
  await input.fill('保留这个问题')
  await show(page, a)
  await card(page, b).click({ modifiers: ['Shift'] })
  await float(page, b).waitFor()
  await card(page, d).hover()
  await button(map(page), '画中画 ' + await card(page, d).getAttribute('aria-label')).click()
  await float(page, d).waitFor()
  assert.ok(await map(page).isVisible())
  // Answering in a window doesn't send keys to the map.
  await float(page, b).locator('.cm-content').fill('在小窗里回复')
  await page.keyboard.press('Escape')
  assert.ok(await map(page).isVisible())
  await card(page, a).focus()
  await page.keyboard.press('Control+w')
  await map(page).waitFor({ state: 'hidden' })
  assert.equal(await page.locator('.float').count(), 2)
  assert.equal(await pane(page, a).count(), 1)
  assert.equal(await input.innerText(), '保留这个问题')

  // The same from the command bar, which acts on the column in use.
  await show(page, a)
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox').fill('关闭窗格')
  await page.getByRole('option', { name: '关闭窗格' }).click()
  await map(page).waitFor({ state: 'hidden' })
  assert.equal(await pane(page, a).count(), 1)

  // Lifting the only column out leaves the map up. Putting it back doesn't.
  await show(page, a)
  await page.keyboard.press('Shift+Enter')
  await float(page, a).waitFor()
  assert.ok(await map(page).isVisible())
  await button(float(page, a), '放回窗格 shipping-fix').click()
  await map(page).waitFor({ state: 'hidden' })
  await pane(page, a).waitFor()

  await show(page, a)
  await page.keyboard.press('Control+l')
  await map(page).waitFor({ state: 'hidden' })
  assert.ok(await input.evaluate(el => document.activeElement === el))
  await show(page, a)
  await card(page, c).click({ button: 'right' })
  const menu = page.getByRole('dialog', { name: '会话操作' })
  assert.equal(await menu.getByRole('button', { name: 'Agent 地图' }).count(), 0)
  await menu.getByRole('button', { name: '在右侧打开' }).click()
  await map(page).waitFor({ state: 'hidden' })
  await pane(page, c).waitFor()
  await page.keyboard.press('Control+n')
  await show(page, a)
  await page.keyboard.press('Control+n')
  await map(page).waitFor({ state: 'hidden' })
  assert.deepEqual(errors, [])
})

test('a card brought into view comes out from under the picture-in-picture windows', async t => {
  const { page, seeded, cli, errors } = await fixture(t, 8, '', undefined, { seed: 'relations' })
  const [a, b, , c, d] = seeded.map(t => t.id)
  cli('send', c, 'approval')
  await fire(page, 'lumi-open', { host: '', thread: a })
  await page.locator('.row[data-kind=request][data-thread="' + c + '"]').waitFor()
  await show(page, a)
  for (const thread of [b, d]) await fire(page, 'lumi-float', { host: '', thread })
  await float(page, d).waitFor()
  await settle(page)
  const covered = id => card(page, id).evaluate(el => {
    const a = el.getBoundingClientRect()
    return [...document.querySelectorAll('.float')].some(f => {
      const b = f.getBoundingClientRect()
      return b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top
    })
  })
  // Put one under the windows, and go back to it with the keyboard.
  await card(page, a).focus()
  const at = await card(page, a).boundingBox(), window = await float(page, b).boundingBox()
  await page.mouse.move(at.x + 20, at.y + 100)
  await page.mouse.down()
  await page.mouse.move(window.x + 40, window.y + 120, { steps: 5 })
  await page.mouse.up()
  assert.equal(await covered(a), true)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowLeft')
  assert.equal(await selected(page), a)
  await inView(page, a)
  assert.equal(await covered(a), false)
  await map(page).getByRole('button', { name: /^等你处理/ }).click()
  assert.equal(await selected(page), c)
  await inView(page, c)
  assert.equal(await covered(c), false)
  assert.deepEqual(errors, [])
})
