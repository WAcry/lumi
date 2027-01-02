const { test } = require('node:test')
const assert = require('node:assert/strict')
const { connect, fixture, screenshots, settle } = require('./fixture.cjs')

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const row = (page, id) => page.locator('.row[data-kind=thread][data-thread="' + id + '"]').last()
const column = (page, i) => page.locator('.tile').nth(i)
const tab = (page, id) => page.locator('.tab[data-thread="' + id + '"]')
const bars = page => page.locator('.tile').evaluateAll(tiles => tiles.map(tile => {
  const shown = tile.querySelector('.pane').dataset.thread
  return [...tile.querySelectorAll('.tab')].map(el => {
    if ((el.ariaSelected === 'true') !== (el.dataset.thread === shown)) throw new Error('the tab in view is another one')
    return el.dataset.thread ?? null
  }).concat('>', shown ?? null)
}))
async function prefer(page, label) {
  await page.keyboard.press(mod + '+,')
  await page.getByRole('button', { name: label, exact: true }).click()
  await page.keyboard.press('Escape')
}
async function drag(page, from, to, x) {
  const a = await from.boundingBox()
  await page.mouse.move(a.x + 24, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(a.x + 36, a.y + a.height / 2, { steps: 3 })
  const b = await to.boundingBox()
  const at = [b.x + b.width * x, b.y + b.height / 2]
  await page.mouse.move(at[0], at[1] - 2, { steps: 8 })
  await page.mouse.move(...at, { steps: 2 })
}
const size = async ({ app, page }, width, height) => {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height])
  await page.waitForFunction(width => innerWidth === width, width)
  await settle(page)
}

test('whoever prefers tabs keeps every conversation they open, with its draft and place, across a restart', async t => {
  const f = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const { page, seeded, errors } = f
  const [a, b, c, d] = seeded.map(s => s.id)
  await row(page, a).click()
  await row(page, b).click()
  assert.equal(await page.locator('.tab-bar').count(), 0, 'without the setting one takes the place of the other')
  assert.deepEqual(await bars(page), [['>', b]])

  await prefer(page, '新标签页')
  await tab(page, b).waitFor()
  await row(page, a).click()
  // Its box is there as soon as the draft has been read.
  await page.locator('.pane[data-thread="' + a + '"] .cm-content:focus').waitFor()
  await page.keyboard.type('写给第一个的')
  await row(page, c).click()
  assert.deepEqual(await bars(page), [[b, a, c, '>', c]])
  // Nothing is opened twice, and the list marks the one in view.
  await row(page, a).click()
  assert.deepEqual(await bars(page), [[b, a, c, '>', a]])
  assert.equal(await row(page, a).getAttribute('data-current'), 'true')
  await page.locator('.pane .cm-content:focus').getByText('写给第一个的').waitFor()
  await row(page, d).click({ modifiers: [mod] })
  assert.deepEqual(await bars(page), [[b, a, c, '>', a], [d, '>', d]])
  await settle(page)
  await screenshots(f, 'tabs')

  await tab(page, b).click()
  await page.keyboard.press(mod + '+PageDown')
  await page.keyboard.press(mod + '+PageDown')
  assert.deepEqual(await bars(page), [[b, a, c, '>', c], [d, '>', d]])
  await page.keyboard.press(mod + '+PageDown')
  assert.deepEqual(await bars(page), [[b, a, c, '>', b], [d, '>', d]])
  // A blank one comes next to it. Its draft waits there like the others.
  await page.keyboard.press(mod + '+t')
  await page.locator('.pane[data-new] .cm-content:focus').waitFor()
  await page.keyboard.type('还没想好')
  assert.deepEqual(await bars(page), [[b, null, a, c, '>', null], [d, '>', d]])
  await page.evaluate(() => window.dispatchEvent(new Event('lumi-flush')))
  await settle(page)
  await page.reload()
  await tab(page, a).waitFor()
  assert.deepEqual(await bars(page), [[b, null, a, c, '>', null], [d, '>', d]])
  await page.locator('.pane[data-new] .cm-content').getByText('还没想好').waitFor()

  await tab(page, a).click()
  await page.locator('.pane .cm-content').getByText('写给第一个的').waitFor()
  await page.keyboard.press(mod + '+w')
  assert.deepEqual(await bars(page), [[b, null, c, '>', null], [d, '>', d]])
  await tab(page, b).click({ button: 'middle' })
  await tab(page, c).hover()
  await tab(page, c).getByLabel(/^关闭标签页/).click()
  assert.deepEqual(await bars(page), [[null, '>', null], [d, '>', d]])
  assert.deepEqual(errors, [])
})

test('a started message keeps its tab when a conversation is opened, an empty one makes way', async t => {
  const { page, seeded, errors } = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const [a, b, c] = seeded.map(s => s.id)
  await prefer(page, '新标签页')
  await row(page, a).click()
  await page.keyboard.press(mod + '+t')
  await page.locator('.pane[data-new] .cm-content:focus').waitFor()
  await row(page, b).click()
  await tab(page, b).waitFor()
  assert.deepEqual(await bars(page), [[a, b, '>', b]])
  // Closing the blank one goes back to where it was opened.
  await tab(page, a).click()
  await page.keyboard.press(mod + '+t')
  await page.locator('.pane[data-new] .cm-content:focus').waitFor()
  await page.keyboard.press(mod + '+w')
  await page.locator('.pane[data-new]').waitFor({ state: 'detached' })
  assert.deepEqual(await bars(page), [[a, b, '>', a]])
  await tab(page, b).click()
  await page.keyboard.press(mod + '+t')
  await page.locator('.pane[data-new] .cm-content:focus').waitFor()
  await page.keyboard.type('问到一半')
  await row(page, c).click()
  await tab(page, c).waitFor()
  assert.deepEqual(await bars(page), [[a, b, null, c, '>', c]])
  await page.keyboard.press(mod + '+PageUp')
  await page.locator('.pane[data-new] .cm-content').getByText('问到一半').waitFor()
  assert.deepEqual(errors, [])
})

test('tabs move between columns by dragging, and a title bar takes in what is dropped on it', async t => {
  const f = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const { page, seeded, errors } = f
  const [a, b, c, d] = seeded.map(s => s.id)
  await size(f, 1280, 760)
  await row(page, a).click()
  await row(page, b).click({ modifiers: [mod] })
  // From the list onto the title of a column without any tabs so far.
  await drag(page, row(page, c), column(page, 0).locator('.pane-header'), .1)
  await page.locator('.tile[data-drop=tab]').getByText('加为标签页').waitFor()
  await page.mouse.up()
  await tab(page, c).waitFor()
  assert.deepEqual(await bars(page), [[a, c, '>', c], ['>', b]])
  // Onto a place among the tabs.
  await drag(page, row(page, d), tab(page, a), .2)
  await page.locator('.tab[data-drop=before][data-thread="' + a + '"]').waitFor()
  await page.mouse.up()
  await tab(page, d).waitFor()
  assert.deepEqual(await bars(page), [[d, a, c, '>', d], ['>', b]])
  await drag(page, tab(page, d), tab(page, c), .9)
  await page.locator('.tab[data-drop=after]').waitFor()
  await page.mouse.up()
  await settle(page)
  assert.deepEqual(await bars(page), [[a, c, d, '>', d], ['>', b]])
  // Out to the side it gets a column of its own, also next to its old one.
  await drag(page, tab(page, a), column(page, 1).locator('.transcript'), .9)
  await page.locator('.tile[data-drop=after]').waitFor()
  await page.mouse.up()
  await settle(page)
  assert.deepEqual(await bars(page), [[c, d, '>', d], ['>', b], ['>', a]])
  await page.keyboard.press(mod + '+1')
  await page.waitForFunction(() => document.querySelector('.strip').scrollLeft < 1)
  await settle(page)
  await drag(page, tab(page, d), column(page, 0).locator('.transcript'), .1)
  await page.locator('.tile[data-drop=before]').waitFor()
  await page.mouse.up()
  await settle(page)
  assert.deepEqual(await bars(page), [['>', d], ['>', c], ['>', b], ['>', a]])
  assert.equal(await page.locator('.tab-bar').count(), 0, 'a single title needs no tabs')
  assert.deepEqual(errors, [])
})

test('a tab becomes a window and goes back among its tabs, and the others can be closed at once', async t => {
  const { page, seeded, dir, cli, errors } = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const [a, b, c, d] = seeded.map(s => s.id)
  await row(page, a).click()
  for (const id of [b, c]) {
    await row(page, id).click({ button: 'right' })
    await page.getByRole('button', { name: '在新标签页打开' }).click()
    await tab(page, id).waitFor()
  }
  assert.deepEqual(await bars(page), [[a, b, c, '>', c]])
  await page.locator('.pane-lift').click()
  const window = page.locator('.float[data-thread="' + c + '"]')
  await window.waitFor()
  assert.deepEqual(await bars(page), [[a, b, '>', b]])
  await window.getByLabel(/^放回窗格/).click()
  await tab(page, c).waitFor()
  assert.deepEqual(await bars(page), [[a, b, c, '>', c]])

  // Tabs in the background say what happened, and reading clears it.
  cli('send', a, '新的结果')
  const dot = tab(page, a).locator('.status-icon[data-icon=unread]')
  await dot.waitFor()
  await tab(page, a).click()
  await dot.waitFor({ state: 'detached' })
  await row(page, a).locator('.mark[data-icon=""]').waitFor({ state: 'attached' })
  await tab(page, c).click()
  assert.equal(await dot.count(), 0)
  cli('send', a, 'script:approve')
  await tab(page, a).locator('.status-icon[data-icon=attention]').waitFor()

  await tab(page, b).click({ button: 'right' })
  await page.getByRole('button', { name: '关闭其他标签页' }).click()
  await settle(page)
  assert.deepEqual(await bars(page), [['>', b]])
  const client = await connect(t, dir)
  await page.evaluate(() => window.dispatchEvent(new Event('lumi-flush')))
  await settle(page)
  const saved = await client.command('prefs.get', { key: 'layout' })
  assert.deepEqual(saved.panes.map(p => [p.thread, p.before, p.after]), [[b, undefined, undefined]])
  void d
  assert.deepEqual(errors, [])
})

test('tabs stay clear of the window buttons, the hidden sidebar and the pane counter, and never hang over a neighbour', async t => {
  const f = await fixture(t, 8, '', undefined, { seed: 'columns' })
  const { page, seeded, errors } = f
  const ids = seeded.map(s => s.id)
  await size(f, 1100, 700)
  await prefer(page, '新标签页')
  await row(page, ids[0]).click()
  for (const id of ids.slice(1, 4)) await row(page, id).click({ modifiers: [mod] })
  for (const id of ids.slice(4, 8)) await row(page, id).click()
  await page.keyboard.press(mod + '+b')
  await settle(page)
  for (const i of [3, 0, 1, 2]) {
    await page.keyboard.press(mod + '+' + (i + 1))
    await page.waitForTimeout(350)
    const bad = await page.evaluate(() => {
      const free = navigator.windowControlsOverlay?.getTitlebarAreaRect?.()
      const taken = [...document.querySelectorAll('.strip-nav > button, .reveal')].map(el => el.getBoundingClientRect())
      return [...document.querySelectorAll('.tab, .tab-add')].flatMap(el => {
        const r = el.getBoundingClientRect(), bar = el.closest('.tab-bar').getBoundingClientRect(), tabs = el.closest('.tabs')?.getBoundingClientRect() ?? bar
        const left = Math.max(r.left, bar.left, tabs.left, 0), right = Math.min(r.right, bar.right, tabs.right, innerWidth)
        if (right - left < 1) return []
        const hit = taken.some(t => t.left < right - .5 && t.right > left + .5) || free?.width && right > free.right + 1
        const at = document.elementFromPoint((left + right) / 2, r.top + r.height / 2)
        return hit || !el.contains(at) ? [el.textContent + ' ' + Math.round(left) + '–' + Math.round(right)] : []
      })
    })
    assert.deepEqual(bad, [], 'in column ' + (i + 1))
  }
  await page.getByRole('button', { name: /^展开侧边栏/ }).click()
  await page.locator('aside:not([inert])').waitFor()
  // With less room the one in view stays in sight.
  await page.keyboard.press(mod + '+4')
  await column(page, 3).locator('.tabs').evaluate(el => { el.style.width = '100px' })
  await settle(page)
  const clear = await column(page, 3).locator('.tabs').evaluate(el => {
    const box = el.getBoundingClientRect(), tab = el.querySelector('[aria-selected=true]').getBoundingClientRect()
    return [el.scrollLeft > 0, tab.left >= box.left - .5 && tab.right <= box.right + .5]
  })
  assert.deepEqual(clear, [true, true])
  assert.deepEqual(errors, [])
})
