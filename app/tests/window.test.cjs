const assert = require('node:assert/strict')
const { test } = require('node:test')
const { placement } = require('../dist/main/window')
const { fixture, settle, startResize } = require('./fixture.cjs')

test('window width fits three columns on a laptop, and restored bounds follow the available screens', () => {
  const primary = { x: 0, y: 0, width: 1366, height: 728 }
  const second = { x: -1920, y: -150, width: 1920, height: 1040 }
  assert.ok(placement(primary, [primary]).width - 258 >= 1092)
  assert.equal(placement(second, [second]).width, 1760)
  const saved = { x: -1800, y: -100, width: 1550, height: 960, maximized: true }
  assert.deepEqual(placement(primary, [primary, second], saved), saved)
  assert.deepEqual(placement(primary, [primary], saved), { width: 1366, height: 728, maximized: true })
  assert.equal(placement(primary, [primary], { ...saved, x: -300, y: 0 }).x, 0)
})

test('window dimensions and sidebar survive a full desktop restart', async t => {
  const { app, page, launch, errors } = await fixture(t, 8)
  await page.locator('.row[data-kind=thread]').first().click()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 610))
  await page.waitForFunction(() => innerWidth === 980 && innerHeight === 610)
  await settle(page)
  const bar = page.getByRole('separator', { name: '调整侧边栏宽度' })
  const { x, y, width } = await bar.boundingBox()
  // Start near the far edge of the hit target, then move exactly 60 px.
  const grab = x + width - 2
  await page.mouse.move(grab, y + 100)
  await startResize({ page, app })
  await page.locator('[data-resizing=true]').waitFor()
  await page.mouse.move(grab + 60, y + 100, { steps: 4 })
  await page.mouse.up()
  await page.locator('[aria-valuenow="320"]').waitFor()
  await page.keyboard.press('Control+b')
  await page.locator('[data-collapsed=true]').waitFor()
  await page.waitForTimeout(650)
  const next = await launch()
  await next.locator('[data-collapsed=true]').waitFor()
  assert.deepEqual(await next.evaluate(() => [innerWidth, innerHeight]), [980, 610])
  await next.getByRole('button', { name: '展开侧边栏' }).click()
  await next.locator('[data-collapsed=false] [aria-valuenow="320"]').waitFor()
  assert.deepEqual(errors, [])
})
