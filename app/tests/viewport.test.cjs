const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readingPane, resizeScroll } = require('../src/renderer/strip/viewport.ts')
const key = process.platform === 'darwin' ? 'Meta' : 'Control'

function view(width, sizes, scroll = 0) {
  let left = 0
  const columns = sizes.map(size => {
    const column = { left, right: left + size }
    left = column.right + 6
    return column
  })
  return { width, columns, scroll }
}

test('resize keeps the middle pane and restores two whole columns after a single column', () => {
  const wide = view(1200, [396, 396, 396])
  const narrow = view(382, [382, 382, 382])
  const two = view(942, [468, 468, 468])
  narrow.scroll = resizeScroll(wide, narrow, 1)
  // At this old offset, the middle pane already fits between two
  // partial neighbours. Scrolling only the focus into view would do nothing.
  assert.equal(narrow.scroll, 388)
  assert.equal(resizeScroll(narrow, two, 1), 474)
  assert.equal(resizeScroll(wide, two, 2), 474)
  assert.equal(resizeScroll(wide, two, 0), 0)
  const three = view(1092, Array(5).fill(360))
  assert.equal(resizeScroll(three, view(3000, Array(5).fill(996)), 2), 0)
})

test('resize preserves a reading pane away from focus, including the far end', () => {
  const two = view(942, [468, 468, 468, 468], 474)
  const narrow = view(642, [642, 642, 642, 642])
  assert.equal(resizeScroll(two, narrow, 3), 648)
  two.scroll = 948
  assert.equal(resizeScroll(two, narrow, 0), 1944)
  narrow.scroll = 500
  assert.equal(resizeScroll(narrow, two, 3), 474)
  assert.equal(resizeScroll(narrow, two, 0), 0)
})

test('resize fits unequal widths and fractional columns without dropping a whole pane', () => {
  const sizes = [500, 360, 360, 360]
  const manual = view(1120, sizes)
  assert.equal(resizeScroll(view(1598, sizes), manual, 1), 478)
  assert.equal(resizeScroll(view(1598, sizes), manual, 0), 0)
  const zoomed = view(1092.0625, Array(5).fill(360.03125))
  assert.equal(resizeScroll(view(640, Array(5).fill(640), 1292), zoomed, 2), 732.0625)
})

test('the counter follows a swipe without abandoning a partially visible focus during resize', () => {
  const narrow = view(382, [382, 382, 382], 300)
  assert.equal(readingPane(narrow, 0, 191), 1)
  assert.equal(readingPane(narrow, 0), 0)
  narrow.scroll = 100
  assert.equal(readingPane(narrow, 0, 191), 0)
})

test('window, sidebar and zoom show complete columns without fighting horizontal scroll or the divider', async t => {
  const { fixture, settle } = require('./fixture.cjs')
  const { app, page, seeded, errors } = await fixture(t, 4)
  const row = i => page.locator('.row[data-kind=thread][data-thread="' + seeded[i].id + '"]').last()
  const strip = page.locator('.strip')
  async function resize(width) {
    await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 720), width)
    await page.waitForFunction(w => innerWidth === w, width)
    await settle(page)
  }
  async function check(count, index) {
    const whole = await strip.evaluate(el => {
      const frame = el.parentElement.getBoundingClientRect()
      return [...el.children].flatMap((tile, i) => {
        const rect = tile.getBoundingClientRect()
        return rect.left >= frame.left - 1 && rect.right <= frame.right + 1 ? [i] : []
      })
    })
    assert.equal(whole.length, count, 'whole columns: ' + whole)
    assert.ok(whole.includes(index), 'reading column ' + index + ' missing from ' + whole)
  }

  await resize(1450)
  await row(0).click()
  for (const i of [1, 2]) await row(i).click({ modifiers: [key] })
  await row(1).click()
  await check(3, 1)
  await resize(640)
  await check(1, 1)
  await resize(1200)
  await check(2, 1)
  for (const count of [3, 2]) {
    await page.keyboard.press(key + '+b')
    await page.locator('.frame[data-collapsed=' + (count === 3) + ']').waitFor()
    await settle(page)
    await check(count, 1)
  }
  await resize(1020)
  await page.keyboard.press(key + '+=')
  await page.waitForFunction(() => innerWidth < 950)
  await settle(page)
  await check(1, 1)
  await page.keyboard.press(key + '+0')
  await page.waitForFunction(() => innerWidth === 1020)
  await settle(page)
  await check(2, 1)

  await resize(1200)
  await row(2).click()
  await row(3).click({ modifiers: [key] })
  await strip.evaluate(el => { el.scrollLeft = el.children[1].offsetLeft - el.children[0].offsetLeft })
  await settle(page)
  await resize(900)
  await check(1, 1)
  await resize(1200)
  await check(2, 1)
  assert.equal(await page.locator('.pane[data-focused=true]').getAttribute('data-thread'), seeded[3].id)
  await strip.evaluate(el => { el.scrollLeft = 123 })
  await settle(page)
  const first = () => strip.evaluate(el => el.children[0].getBoundingClientRect().width)
  const before = await first()
  await page.locator('.gap').first().press('ArrowRight')
  await settle(page)
  assert.equal(await first(), before + 12)
  assert.equal(await strip.evaluate(el => el.scrollLeft), 123)
  await resize(1230)
  await check(2, 1)
  assert.equal(await first(), before + 12)
  assert.deepEqual(errors, [])
})

test('overflow navigation switches panes and follows the reader away from keyboard focus', async t => {
  const { fixture, settle } = require('./fixture.cjs')
  const { app, page, seeded, errors } = await fixture(t, 3)
  const nav = page.getByRole('navigation', { name: '窗格导航' })
  const prev = nav.getByRole('button', { name: '上一个窗格' })
  const next = nav.getByRole('button', { name: '下一个窗格' })
  const counter = nav.getByRole('button', { name: '切换窗格' })
  const menu = page.getByRole('menu', { name: '已打开的窗格' })
  const row = i => page.locator('.row[data-kind=thread][data-thread="' + seeded[i].id + '"]').last()
  const number = async () => (await counter.textContent()).replace(/\s/g, '')
  async function check(i) {
    const pane = page.locator('.pane[data-focused=true][data-thread="' + seeded[i].id + '"]')
    await pane.waitFor()
    await settle(page)
    assert.equal(await number(), (i + 1) + '/3')
    assert.ok(await pane.evaluate(el => {
      const { left, right } = el.getBoundingClientRect()
      const frame = el.closest('.strip-wrap').getBoundingClientRect()
      return left >= frame.left - 1 && right <= frame.right + 1
    }))
  }
  await row(0).click()
  await row(1).click({ modifiers: [key] })
  assert.equal(await nav.count(), 0)
  await row(2).click({ modifiers: [key] })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(640, 400))
  await page.waitForFunction(() => innerWidth === 640)
  await check(2)
  assert.ok(await next.isDisabled())
  assert.ok(await prev.getAttribute('title') && await next.getAttribute('title'))
  await prev.click()
  await check(1)
  await page.locator('.pane[data-focused=true]:focus-within').waitFor()
  await counter.click()
  await menu.locator('[aria-checked=true]:focus').waitFor()
  const left = await nav.evaluate(el => el.getBoundingClientRect().left)
  assert.ok(Math.abs(await menu.evaluate(el => el.offsetLeft) - left) <= 1, 'pane picker opens under the arrows')
  assert.deepEqual(await menu.locator('bdi').allTextContents(), ['shipping-fix', 'reviewer', 'tests'])
  await page.keyboard.press('ArrowDown')
  await menu.locator('button:last-child:focus').waitFor()
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  assert.ok(await counter.evaluate(el => document.activeElement === el))
  await counter.press('ArrowDown')
  await menu.locator('[aria-checked=true]:focus').waitFor()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await check(0)
  await counter.click()
  await menu.getByText('tests', { exact: true }).click()
  await check(2)
  await page.locator('.strip').evaluate(el => { el.scrollLeft = 0 })
  await settle(page)
  assert.equal(await number(), '1/3')
  assert.ok(await prev.isDisabled())
  assert.equal(await page.locator('.pane[data-focused=true]').getAttribute('data-thread'), seeded[2].id)
  await next.click()
  await check(1)
  await counter.click()
  await menu.waitFor()
  await page.keyboard.press(key + '+3')
  await menu.waitFor({ state: 'hidden' })
  await check(2)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1450, 720))
  await nav.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('640 × 400 keeps navigation clear of window controls and a long picker usable at every zoom', async t => {
  const { fixture, settle } = require('./fixture.cjs')
  const { zoomLevels } = require('../src/shared/appearance.ts')
  const { app, page, errors } = await fixture(t, 12)
  const rows = page.locator('.row[data-kind=thread]')
  await rows.nth(11).waitFor()
  const ids = await rows.evaluateAll(els => els.map(el => el.dataset.thread))
  for (const [i, id] of ids.entries()) {
    await page.locator('.row[data-kind=thread][data-thread="' + id + '"]').last().click({ modifiers: i ? [key] : [] })
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(640, 400))
  await page.waitForFunction(() => innerWidth === 640)
  const nav = page.locator('.strip-nav')
  for (const level of [...zoomLevels.filter(n => n < 100).reverse(), ...zoomLevels.filter(n => n >= 100)]) {
    await page.keyboard.press(key + '+' + (level < 100 ? '-' : level === 100 ? '0' : '='))
    await page.waitForFunction(n => Math.abs(innerWidth * n / 100 - 640) < 2, level)
    await settle(page)
    const geometry = await nav.evaluate(el => {
      const nav = el.getBoundingClientRect()
      const overlay = navigator.windowControlsOverlay
      const right = overlay?.visible ? overlay.getTitlebarAreaRect().right : innerWidth
      const toggle = document.querySelector('.toggle.reveal, aside:not([inert]) .toggle').getBoundingClientRect()
      const region = node => getComputedStyle(node).getPropertyValue('app-region') ||
        getComputedStyle(node).getPropertyValue('-webkit-app-region')
      return {
        clear: nav.left >= toggle.right && nav.right <= right && nav.top >= -1 &&
          nav.bottom <= el.parentElement.getBoundingClientRect().top + 1,
        drag: region(document.querySelector('.drag-region')),
        usable: [...el.querySelectorAll(':scope > button')].every(button => {
          const box = button.getBoundingClientRect()
          return region(button) === 'no-drag' && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
        }),
      }
    })
    assert.deepEqual(geometry, { clear: true, drag: 'drag', usable: true }, level + '%')
  }
  await nav.getByRole('button', { name: '切换窗格' }).click()
  const menu = page.getByRole('menu', { name: '已打开的窗格' })
  await menu.locator('button:last-child:focus').waitFor()
  assert.ok(await menu.evaluate(el => {
    const box = el.getBoundingClientRect()
    const checked = el.querySelector('[aria-checked=true]').getBoundingClientRect()
    return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && el.scrollHeight > el.clientHeight &&
      checked.top >= box.top && checked.bottom <= box.bottom
  }))
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await menu.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('.pane[data-focused=true]').getAttribute('data-thread'), ids[0])
  assert.deepEqual(errors, [])
})
