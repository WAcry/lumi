const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { fixture, pasteImage, settle } = require('./fixture.cjs')
const { defaultType, typography, zoomLevels } = require('../dist/shared/appearance')

const key = process.platform === 'darwin' ? 'Meta' : 'Control'
const button = (el, name) => el.getByRole('button', { name, exact: true })
const prefs = f => JSON.parse(readFileSync(join(f.dir, 'profile', 'settings.json')))
const setting = (page, name) => page.locator('.appearance').getByLabel(name, { exact: true })
const open = async page => {
  await page.keyboard.press(key + '+,')
  await page.locator('.settings[open] .appearance').waitFor()
}
const resize = (f, width, height) => f.app.evaluate(({ BrowserWindow }, [w, h]) =>
  BrowserWindow.getAllWindows()[0].setContentSize(w, h), [width, height])

test('font preferences normalize fallback families and ignore invalid fields independently', () => {
  assert.deepEqual(typography({ ui: '  "Inter" ，  微软雅黑, ', mono: " 'Fira Code', Consolas", body: 'foo\nbar',
    bodySize: 24, codeSize: 2, lineHeight: 30, wrap: 'false' }), {
    ...defaultType, ui: 'Inter, 微软雅黑', mono: 'Fira Code, Consolas', bodySize: 24,
  })
})

test('window colors and local font choices preview, persist and reset independently', async t => {
  const f = await fixture(t)
  const { page } = f
  await page.evaluate(() => {
    window.calls = 0
    Object.defineProperty(window, 'queryLocalFonts', { value: async () => {
      if (++window.calls === 3) throw new Error('Local font access disabled')
      return ['Arial', 'Cascadia Mono', 'Microsoft YaHei', 'Microsoft YaHei'].map(family => ({ family }))
    } })
  })
  await open(page)
  const d = page.locator('.settings')
  const frame = page.locator('.frame')
  await d.getByRole('radio', { name: '浅粉' }).press('ArrowRight')
  await page.locator('.frame[data-frame=iris]').waitFor()
  assert.equal(await page.evaluate(() => window.calls), 0)
  const choose = async (label, query) => {
    await button(d, label).click()
    const input = setting(page, '查找' + label)
    await input.fill(query)
    return input
  }
  const body = await choose('正文字体', '雅黑')
  await d.getByRole('option', { name: '微软雅黑', exact: true }).waitFor()
  assert.equal(await d.locator('.font-menu [role=option]').count(), 1)
  await body.fill('Consolaz')
  await d.getByText(/本机未找到/).waitFor()
  await d.getByRole('option', { name: /自定义名称/ }).waitFor()
  await body.fill('雅黑')
  await body.press('Enter')
  await d.locator('.font-picker[title="Microsoft YaHei"]').waitFor()
  const mono = await choose('等宽字体', '')
  await d.getByRole('option', { name: 'Cascadia Mono', exact: true }).waitFor()
  await mono.press('ArrowDown')
  await mono.press('Enter')
  await d.locator('.font-picker[title="Cascadia Mono"]').waitFor()
  const ui = await choose('界面字体', 'Inter， "Microsoft YaHei"')
  await d.getByText(/可直接输入字体名/).waitFor()
  await ui.press('Enter')
  await setting(page, '正文字号').selectOption('18')
  await setting(page, '代码字号').selectOption('16')
  await setting(page, '正文行距').selectOption('1.85')
  await setting(page, '自动换行').click()
  await d.locator('[role=switch][aria-checked=false]').waitFor()
  const expected = { body: 'Microsoft YaHei', mono: 'Cascadia Mono', ui: 'Inter, Microsoft YaHei',
    bodySize: 18, lineHeight: 1.85, codeSize: 16, wrap: false }
  assert.deepEqual(prefs(f).typography, expected)
  await (await choose('等宽字体', 'unapplied')).press('Escape')
  assert.ok(await d.isVisible())
  assert.match(await frame.evaluate(el => getComputedStyle(el).fontFamily), /^Inter,/)
  assert.match(await d.locator('.font-preview code').evaluate(el => getComputedStyle(el).fontFamily), /Cascadia Mono/)
  assert.equal(await d.locator('.font-preview').evaluate(el => getComputedStyle(el).lineHeight), '33.3px')
  await page.keyboard.press('Escape')
  const next = await f.launch()
  await next.locator('.frame[data-frame=iris]').waitFor()
  assert.deepEqual(await next.locator('.cm-content').evaluate(el => {
    const style = getComputedStyle(el)
    return [style.fontFamily.includes('Microsoft YaHei'), style.fontSize, style.lineHeight]
  }), [true, '18px', '33.3px'])
  await open(next)
  await button(next, '恢复字体与排版').click()
  await next.locator('[role=switch][aria-checked=true]').waitFor()
  assert.deepEqual(prefs(f).typography, defaultType)
  assert.equal(prefs(f).frame, 'iris')
  assert.deepEqual(f.errors, [])
})

test('code and file changes wrap independently without changing line numbers or copied text', async t => {
  const { page, errors } = await fixture(t)
  const word = 'v'.repeat(216)
  const code = "  const example = '" + word + "'"
  const patch = '--- a/test.ts\n+++ b/test.ts\n@@ -7 +7 @@\n-' + word + '\n+' + word + '!'
  const text = '布局测试\n\n```ts\n' + code + '\n```\n\n```diff\n' + patch + '\n```'
  await page.locator('.cm-content').focus()
  await page.keyboard.insertText(text)
  await page.keyboard.press('Enter')
  const block = page.locator('.code-block')
  const diff = page.locator('.diff')
  await block.locator('.shiki').waitFor()
  await diff.locator('.tool-head').click()
  const lines = diff.locator('.patch-line[data-line="7"]')
  await lines.last().waitFor()
  const wraps = el => el.locator('pre').evaluate(pre => pre.scrollWidth <= pre.clientWidth)
  const toggle = async el => {
    await el.hover()
    await button(el, '自动换行').click()
  }
  const height = () => lines.first().evaluate(el => el.offsetHeight)
  assert.equal(await lines.count(), 2)
  assert.ok(await wraps(block) && await wraps(diff))
  const tall = await height()
  await toggle(block)
  assert.equal(await wraps(block), false)
  assert.equal(await wraps(diff), true)
  await toggle(diff)
  assert.equal(await wraps(diff), false)
  assert.ok(await height() < tall)
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text } })
  await diff.hover()
  await button(diff, '复制改动').click()
  assert.ok((await page.evaluate(() => window.copied)).includes('@@ -7 +7 @@\n-' + word + '\n+' + word + '!'))
  await block.hover()
  await button(block, '复制代码').click()
  assert.equal((await page.evaluate(() => window.copied)).trimEnd(), code)
  // Virtualize both blocks out of the DOM, then read them again.
  await page.locator('.cm-content').fill('script:long 35')
  await page.keyboard.press('Enter')
  const view = page.locator('.transcript')
  await block.waitFor({ state: 'detached' })
  await view.evaluate(el => { el.scrollTop = 0 })
  await block.locator('.shiki').waitFor()
  await diff.locator('pre').waitFor()
  assert.equal(await wraps(block), false)
  assert.equal(await wraps(diff), false)
  await toggle(block)
  await open(page)
  await setting(page, '自动换行').click()
  await page.locator('[role=switch][aria-checked=false]').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await wraps(block), false)
  assert.equal(await wraps(diff), false)
  assert.deepEqual(errors, [])
})

test('only a modified wheel zooms, shortcut and settings share the saved zoom without rewriting font sizes', async t => {
  const f = await fixture(t, 3)
  const { page } = f
  await resize(f, 1000, 550)
  await page.waitForFunction(() => innerWidth === 1000)
  await page.locator('.row[data-kind=thread]').first().click()
  await page.locator('.transcript').waitFor()
  await open(page)
  await setting(page, '正文字号').selectOption('17')
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.font-preview')).fontSize === '17px')
  await page.keyboard.press('Escape')
  const zoom = () => f.app.evaluate(({ BrowserWindow }) =>
    Math.round(BrowserWindow.getAllWindows()[0].webContents.getZoomFactor() * 100))
  const expectZoom = async (p, n) => {
    await p.waitForFunction(n => Math.abs(innerWidth * n / 100 - 1000) < 2, n)
    assert.equal(await zoom(), n)
    assert.equal(prefs(f).zoom, n)
  }
  await page.mouse.move(700, 220)
  await page.mouse.wheel(0, -120)
  await settle(page)
  assert.equal(await zoom(), 100)
  await page.keyboard.down(key)
  await page.mouse.wheel(0, -120)
  await expectZoom(page, 110)
  await page.mouse.wheel(0, 120)
  await expectZoom(page, 100)
  await page.keyboard.up(key)
  await page.mouse.wheel(0, 120)
  await settle(page)
  await expectZoom(page, 100)
  await page.locator('.cm-content').focus()
  await page.keyboard.press(key + '+=')
  await page.keyboard.press(key + '+=')
  await expectZoom(page, 120)
  await page.keyboard.press(key + '+-')
  await expectZoom(page, 110)
  await open(page)
  await button(page.locator('.appearance'), '放大').click()
  await expectZoom(page, 120)
  await page.keyboard.press('Escape')
  const next = await f.launch()
  await expectZoom(next, 120)
  await next.keyboard.press(key + '+0')
  await expectZoom(next, 100)
  assert.equal(prefs(f).typography.bodySize, 17)
  await next.locator('.cm-content .cm-placeholder').waitFor()
  assert.deepEqual(f.errors, [])
})

test('large zoom in a short window keeps directory, font, image and send controls usable, then restores the sidebar', async t => {
  const f = await fixture(t)
  const { page } = f
  await resize(f, 640, 400)
  await page.waitForFunction(() => innerWidth === 640)
  const inView = el => el.evaluate(node => {
    const rect = node.getBoundingClientRect()
    return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth &&
      node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
  })
  for (let i = 0; i < 8; i++) await page.keyboard.press(key + '+=')
  await page.waitForFunction(() => innerWidth < 370)
  await settle(page)
  assert.equal(prefs(f).zoom, 175)
  await button(page, '展开侧边栏').click()
  await page.locator('.frame[data-peek=true]').waitFor()
  await open(page)
  const d = page.locator('.settings')
  assert.equal(await d.locator('.settings-content').evaluate(el => el.clientWidth === el.scrollWidth), true)
  await button(d, '正文字体').click()
  await setting(page, '查找正文字体').waitFor()
  assert.ok(await inView(setting(page, '查找正文字体')))
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await button(page, '目录').click()
  const choose = button(page, '选择此目录')
  await page.locator('.choose-dir:enabled').waitFor()
  assert.ok(await inView(choose))
  await choose.click()
  await page.locator('.cm-content').focus()
  await page.keyboard.insertText('此处有很长的草稿。'.repeat(30))
  await pasteImage(page)
  await settle(page)
  for (const selector of ['.composer-send', '.composer-attach', '.composer-images button', '[data-field=model]']) {
    assert.ok(await inView(page.locator('.composer ' + selector)), selector)
  }
  await page.keyboard.press(key + '+0')
  await page.locator('.frame[data-collapsed=false]').waitFor()
  await settle(page)
  assert.ok(await inView(button(page, '折叠侧边栏')))
  assert.deepEqual(f.errors, [])
})

test('a long transcript follows the latest response or preserves its reading anchor under zoom and font changes', async t => {
  const { page, cli, errors } = await fixture(t)
  const id = cli('new', '-H', 'fake', 'script:long 180')
  await page.locator('.row[data-kind=thread][data-thread="' + id + '"]').click()
  const view = page.locator('.transcript')
  await view.locator('[data-id="900"]').waitFor()
  const position = () => view.evaluate(el => {
    const top = el.getBoundingClientRect().top
    const first = [...el.querySelectorAll('.record')].find(row => row.getBoundingClientRect().bottom > top)
    return { id: first.dataset.id, offset: top - first.getBoundingClientRect().top,
      gap: el.scrollHeight - el.scrollTop - el.clientHeight }
  })
  const zoom = async (symbol, n) => {
    await page.keyboard.press(key + '+' + symbol)
    await page.waitForFunction(n => Math.abs(innerWidth * n / 100 - 1200) < 2, n)
    await settle(page)
  }
  // Check against Chromium's actual scroll limit. CSS height subtraction
  // can give a false positive on either side of a fractional zoom boundary.
  let previous = 100
  for (const level of [...zoomLevels.filter(n => n > 100), ...zoomLevels.slice(0, -1).reverse(), 100]) {
    await zoom(level === 100 ? '0' : level > previous ? '=' : '-', level)
    const movement = await view.evaluate(el => {
      const top = el.scrollTop
      el.scrollTop = el.scrollHeight
      return el.scrollTop - top
    })
    assert.equal(movement, 0, 'lost the tail at ' + level + '%')
    assert.equal(await page.locator('.latest').count(), 0, 'left follow at ' + level + '%')
    previous = level
  }
  await zoom('=', 110)
  await view.evaluate(el => { el.scrollTop = el.scrollHeight - 2650 })
  await settle(page)
  const initial = await position()
  assert.ok(initial.gap > 1500)
  const check = async () => {
    const after = await position()
    assert.equal(after.id, initial.id)
    assert.ok(Math.abs(after.offset - initial.offset) <= 2, JSON.stringify({ initial, after }))
  }
  await zoom('=', 120)
  await check()
  await zoom('0', 100)
  await check()
  await open(page)
  await setting(page, '正文字号').selectOption('20')
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.font-preview')).fontSize === '20px')
  await settle(page)
  await check()
  assert.deepEqual(errors, [])
})

test('a single device pixel still changes follow mode on a scaled display at 150% zoom', async t => {
  const f = await fixture(t, 0, '', undefined, { scale: 1.75 })
  const { page, cli, errors } = f
  await resize(f, 880, 510)
  const scale = await page.evaluate(() => devicePixelRatio)
  cli('new', '-H', 'fake', 'script:long 72')
  await page.locator('.row[data-kind=thread]').first().click()
  const view = page.locator('.transcript')
  await view.locator('[data-id="360"]').waitFor()
  for (let i = 0; i < 5; i++) await page.keyboard.press(key + '+=')
  await page.waitForFunction(scale => Math.abs(devicePixelRatio / scale - 1.5) < .01, scale)
  await settle(page)
  const latest = page.locator('.latest')
  assert.equal(await latest.count(), 0)
  await view.evaluate(el => { el.scrollTop -= 1 / devicePixelRatio })
  await latest.waitFor()
  await view.evaluate(el => { el.scrollTop = el.scrollHeight })
  await latest.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('zoom and fonts preserve the passage and highlighted code line inside one long answer', async t => {
  const f = await fixture(t)
  const { page, errors } = f
  await resize(f, 980, 640)
  await page.waitForFunction(() => innerWidth === 980)
  const n = i => String(i + 1).padStart(3, '0')
  const prose = Array.from({ length: 100 }, (_, i) =>
    '第' + n(i) + '段。这是一段固定的文字，记录最近几条对话中的要点，确保在调整窗口大小和字号时不会偏离。').join('\n\n')
  const code = Array.from({ length: 90 }, (_, i) => "const data" + n(i) + " = '" + 's'.repeat(67) + "'").join('\n')
  await page.locator('.cm-content').focus()
  // This prompt fits in 21 lines here and folds into a preview when the
  // body size grows. Both it and the always-folded prompt precede the anchor.
  await page.keyboard.insertText(Array(21).fill('上下文'.repeat(10) + '边界').join('\n'))
  await page.keyboard.press('Enter')
  await page.locator('.markdown p').first().waitFor()
  const first = page.locator('.user-message').first()
  const preview = first.getByRole('button', { name: '展开全文' })
  assert.equal(await preview.count(), 0)
  await page.locator('.cm-content').focus()
  await page.keyboard.insertText(prose + '\n\n```ts\n' + code + '\n```')
  await page.keyboard.press('Enter')
  const view = page.locator('.transcript')
  await view.locator('.shiki').waitFor()
  // Until then the transcript follows the end, also after a scripted scroll.
  await view.locator('.record[data-record=turn]').nth(1).waitFor()
  await settle(page)
  for (const [selector, index, field, size, reset] of [
    ['.markdown p', 44, '正文字号', '18', '0'], ['.shiki .line', 34, '代码字号', '16', '12.5'],
  ]) {
    const current = view.locator(selector).nth(index)
    await current.evaluate(el => el.scrollIntoView({ block: 'start' }))
    const offset = async () => {
      await settle(page)
      return current.evaluate(el => el.getBoundingClientRect().top - el.closest('.transcript').getBoundingClientRect().top)
    }
    const initial = await offset()
    const check = async () => {
      const drift = await offset() - initial
      assert.ok(Math.abs(drift) <= 2, field + ' drifted ' + drift)
    }
    // Electron may apply zoom a frame after the settings update. Exercise
    // this reflow independently of any preference notification as well.
    await resize(f, 891, 582)
    await page.waitForFunction(() => innerWidth === 891)
    await check()
    await resize(f, 980, 640)
    await page.waitForFunction(() => innerWidth === 980)
    await check()
    await page.keyboard.press(key + '+=')
    await page.waitForFunction(() => innerWidth < 900)
    await check()
    await page.keyboard.press(key + '+0')
    await page.waitForFunction(() => innerWidth === 980)
    await check()
    await open(page)
    await setting(page, field).selectOption(size)
    const rule = field === '正文字号' ? '.font-preview' : '.font-preview code'
    await page.waitForFunction(([s, px]) => getComputedStyle(document.querySelector(s)).fontSize === px + 'px', [rule, size])
    await check()
    if (field === '正文字号') assert.ok(await preview.isVisible())
    await setting(page, field).selectOption(reset)
    await page.waitForFunction(([s, px]) => getComputedStyle(document.querySelector(s)).fontSize !== px + 'px', [rule, size])
    await check()
    await page.keyboard.press('Escape')
  }
  assert.deepEqual(errors, [])
})

test('changing code size keeps the end of a nested log visible and the actions off its text', async t => {
  const { page, errors, cli, seeded } = await fixture(t, 1)
  cli('send', seeded[0].id, 'script:inspect')
  await page.locator('.row[data-kind=thread]').first().click()
  await page.locator('.tools > .tool-head').last().click()
  await page.locator('.tool').nth(1).locator('.tool-head').click()
  const output = page.locator('.tool .tool-output')
  await output.locator('.output-gap').click()
  const pre = output.locator('pre')
  await pre.evaluate(el => { el.scrollTop = el.scrollHeight })
  await settle(page)
  const before = await pre.evaluate(el => el.scrollHeight)
  await open(page)
  await setting(page, '代码字号').selectOption('18')
  await page.waitForFunction(n => document.querySelector('.tool-output pre').scrollHeight > n, before)
  await settle(page)
  assert.ok(await pre.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop <= 1))
  await page.keyboard.press('Escape')
  await output.hover()
  assert.ok(await output.evaluate(el =>
    el.querySelector('.output-controls').getBoundingClientRect().bottom <= el.querySelector('pre').getBoundingClientRect().top))
  assert.deepEqual(errors, [])
})

test('wheel zoom retains the pane under the pointer when two columns become one', async t => {
  const f = await fixture(t, 3, '', undefined, { seed: 'columns' })
  const { page, errors, seeded } = f
  await resize(f, 1020, 620)
  await page.waitForFunction(() => innerWidth === 1020)
  const row = id => page.locator('.row[data-kind=thread][data-thread="' + id + '"]').last()
  const first = page.locator('.pane[data-thread="' + seeded[0].id + '"]')
  await row(seeded[0].id).click()
  await row(seeded[1].id).click({ modifiers: [key] })
  await page.locator('.shiki').waitFor()
  assert.equal(await first.getAttribute('data-focused'), 'false')
  await first.locator('.transcript').hover()
  await page.keyboard.down(key)
  await page.mouse.wheel(0, -120)
  await page.keyboard.up(key)
  await page.waitForFunction(() => innerWidth < 950)
  await settle(page)
  assert.equal(await first.getAttribute('data-focused'), 'true')
  assert.ok(await first.evaluate(el => {
    const viewport = el.closest('.strip').getBoundingClientRect()
    const { left, right } = el.getBoundingClientRect()
    return left >= viewport.left - 1 && right <= viewport.right + 1
  }))
  assert.deepEqual(errors, [])
})
