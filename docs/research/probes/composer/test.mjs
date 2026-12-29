import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { preview } from 'vite'
import { chromium } from 'playwright'
import { benchmark } from './benchmark.mjs'

const t = text => ({ type: 'text', text })
const thread = { type: 'thread', id: 'Atlas' }
const file = { type: 'file', path: 'src/editor.ts' }
const skill = { type: 'skill', name: 'review' }
const tool = { type: 'tool', server: 'repo', name: 'search' }
const full = [t('**纯文本**\n\n🙂\uFFFC'), thread, file, t('\t'), skill, tool,
  { type: 'image', id: 'im1', name: '例.png' }, t('\n')]
const server = await preview({ preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
let browser
try {
  browser = await chromium.launch()
  console.log('Chromium', browser.version(), 'Node', process.version)
  const context = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 1280, height: 720 },
  })
  for (const id of ['pm', 'cm']) await run(context, id)
} finally {
  await browser?.close()
  await server.close()
}

async function run(context, id) {
  const page = await context.newPage()
  page.setDefaultTimeout(3500)
  const cdp = await context.newCDPSession(page)
  const errors = []
  let searches = 0, passed = 0, failed = 0
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => { if (request.url().includes('/search?')) searches++ })
  await page.goto(server.resolvedUrls.local[0] + id + '/' + id + '.html')
  await page.waitForFunction(() => window.probe)
  const press = key => page.keyboard.press(key)
  const type = value => page.keyboard.insertText(value)
  const read = () => page.evaluate(() => probe.editor.read())
  const expect = async expected => assert.deepEqual(await read(), expected)
  const select = (from, to = from) => page.evaluate(([a, b]) => probe.editor.select(a, b), [from, to])
  const caret = () => page.evaluate(() => probe.editor.range().from)
  const restore = (parts = []) => page.evaluate(parts => probe.restore(parts), parts)
  const menu = page.getByRole('listbox')
  const visible = () => menu.waitFor({ state: 'visible' })
  const sends = () => page.evaluate(() => probe.sent)
  const compose = text => cdp.send('Input.imeSetComposition', {
    text, selectionStart: text.length, selectionEnd: text.length,
  })
  async function test(name, fn) {
    try {
      await restore()
      await fn()
      assert.deepEqual(errors.splice(0), [])
      console.log(id, 'PASS', name)
      passed++
    } catch (error) {
      console.error(id, 'FAIL', name, String(error.stack).slice(0, 900), errors.splice(0))
      process.exitCode = 1
      failed++
      await page.reload()
    }
  }

  await test('parts, React badges, placeholder and draft isolation', async () => {
    assert.equal(await page.locator('#host').getAttribute('data-empty'), 'true')
    assert.equal(await page.getByRole('textbox', { name: '消息' }).count(), 1)
    await type('unrelated thread')
    await restore(full)
    await press('Control+z')
    await expect(full)
    await page.locator('.badge').nth(4).waitFor()
    assert.equal(await page.locator('[contenteditable=false] .badge[title]').count(), 5)
    assert.equal(await page.locator('#host strong').count(), 0)
    await restore(await read())
    await expect(full)
  })

  await test('arrows, atomic Backspace/Delete, undo/redo', async () => {
    const parts = [t('A'), thread, t('B')]
    await restore(parts)
    await select(1)
    await press('ArrowRight')
    assert.equal(await caret(), 2)
    await press('ArrowLeft')
    assert.equal(await caret(), 1)
    await press('Delete')
    await expect([t('AB')])
    await press('Control+z')
    await expect(parts)
    await press('Control+Shift+z')
    await expect([t('AB')])
    await press('Control+z')
    await select(2)
    await press('Backspace')
    await expect([t('AB')])
    await press('Control+z')
    await expect(parts)
  })

  await test('replace adjacent chips, undo/redo with literal U+FFFC', async () => {
    await restore([t('\uFFFC'), file, thread, t('z')])
    await select(1, 3)
    await type('猫')
    await expect([t('\uFFFC猫z')])
    await press('Control+z')
    await expect([t('\uFFFC'), file, thread, t('z')])
    await press('Control+y')
    await expect([t('\uFFFC猫z')])
  })

  for (const [lang, updates, committed] of [
    ['zh', ['n', 'ni', 'nihao'], '你好'], ['ja', ['に', 'にほん', '日本'], '日本'],
  ]) {
    for (const [where, initial, pos, result] of [
      ['plain', [], 0, [t(committed)]],
      ['before', [thread], 0, [t(committed), thread]],
      ['after', [thread], 1, [thread, t(committed)]],
      ['between', [thread, file], 1, [thread, t(committed), file]],
    ]) {
      for (const key of ['raw', 'full']) await test(['IME', lang, where, key, 'Enter + undo/redo'].join(' '), async () => {
        await restore(initial)
        await select(pos)
        await page.evaluate(() => {
          window.imeKeys = []
          document.addEventListener('keydown', e => imeKeys.push([e.key, e.isComposing, e.isTrusted]),
            { capture: true, once: true })
        })
        for (const step of updates) await compose(step)
        assert.equal(await page.evaluate(() => probe.blocked()), true)
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
        if (key === 'raw') await cdp.send('Input.dispatchKeyEvent', { ...enter, type: 'rawKeyDown' })
        else await press('Enter')
        assert.deepEqual(await page.evaluate(() => imeKeys), [['Enter', true, true]])
        await cdp.send('Input.insertText', { text: committed })
        if (key === 'raw') await cdp.send('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' })
        await page.waitForFunction(() => !probe.blocked())
        await expect(result)
        assert.deepEqual(await sends(), [])
        assert.equal(await caret(), pos + committed.length)
        await press('Control+z')
        await expect(initial)
        await press('Control+y')
        await expect(result)
        await press('Enter')
        assert.deepEqual(await sends(), [result])
      })
    }
  }

  await test('two IMEs across a chip inside existing text, with a surrogate pair', async () => {
    await restore([t('🙂开'), file, t('尾')])
    await select(3)
    await compose('かな')
    await press('Enter')
    await cdp.send('Input.insertText', { text: '仮名' })
    await page.waitForFunction(() => !probe.blocked())
    await press('ArrowRight')
    assert.equal(await caret(), 6)
    await compose('ni')
    await press('Enter')
    await cdp.send('Input.insertText', { text: '你' })
    await page.waitForFunction(() => !probe.blocked())
    await expect([t('🙂开仮名'), file, t('你尾')])
    assert.deepEqual(await sends(), [])
  })

  await test('preedit triggers never query, cancellation leaves chips intact', async () => {
    const count = searches
    await restore([file])
    await select(0)
    for (const trigger of ['@', '$', '/']) {
      await compose(trigger)
      await page.waitForTimeout(115)
      assert.equal(await menu.isVisible(), false)
      await compose('')
      await page.waitForFunction(() => !probe.blocked())
      await expect([file])
    }
    assert.equal(searches, count)
  })

  await test('IME takes over an open list, committed query refreshes', async () => {
    await type('@')
    await visible()
    await compose('a')
    assert.equal(await menu.isVisible(), false)
    await cdp.send('Input.insertText', { text: 'at' })
    await visible()
    await press('Enter')
    await expect([thread])
    assert.deepEqual(await sends(), [])
  })

  await test('async fuzzy lookup, stale response, arrows, Tab, Esc, Enter', async () => {
    await type('@')
    await type('edt')
    await visible()
    await page.waitForTimeout(100)
    assert.deepEqual(await menu.getByRole('option').allTextContents(), ['@src/editor.ts'])
    await press('Tab')
    await expect([file])
    await type(' $')
    await visible()
    await press('ArrowUp')
    await press('Enter')
    await expect([file, t(' '), tool])
    await type(' $')
    await visible()
    await press('ArrowDown')
    await press('ArrowUp')
    await press('Tab')
    await expect([file, t(' '), tool, t(' '), skill])
    await type(' @')
    await visible()
    await press('Escape')
    assert.equal(await menu.isVisible(), false)
    await restore()
    await type('/')
    await visible()
    await press('Enter')
    await expect([t('/clear ')])
    assert.deepEqual(await sends(), [])
  })

  await test('email, paths and non-initial slash do not search', async () => {
    const count = searches
    for (const value of ['a@b.co', 'C:\\src\\$foo', '/dir/@foo', 'ok /help', 'ok\n/help']) {
      await restore()
      await type(value)
    }
    await page.waitForTimeout(115)
    assert.equal(searches, count)
    assert.equal(await menu.isVisible(), false)
  })

  async function drag(pos, data) {
    const { x, y } = await page.evaluate(pos => {
      const r = probe.editor.coords(pos)
      return { x: r.left + 0.5, y: (r.top + r.bottom) / 2 }
    }, pos)
    const dispatch = type => cdp.send('Input.dispatchDragEvent', {
      type, x, y, data: { dragOperationsMask: 1, ...data },
    })
    await dispatch('dragEnter')
    await dispatch('dragOver')
    const cursor = await page.locator('#caret').boundingBox()
    await dispatch('drop')
    assert(cursor && Math.abs(cursor.x - x) < 2 && cursor.y <= y && cursor.y + cursor.height >= y)
    assert.equal(await page.locator('#caret').isVisible(), false)
  }

  await test('CDP custom MIME, drop caret at non-selection, undo/redo', async () => {
    await restore([t('Left Right')])
    await drag(5, { items: [{ mimeType: 'application/x-lumi-thread', data: JSON.stringify({ id: thread.id }) }] })
    await expect([t('Left '), thread, t('Right')])
    await press('Control+z')
    await expect([t('Left Right')])
    await press('Control+y')
    await expect([t('Left '), thread, t('Right')])
  })

  await test('CDP file + image drop into empty editor, PNG clipboard', async () => {
    await drag(0, { items: [], files: [resolve('package.json'), resolve('fixture.svg')] })
    const parts = await read()
    assert.deepEqual(parts[0], { type: 'file', path: 'package.json' })
    assert.equal(parts[1].type, 'image')
    assert.equal(parts[1].name, 'fixture.svg')
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 2
      const png = await new Promise(done => canvas.toBlob(done))
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    })
    await press('Control+v')
    const both = await read()
    assert.equal(both[2].type, 'image')
    assert.deepEqual(await page.evaluate(() => probe.editor.read().slice(1).map(p => probe.files.get(p.id).type)),
      ['image/svg+xml', 'image/png'])
    await restore(both)
    await expect(both)
  })

  await test('native copy/cut/paste, plain fallback, undo/redo', async () => {
    await restore(full)
    await press('Control+a')
    await press('Control+c')
    const plain = await page.evaluate(() => navigator.clipboard.readText())
    assert(plain.includes('@Atlas@src/editor.ts') && plain.includes('$review$repo:search'))
    await restore()
    await press('Control+v')
    await expect(full)
    await press('Control+z')
    await expect([])
    await press('Control+y')
    await expect(full)
    await press('Control+a')
    await press('Control+x')
    await expect([])
    await press('Control+v')
    await expect(full)
  })

  await test('HTML-only, HTML+plain, plain @ and literal U+FFFC', async () => {
    for (const plain of [false, true]) {
      await restore()
      await page.evaluate(async plain => {
        const html = '<b>粗体</b><br><span data-kind="thread">@Atlas</span>'
        const items = { 'text/html': new Blob([html], { type: 'text/html' }) }
        if (plain) items['text/plain'] = new Blob(['see @Atlas \uFFFC'], { type: 'text/plain' })
        await navigator.clipboard.write([new ClipboardItem(items)])
      }, plain)
      await press('Control+v')
      await expect([t(plain ? 'see @Atlas \uFFFC' : '粗体\n@Atlas')])
      assert.equal(await page.locator('#host b,#host [data-kind]').count(), 0)
    }
  })

  await test('pasted @name stays plain on Enter, no unsolicited lookup', async () => {
    const count = searches
    await page.evaluate(() => navigator.clipboard.writeText('@Atlas'))
    await press('Control+v')
    await page.waitForTimeout(115)
    assert.equal(searches, count)
    await press('Enter')
    assert.deepEqual(await sends(), [[t('@Atlas')]])
  })

  await test('Shift+Enter, send, bounded scrolling', async () => {
    await type('one')
    await press('Shift+Enter')
    await type('two')
    await expect([t('one\ntwo')])
    await press('Enter')
    assert.deepEqual(await sends(), [[t('one\ntwo')]])
    await restore([t('line\n'.repeat(80))])
    assert(await page.locator('.cm-scroller,.ProseMirror').evaluate(el =>
      el.clientHeight <= 200 && el.scrollHeight > el.clientHeight))
  })

  console.log(id, { passed, failed })
  if (!process.env.SKIP_BENCH) await benchmark(page, id)
  assert.deepEqual(errors, [])
  await page.close()
}
