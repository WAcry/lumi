const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { fixture, settle } = require('./fixture.cjs')

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const row = (page, id) => page.locator('.row[data-kind=thread][data-thread="' + id + '"]').last()
const pane = (page, id) => page.locator('.strip .pane[data-thread="' + id + '"]')
const float = (page, id) => page.locator('.float[data-thread="' + id + '"]')
const tag = page => page.locator('.desk-tag')
// The system's side of the window on the desktop with this title.
const system = (app, title, run = w => ({ ...w.getBounds(), visible: w.isVisible(), top: w.isAlwaysOnTop() })) =>
  app.evaluate(({ BrowserWindow }, [title, run]) => {
    const win = BrowserWindow.getAllWindows().find(w => w.getTitle() === title)
    return win && eval(run)(win)
  }, [title, String(run)])
// Playwright makes every page believe that it has the focus.
async function use(app, from, to, title) {
  await from.evaluate(() => window.dispatchEvent(new Event('blur')))
  await system(app, title, w => w.focus())
  await to.evaluate(() => window.dispatchEvent(new Event('focus')))
}
// The click that closes a window gets no answer from it.
const leave = async (small, button) => {
  const closed = small.waitForEvent('close')
  await button.click().catch(() => {})
  await closed
}
const near = (a, b, by = 2) => Math.abs(a - b) <= by

test('a window on the desktop is the same conversation, and comes back with its draft', async t => {
  const f = await fixture(t, 8, '', undefined, { seed: 'columns' }), { seeded, cli, errors } = f
  let { app, page } = f
  const [a, b] = seeded.map(s => s.id), name = '核对实现'
  await row(page, a).click()
  await row(page, b).click({ modifiers: ['Shift'] })
  await float(page, b).locator('.cm-content').fill('写到一半')
  const from = await float(page, b).boundingBox(), lumi = await system(app, 'Lumi', w => w.getContentBounds())
  let opened = app.waitForEvent('window')
  await float(page, b).getByLabel(/^移到桌面/).click()
  let small = await opened
  await small.locator('.cm-content').getByText('写到一半').waitFor()
  assert.equal(await float(page, b).count(), 0)
  // Right where it was, over everything else, and without the focus.
  const at = await system(app, name)
  assert.ok(near(at.x, lumi.x + from.x) && near(at.y, lumi.y + from.y) && near(at.width, from.width) && near(at.height, from.height), JSON.stringify([at, from, lumi]))
  assert.ok(at.visible && at.top)
  assert.equal(await system(app, 'Lumi', w => w.isFocused()), true)

  // It goes on while Lumi is out of sight.
  await system(app, 'Lumi', w => w.minimize())
  await small.locator('.cm-content').click()
  await small.keyboard.press('End')
  await small.keyboard.type('，写完了')
  await small.keyboard.press('Enter')
  await small.locator('.assistant-record').getByText('写到一半，写完了').waitFor()
  cli('send', b, 'script:approve')
  await small.getByRole('button', { name: '允许' }).click()
  await small.getByText('已收到许可').first().waitFor()
  await small.locator('.decision').waitFor({ state: 'detached' })

  // What is opened from it brings Lumi back.
  await small.keyboard.press(mod + '+k')
  await page.locator('.command-bar[open]').waitFor()
  await delay(100)
  assert.equal(await system(app, 'Lumi', w => w.isMinimized()), false)
  await page.keyboard.press('Escape')

  // Restarted, it is there again, and Lumi keeps the focus.
  await small.locator('.cm-content').fill('下一条')
  await app.close()
  page = await f.launch()
  ;({ app } = f)
  small = app.windows().find(w => w !== page) ?? await app.waitForEvent('window')
  await small.locator('.cm-content').getByText('下一条').waitFor()
  await delay(200)
  const again = await system(app, name)
  assert.ok(near(again.x, at.x) && near(again.y, at.y) && near(again.width, at.width) && near(again.height, at.height), JSON.stringify([again, at]))

  assert.equal(await system(app, 'Lumi', w => w.isFocused()), true)

  // Back in Lumi with the draft, then out to its column.
  await leave(small, small.getByLabel(/^收回 Lumi/))
  await float(page, b).locator('.cm-content:focus').getByText('下一条').waitFor()
  opened = app.waitForEvent('window')
  await page.keyboard.press(mod + '+o')
  small = await opened
  await small.locator('.cm-content:focus').getByText('下一条').waitFor()
  await leave(small, small.getByLabel(/^放回窗格/))
  await pane(page, b).locator('.cm-content:focus').getByText('下一条').waitFor()

  // Closed by the system, it only closes this one.
  opened = app.waitForEvent('window')
  await row(page, a).click({ button: 'right' })
  await page.getByRole('button', { name: '移到桌面' }).click()
  small = await opened
  await small.locator('.cm-content').waitFor()
  await settle(page)
  const closed = small.waitForEvent('close')
  await system(app, '免运费规则', w => w.close())
  await closed
  assert.equal(await page.locator('.pane[data-thread="' + a + '"]').count(), 0)
  assert.equal(await pane(page, b).count(), 1)
  assert.deepEqual(errors, [])
})

test('dragged past the edge of Lumi it lands on the desktop, and folds there into a tag', async t => {
  const { app, page, seeded, cli, errors } = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const [a, b] = seeded.map(s => s.id), name = '核对实现'
  await row(page, a).click()
  await row(page, b).click({ modifiers: ['Shift'] })
  await float(page, b).waitFor()
  await settle(page)
  const home = await float(page, b).boundingBox()
  const grab = async () => {
    const bar = await float(page, b).locator('.float-bar').boundingBox()
    await page.mouse.move(bar.x + 60, bar.y + 14)
    await page.mouse.down()
    await page.mouse.move(bar.x + 80, bar.y + 14, { steps: 2 })
  }
  // Out and in again is still the same drag.
  let opened = app.waitForEvent('window')
  await grab()
  await page.mouse.move(1260, 300, { steps: 3 })
  let small = await opened
  await small.locator('.float').waitFor()
  assert.equal(await float(page, b).evaluate(el => getComputedStyle(el).opacity), '0')
  const gone = small.waitForEvent('close')
  await page.mouse.move(700, 300, { steps: 3 })
  await gone
  assert.equal(await float(page, b).evaluate(el => getComputedStyle(el).opacity), '1')
  await page.mouse.up()
  await settle(page)
  const inside = await float(page, b).boundingBox()
  assert.ok(near(inside.x, 640, 12) && near(inside.y, 286, 12), JSON.stringify([inside, home]))

  opened = app.waitForEvent('window')
  await grab()
  await page.mouse.move(1260, 300, { steps: 3 })
  small = await opened
  await page.mouse.move(1300, 420, { steps: 3 })
  await page.mouse.up()
  await small.locator('.cm-content').waitFor()
  assert.equal(await float(page, b).count(), 0)
  const lumi = await system(app, 'Lumi', w => w.getContentBounds()), at = await system(app, name)
  const area = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
  assert.ok(near(at.x, Math.min(lumi.x + 1240, area.x + area.width - 10 - at.width), 3) && near(at.y, lumi.y + 406, 3), JSON.stringify([at, lumi]))

  for (const theme of ['light', 'dark']) {
    await small.emulateMedia({ colorScheme: theme })
    await settle(small)
    const png = await small.screenshot({ path: process.env.LUMI_SCREENSHOTS === '1' && 'screenshots/desk-' + theme + '.png', scale: 'css', animations: 'disabled' })
    assert.ok(near(png.readUInt32BE(16), home.width))
  }

  // Folded, it leaves its tag in the corner. That opens under the pointer.
  await small.getByLabel(/^缩起/).click()
  await tag(small).waitFor()
  await delay(400)
  assert.equal(await small.locator('.float').count(), 0, 'just folded under the pointer')
  const folded = await system(app, name)
  assert.ok(near(folded.x + folded.width, at.x + at.width, 3) && near(folded.y, at.y, 3) && folded.height < 45 && folded.width < 160, JSON.stringify([folded, at]))
  assert.ok(await system(app, name, w => w.getOpacity()) < 1)
  await small.mouse.move(-40, -40)
  await small.mouse.move(40, 12)
  await small.locator('.cm-content').waitFor()
  const open = await system(app, name)
  assert.ok(near(open.x, at.x, 3) && near(open.width, at.width, 3) && near(open.height, at.height, 3))
  await small.mouse.move(-40, -40)
  await tag(small).waitFor()

  // It says when something is waiting, and takes a click to stay open.
  cli('send', b, 'script:approve')
  await small.locator('.desk-tag[data-icon=attention]').waitFor()
  await delay(100)
  assert.equal(await system(app, name, w => w.getOpacity()), 1)
  await tag(small).click()
  await small.locator('.cm-content:focus').waitFor()
  await small.mouse.move(-40, -40)
  await delay(500)
  assert.equal(await small.locator('.float').count(), 1)
  await small.getByRole('button', { name: '允许' }).click()
  // Until they turn to something else.
  await use(app, small, page, 'Lumi')
  await tag(small).waitFor()

  // The tag can go anywhere too. Pressing it brings the focus, not the window.
  const grip = await system(app, name)
  await use(app, page, small, name)
  await delay(300)
  assert.equal(await tag(small).and(small.locator(':focus')).count(), 1)
  await small.mouse.move(40, 12)
  await small.mouse.down()
  await small.mouse.move(20, 30, { steps: 2 })
  await small.mouse.move(-460, -88, { steps: 4 })
  await delay(300)
  await small.mouse.up()
  await delay(200)
  const moved = await system(app, name)
  assert.ok(moved.width < 160 && moved.x < grip.x - 300 && moved.y < grip.y - 50, JSON.stringify([grip, moved]))

  // Resized by the system, it stays that way.
  await small.mouse.move(-700, -700)
  await delay(400)
  await tag(small).click()
  await small.locator('.cm-content').waitFor()
  await small.getByLabel(/^固定/).click()
  await system(app, name, w => w.setBounds({ x: 300, y: 120, width: 460, height: 380 }))
  await delay(900)
  const sized = await system(app, name)
  assert.ok(near(sized.x, 300, 3) && near(sized.width, 460, 3) && near(sized.height, 380, 3), JSON.stringify(sized))
  await small.getByLabel(/^缩起/).click()
  await tag(small).waitFor()
  await small.mouse.move(-40, -40)
  await tag(small).click()
  await small.locator('.cm-content').waitFor()
  await delay(200)
  assert.ok(near((await system(app, name)).width, 460, 3))
  assert.deepEqual(errors, [])
})

test('keys and menus work in a window on the desktop, and mean its conversation', async t => {
  const { app, page, seeded, errors } = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const [a, b, c] = seeded.map(s => s.id)
  await row(page, a).click()
  let opened = app.waitForEvent('window')
  await row(page, b).click({ button: 'right' })
  await page.getByRole('button', { name: '移到桌面' }).click()
  const small = await opened
  await small.locator('.cm-content').waitFor()
  await settle(page)
  // New ones begin in the corner of the screen.
  const area = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea), at = await system(app, '核对实现')
  assert.ok(near(at.x + at.width, area.x + area.width - 10, 3) && near(at.y + at.height, area.y + area.height - 10, 3), JSON.stringify([at, area]))

  await small.locator('.transcript').click()
  await small.keyboard.type('typed')
  assert.equal(await small.locator('.cm-content').innerText(), 'typed')
  await small.keyboard.press(mod + '+z')
  await small.waitForFunction(() => !document.querySelector('.cm-content').innerText.includes('typed'))
  await small.keyboard.press(mod + '+f')
  await small.locator('.find input:focus').waitFor()
  await small.keyboard.type('cents')
  await small.waitForFunction(() => document.querySelector('.find').innerText.includes('/') && CSS.highlights.get('lumi-search')?.size > 0)
  await small.keyboard.press('Escape')
  await small.keyboard.press('F2')
  await small.locator('.float-bar input').fill('换个名字')
  await small.keyboard.press('Enter')
  await row(page, b).getByText('换个名字').waitFor()
  await small.waitForFunction(() => document.title === '换个名字')

  // The menu fits in, also in a low window.
  await small.locator('.float-bar').click({ button: 'right', position: { x: 60, y: 14 } })
  const menu = small.locator('.menu[open]')
  await menu.waitFor()
  const box = await menu.boundingBox(), size = await small.evaluate(() => [innerWidth, innerHeight])
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= size[0] && box.y + box.height <= size[1], JSON.stringify([box, size]))
  await small.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text } })
  await menu.getByRole('button', { name: '复制 ID' }).click()
  assert.equal(await small.evaluate(() => window.copied), b)

  // It is zoomed along with Lumi and keeps its corner.
  await small.keyboard.press(mod + '+=')
  await small.waitForFunction(() => Math.abs(innerWidth - 348) < 3 && devicePixelRatio > 1.05)
  await delay(400)
  const zoomed = await system(app, '换个名字')
  assert.ok(near(zoomed.width, 348 * 1.1, 4) && near(zoomed.height, at.height * 1.1, 4), JSON.stringify([at, zoomed]))
  assert.ok(near(zoomed.x + zoomed.width, at.x + at.width, 4) && near(zoomed.y + zoomed.height, at.y + at.height, 4), JSON.stringify([at, zoomed]))
  await small.keyboard.press(mod + '+0')
  await small.waitForFunction(() => devicePixelRatio === 1)
  await delay(400)

  // The key that clears the view means this window in here.
  await small.keyboard.press(mod + '+Shift+h')
  await tag(small).and(small.locator(':focus')).waitFor()
  await small.keyboard.press(mod + '+Shift+h')
  await small.locator('.cm-content:focus').waitFor()
  await small.keyboard.down(mod)
  await small.keyboard.down('Shift')
  await small.keyboard.down('h')
  await small.keyboard.down('h')
  await tag(small).and(small.locator(':focus')).waitFor()
  await small.keyboard.down('h')
  await delay(200)
  assert.equal(await tag(small).count(), 1, 'a held key folds it once')
  for (const key of ['h', 'Shift', mod]) await small.keyboard.up(key)
  // A folded one opens for what goes on inside of it.
  await small.keyboard.press('F2')
  await small.locator('.float-bar input:focus').waitFor()
  await small.keyboard.press('Escape')
  await small.locator('.cm-content:focus').waitFor()
  await small.keyboard.press(mod + '+Shift+h')
  await tag(small).and(small.locator(':focus')).waitFor()
  await small.keyboard.press(mod + '+f')
  await small.locator('.find input:focus').waitFor()
  await small.keyboard.press('Escape')
  await small.locator('.float-bar').focus()
  await small.keyboard.press(mod + '+l')
  await small.locator('.cm-content:focus').waitFor()
  await small.getByLabel(/^固定/).click()

  // Another one from the keyboard takes the next spot.
  await row(page, c).click()
  opened = app.waitForEvent('window')
  await page.keyboard.press(mod + '+o')
  const other = await opened
  await other.locator('.cm-content:focus').waitFor()
  await settle(page)
  const second = await system(app, '发布前验证')
  assert.ok(second.y + second.height <= at.y || second.x + second.width <= at.x, JSON.stringify([second, at]))
  const closed = other.waitForEvent('close')
  await other.keyboard.press(mod + '+w').catch(() => {})
  await closed
  assert.equal(await page.locator('.pane[data-thread="' + c + '"]').count(), 0)
  // In the sidebar it is opened in Lumi as always. It has one place.
  const back = small.waitForEvent('close')
  await row(page, b).click()
  await pane(page, b).waitFor()
  await back

  // A tag goes out as a tag, and comes back after a reload.
  await pane(page, b).locator('.pane-lift').click({ modifiers: ['Shift'] })
  const inside = await page.locator('.float-tag').boundingBox(), lumi = await system(app, 'Lumi', w => w.getContentBounds())
  await page.locator('.float-tag').click({ button: 'right' })
  opened = app.waitForEvent('window')
  await page.getByRole('button', { name: '移到桌面' }).click()
  await tag(await opened).waitFor()
  const folded = await system(app, '换个名字')
  assert.ok(near(folded.x, lumi.x + inside.x) && near(folded.y, lumi.y + inside.y), JSON.stringify([folded, inside]))
  await delay(700)
  opened = app.waitForEvent('window')
  await page.reload()
  await tag(await opened).waitFor()
  assert.deepEqual(errors, [])
})

test('commands from a window on the desktop never reach a column behind it', async t => {
  const { app, page, seeded, errors } = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const [a, b, c] = seeded.map(s => s.id)
  const out = async id => {
    const opened = app.waitForEvent('window')
    await row(page, id).click({ button: 'right' })
    await page.getByRole('button', { name: '移到桌面' }).click()
    const small = await opened
    await small.locator('.cm-content').waitFor()
    await settle(page)
    return small
  }
  await row(page, a).click()
  let small = await out(b)

  // The list of commands is in Lumi, which takes the focus. It is still about
  // the conversation it was called up from.
  await small.locator('.cm-content').click()
  await small.keyboard.press(mod + '+k')
  await page.locator('.command-bar[open]').waitFor()
  await use(app, small, page, 'Lumi')
  await page.keyboard.type('改名')
  await page.keyboard.press('Enter')
  await small.locator('.float-bar input:focus').fill('桌面上的这个')
  await small.keyboard.press('Enter')
  await row(page, b).getByText('桌面上的这个').waitFor()
  await small.keyboard.press(mod + '+k')
  await page.locator('.command-bar[open]').waitFor()
  await use(app, small, page, 'Lumi')
  await page.keyboard.type('关闭窗格')
  let closed = small.waitForEvent('close')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await closed
  assert.equal(await pane(page, a).count(), 1)

  // It goes away with what it is about, rather than turn to something else.
  small = await out(b)
  await small.locator('.cm-content').click()
  await small.keyboard.press(mod + '+k')
  await page.locator('.command-bar[open]').waitFor()
  await use(app, small, page, 'Lumi')
  await leave(small, small.getByLabel(/^关闭/))
  await page.locator('.command-bar[open]').waitFor({ state: 'detached' })
  assert.equal(await pane(page, a).count(), 1)

  // Folded by turning to Lumi, it opens again for its new name.
  small = await out(b)
  await small.getByLabel(/^缩起/).click()
  await small.mouse.move(-40, -40)
  await tag(small).focus()
  await small.keyboard.press(mod + '+k')
  await page.locator('.command-bar[open]').waitFor()
  await use(app, small, page, 'Lumi')
  await tag(small).waitFor()
  await page.keyboard.type('改名')
  await page.keyboard.press('Enter')
  await small.locator('.float-bar input:focus').waitFor()
  await small.keyboard.press('Escape')
  // Steps are counted from it as well.
  await small.keyboard.press(mod + '+k')
  await page.locator('.command-bar[open]').waitFor()
  await use(app, small, page, 'Lumi')
  await page.keyboard.type('聚焦')
  await page.getByRole('option', { name: '聚焦左窗格' }).waitFor()
  assert.equal(await page.getByRole('option', { name: '聚焦右窗格' }).count(), 0)
  await page.getByRole('option', { name: '聚焦左窗格' }).click()
  await pane(page, a).locator('.cm-content:focus').waitFor()
  await delay(200)
  assert.equal(await pane(page, a).getAttribute('data-focused'), 'true')
  closed = small.waitForEvent('close')
  await row(page, b).click({ modifiers: ['Shift'] })
  await small.locator('.cm-content').waitFor()
  await leave(small, small.getByLabel(/^关闭/))
  await closed

  // Folded too.
  small = await out(b)
  await small.getByLabel(/^缩起/).click()
  await tag(small).focus()
  closed = small.waitForEvent('close')
  await small.keyboard.press(mod + '+w').catch(() => {})
  await closed
  assert.equal(await pane(page, a).count(), 1)

  // A step to a column brings back the window that it is in.
  small = await out(b)
  await small.locator('.cm-content').click()
  await system(app, 'Lumi', w => w.minimize())
  await small.keyboard.press(mod + '+Alt+ArrowLeft')
  await pane(page, a).and(page.locator('[data-focused=true]')).waitFor()
  await delay(200)
  assert.equal(await system(app, 'Lumi', w => w.isMinimized()), false)

  // Closed by a key while it is being dragged out, it leaves nothing behind.
  await row(page, c).click({ modifiers: ['Shift'] })
  await float(page, c).locator('.cm-content').click()
  const bar = await float(page, c).locator('.float-bar').boundingBox()
  await page.mouse.move(bar.x + 60, bar.y + 14)
  await page.mouse.down()
  const opened = app.waitForEvent('window')
  await page.mouse.move(1260, 300, { steps: 3 })
  const preview = await opened
  await preview.locator('.float').waitFor()
  closed = preview.waitForEvent('close')
  await page.keyboard.press(mod + '+w')
  await closed
  await page.mouse.up()
  assert.equal(await float(page, c).count(), 0)
  assert.deepEqual(errors, [])

  // They can't outlive the page that draws them.
  assert.equal(app.windows().length, 2)
  await app.evaluate(async ({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows(), lumi = all.find(w => w.getTitle() === 'Lumi')
    const gone = Promise.all(all.filter(w => w !== lumi).map(w => new Promise(done => w.once('closed', done))))
    lumi.webContents.forcefullyCrashRenderer()
    await gone
  })
})
