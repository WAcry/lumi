const assert = require('node:assert/strict')
const { test } = require('node:test')
const { join, resolve } = require('node:path')
const { mkdirSync, readFileSync, writeFileSync, readdirSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
const { fixture, connect, snapshot, settle, holdReply, pasteImage, screenshots: capture } = require('./fixture.cjs')

async function until(fn) {
  for (let i = 0; i < 100; i++) {
    const result = await fn()
    if (result) return result
    await delay(40)
  }
  assert.fail('timed out waiting for ' + fn)
}

async function setup(t, count = 0) {
  const f = await fixture(t, count)
  const { dir, page, cli } = f
  const create = name => {
    const id = cli('new', '-H', 'fake', '-C', process.cwd(), 'echo')
    cli('rename', id, name)
    return id
  }
  const other = count ? f.seeded[2].id : create('tests')
  const id = count ? f.seeded[1].id : create('shipping-fix')
  // Open threads the way people do: from the sidebar, or with the new-thread button.
  const open = async (thread = id) => {
    await page.locator('.row[data-kind=thread][data-thread="' + thread + '"]').first().click()
    await page.locator('.pane[data-thread="' + thread + '"] .cm-content').waitFor()
  }
  const openNew = async () => {
    await page.getByRole('button', { name: '新建会话' }).click()
    await page.locator('.pane[data-new] .cm-content').waitFor()
  }
  const reload = async (thread = id) => {
    await page.reload()
    await open(thread)
  }
  const active = page.locator('.pane[data-focused=true]')
  const current = () => active.getAttribute('data-thread')
  await open()
  const box = active.locator('.cm-content')
  await box.focus()
  const press = key => page.keyboard.press(key)
  const text = text => page.keyboard.insertText(text)
  const chip = kind => page.locator('.chip[data-kind=' + kind + ']')
  const menu = page.getByRole('listbox')
  const option = kind => menu.locator('[data-kind=' + kind + ']').first()
  const field = kind => active.locator('.composer-pill[data-field=' + kind + ']')
  const inputs = async (thread = id) => (await snapshot(dir, 'thread/' + thread)).filter(e => e.kind === 'input')
  async function pick(query, kind, key = 'Enter') {
    await text(query)
    await option(kind).waitFor()
    if (key === 'click') await option(kind).click()
    else await press(key)
    await chip(kind).waitFor()
  }
  return { ...f, id, other, box, press, text, chip, menu, option, field, inputs, pick, open, openNew, reload, current }
}

async function screenshots(f, name) {
  await f.page.mouse.move(20, 80)
  await capture(f, 'composer' + name)
}

test('composer menus, chips, atomic undo, image paste, draft reload and durable parts', async t => {
  const f = await setup(t)
  const { page, box, text, menu, option, press, pick, chip, other, inputs } = f
  for (const word of ['a@b.co', 'C:\\src\\$foo', '/dir/@foo', '\n/compact']) {
    await text(word)
    assert.equal(await menu.count(), 0)
    await press('Control+a')
    await press('Backspace')
  }
  await pick('$aud', 'skill', 'Tab')
  await press('Backspace')
  assert.equal(await chip('skill').count(), 0)
  await press('Control+z')
  await chip('skill').waitFor()
  await press('Control+Home')
  await text('前缀')
  await page.getByRole('alert').waitFor()
  assert.equal(await page.getByRole('button', { name: '发送' }).isDisabled(), true)
  await press('Control+z')
  await press('Control+End')
  await text(' $')
  await option('tool').waitFor()
  assert.equal(await option('skill').count(), 0)
  await press('Escape')
  await press('Backspace')
  await text('检查 ')
  await pick('@package.json', 'file', 'click')
  await text('，用 ')
  await pick('$look', 'tool')
  await text(' 核对，再请 ')
  await pick('@tsts', 'thread')
  assert.equal(await chip('thread').innerText(), 'tests')
  await pasteImage(page)
  await text(' 通知 @')
  await option('thread').waitFor()
  await option('file').waitFor()
  await press('ArrowDown')
  await press('ArrowUp')
  assert.equal(await option('thread').getAttribute('aria-selected'), 'true')
  await screenshots(f, '')
  await press('Escape')
  await press('Backspace')
  // Wait for the last debounced save, not a race between pagehide and reload.
  await until(async () => {
    const parts = await snapshot(f.dir, null, f.id)
    return parts.at(-1)?.kind === 'image' && parts.at(-2)?.text === ' 通知 '
  })
  await f.reload()
  await chip('file').waitFor()
  await chip('image').waitFor()
  await box.focus()
  await press('Control+End')
  await text('维护者并更新 ')
  await pick('@src', 'directory', 'click')
  const chips = parent => page.locator(parent + ' .chip:not([data-kind=image])').evaluateAll(nodes =>
    nodes.map(el => [el.dataset.kind, el.innerText, el.querySelector('svg')?.outerHTML ?? el.querySelector('.dot')?.style.backgroundColor]))
  const original = await chips('.composer')
  assert.deepEqual(original.map(([kind]) => kind), ['skill', 'file', 'tool', 'thread', 'directory'])
  assert.ok(original.every(([, , icon]) => icon))
  const src = await chip('image').locator('img').getAttribute('src')
  await press('Enter')
  await page.locator('.cm-placeholder').waitFor()
  const stored = await until(async () => (await inputs()).find(e => e.parts?.length))
  const image = stored.parts.at(-1)
  assert.equal(image.kind, 'image')
  assert.match(image.id, /^blob_/)
  assert.equal(readFileSync(image.path)[0], 137)
  assert.deepEqual(stored.parts.slice(0, -1), [
    { kind: 'skill', name: 'audit', path: 'skills/audit/SKILL.md' },
    { kind: 'text', text: ' 检查 ' },
    { kind: 'file', path: resolve('package.json') },
    { kind: 'text', text: '，用 ' },
    { kind: 'tool', name: 'lookup', server: 'demo' },
    { kind: 'text', text: ' 核对，再请 ' },
    { kind: 'thread', id: other },
    { kind: 'text', text: ' 通知 维护者并更新 ' },
    { kind: 'directory', path: resolve('src') },
  ])
  const bubble = page.locator('.user-message').filter({ hasText: '维护者' })
  const preview = bubble.locator('.chip[data-kind=image]')
  await preview.locator('img').evaluate(el => el.decode())
  assert.equal(await preview.locator('img').getAttribute('src'), src)
  assert.deepEqual(await chips('.user-message'), original)
  await bubble.getByRole('button', { name: 'tests' }).click()
  const floating = page.locator('.float[data-thread="' + other + '"]')
  await floating.locator('.transcript').waitFor()
  assert.equal(await page.locator('.strip .pane').count(), 1)
  await floating.getByLabel(/^放回窗格/).click()
  await floating.waitFor({ state: 'detached' })
  await page.locator('.pane[data-thread="' + other + '"] .cm-content').waitFor()
  assert.equal(await page.locator('.pane').count(), 2)
  await f.reload()
  await preview.locator('img').waitFor()
  await page.evaluate(id => sessionStorage.removeItem(id), image.id)
  await f.reload()
  await preview.locator('svg').waitFor()
  assert.equal(await preview.innerText(), image.name)
  assert.equal(await preview.locator('img').count(), 0)
  assert.deepEqual(f.errors, [])
})

test('closing with a held draft receipt restores the newest edit and no stale version reappears after send', async t => {
  const { app, page, dir, id, text, launch, errors } = await setup(t)
  await holdReply(page, 'draft.put')
  await text('先前版本')
  await page.waitForFunction(() => typeof window.release === 'function')
  assert.deepEqual(await snapshot(dir, null, id), [{ kind: 'text', text: '先前版本' }])
  await text('和最后一次编辑')
  // The second edit has not yet reached the 500 ms debounce or the wire.
  await app.close()
  const again = await launch()
  const row = again.locator('.row[data-kind=thread][data-thread="' + id + '"]')
  await row.first().click()
  const box = again.locator('.pane[data-thread="' + id + '"] .cm-content')
  await box.waitFor()
  assert.equal(await box.innerText(), '先前版本和最后一次编辑')
  await until(async () => (await snapshot(dir, null, id))[0]?.text === '先前版本和最后一次编辑')
  await box.press('Enter')
  await until(async () => !(await snapshot(dir, null, id)).length)
  await again.reload()
  await row.first().click()
  await box.waitFor()
  await box.locator('.cm-placeholder').waitFor()
  assert.deepEqual(await snapshot(dir, null, id), [])
  assert.deepEqual(errors, [])
})

test('close waits for a finishing image upload, including an unmounted editor', async t => {
  const { app, page, dir, id, other, open, launch, errors } = await setup(t)
  await holdReply(page, 'upload')
  await pasteImage(page, false)
  await page.waitForFunction(() => typeof window.release === 'function')
  await open(other)
  await page.evaluate(() => window.addEventListener('lumi-flush', () => setTimeout(() => window.release(), 50), { once: true }))
  await app.close()
  await launch()
  const image = await until(async () => (await snapshot(dir, null, id)).find(p => p.kind === 'image'))
  assert.ok(image.id)
  assert.deepEqual(errors, [])
})

test('cancelling close after an upload timeout restores input and keeps the attachment', async t => {
  const { app, page, box, text, dir, id, errors } = await setup(t)
  await holdReply(page, 'upload')
  await pasteImage(page, false)
  await page.waitForFunction(() => !!window.release)
  const warning = await app.evaluate(({ BrowserWindow, dialog }) => new Promise(resolve => {
    const win = BrowserWindow.getAllWindows()[0]
    const show = dialog.showMessageBoxSync
    let held
    dialog.showMessageBoxSync = (_, options) => {
      dialog.showMessageBoxSync = show
      setImmediate(() => resolve({ held, enabled: win.isEnabled(), message: options.message }))
      return 0
    }
    win.close()
    held = !win.isEnabled()
  }))
  assert.ok(warning.held && warning.enabled)
  assert.match(warning.message, /图片未上传完成/)
  await page.evaluate(() => window.release())
  await box.focus()
  await text('继续编辑')
  const parts = await until(async () => {
    const parts = await snapshot(dir, null, id)
    return parts.length === 2 && parts
  })
  assert.equal(parts[0].text, '继续编辑')
  assert.equal(parts[1].kind, 'image')
  assert.deepEqual(errors, [])
})

test('Enter during an upload sends the message once the image is there, unless it changes', async t => {
  const { page, text, press, box, errors } = await setup(t)
  const sent = page.locator('.user-message')
  const paste = async message => {
    await box.focus()
    await text(message)
    await holdReply(page, 'upload')
    await pasteImage(page, false)
    await page.waitForFunction(() => window.release)
    await press('Enter')
    await page.getByText('上传完成后自动发送').waitFor()
  }
  const release = async patch => {
    await page.evaluate(patch => { window.release(patch); window.release = undefined }, patch)
    await settle(page)
  }
  await paste('看这张图')
  assert.equal(await page.getByRole('button', { name: '发送', exact: true }).isDisabled(), true)
  await release()
  await sent.filter({ hasText: '看这张图' }).locator('img').waitFor()
  await box.locator('.cm-placeholder').waitFor()

  // Without the image it is a different message.
  await paste('图没传上去')
  await release({ ok: false, error: 'disk full' })
  await page.getByRole('alert').getByText('图片上传失败').waitFor()
  assert.equal(await sent.filter({ hasText: '图没传上去' }).count(), 0)
  await press('Control+a')
  await paste('还没写完')
  await text('，再补一句')
  await page.getByText('正在上传…', { exact: true }).waitFor()
  await release()
  await page.locator('.composer .chip[data-kind=image] img').waitFor()
  assert.equal(await sent.filter({ hasText: '还没写完' }).count(), 0)
  assert.equal(await box.innerText(), '还没写完，再补一句')
  assert.deepEqual(errors, [])
})

test('a message that waits for its image keeps to the turn and the project it was meant for', async t => {
  const { page, dir, id, cli, text, press, open, openNew, inputs, errors } = await setup(t)
  const wait = async message => {
    await text(message)
    await holdReply(page, 'upload')
    await pasteImage(page, false)
    await page.waitForFunction(() => window.release)
    await press('Enter')
    await page.getByText('上传完成后自动发送').waitFor()
  }
  const release = () => page.evaluate(() => { window.release(); window.release = undefined })
  const stop = page.getByRole('button', { name: '停止' })
  cli('send', id, 'script:work')
  await stop.waitFor()
  await wait('给这一轮的补充')
  await stop.click()
  await stop.waitFor({ state: 'detached' })
  cli('send', id, 'script:work')
  await stop.waitFor()
  await release()
  await page.locator('.composer-queue').getByText('已排队').waitFor()
  await stop.click()
  const sent = await until(async () => (await inputs()).find(e => e.parts?.[0]?.text === '给这一轮的补充'))
  assert.equal(!!sent.steer, false)

  const elsewhere = resolve(dir, 'lighthouse')
  mkdirSync(elsewhere)
  cli('new', '-H', 'fake', '-C', elsewhere, 'echo')
  await openNew()
  const box = page.locator('.pane[data-new] .cm-content')
  await box.focus()
  await wait('给原项目的任务')
  await press('Control+k')
  await page.locator('.command-input input').fill('lighthouse')
  await page.locator('.command-results').getByText('在 lighthouse 新建会话').click()
  await release()
  await page.locator('.pane[data-new] .chip[data-kind=image] img').waitFor()
  await settle(page)
  assert.equal(await box.innerText(), '给原项目的任务')
  assert.deepEqual(errors, [])
})

test('an upload follows its draft across unmount, edits and a second close', async t => {
  const { page, id, other, open, text, press, dir, box, errors } = await setup(t)
  await text('original')
  await holdReply(page, 'upload')
  await pasteImage(page, false)
  await page.waitForFunction(() => !!window.release)
  await open(other)
  await open()
  await page.getByText('正在上传…', { exact: true }).waitFor()
  await box.focus()
  await press('Control+a')
  await text('最新草稿')
  await open(other)
  await page.evaluate(() => window.release())
  const draft = await until(async () => {
    const parts = await snapshot(dir, null, id)
    return parts.some(part => part.kind === 'image') && parts
  })
  assert.equal(draft[0].text, '最新草稿')
  assert.equal(draft.length, 2)
  assert.deepEqual(await snapshot(dir, null, other), [])
  await open()
  await page.locator('.composer .chip[data-kind=image] img').waitFor()
  assert.equal(await box.innerText(), '最新草稿')
  assert.deepEqual(errors, [])
})

test('a late send receipt cannot clear the remounted editor draft or its preview', async t => {
  const f = await setup(t)
  const { page, id, other, open, text, press, dir, box, errors } = f
  await text('发送前')
  await pasteImage(page)
  await holdReply(page, 'thread.send')
  await press('Enter')
  await page.waitForFunction(() => !!window.release)
  await open(other)
  await open()
  await box.focus()
  await press('Control+a')
  await text('新草稿')
  const draft = await until(async () => {
    const parts = await snapshot(dir, null, id)
    return parts[0]?.text === '新草稿' && parts
  })
  const image = draft.at(-1)
  assert.equal(image.kind, 'image')
  await page.evaluate(() => window.release())
  await settle(page)
  assert.deepEqual(await snapshot(dir, null, id), draft)
  assert.ok(await page.evaluate(key => !!sessionStorage.getItem(key), image.id))
  assert.deepEqual(errors, [])
})

test('file scans coalesce paths, complete a fast Tab and cancel on a new query or Escape', async t => {
  const { page, press, text, chip, menu, errors } = await setup(t)
  await page.evaluate(() => {
    window.scans = []
    const post = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function(message, ...args) {
      if (message?.op === 'fs.search') window.scans.push(message.args.query)
      post.call(this, message, ...args)
    }
  })
  for (const piece of ['@', 'pack', 'age-', 'lock.']) await text(piece)
  await press('Tab')
  await chip('file').getByText('package-lock.json', { exact: true }).waitFor()
  await text(' @src123')
  await press('Enter')
  await text('4')
  await press('Escape')
  await delay(200)
  assert.deepEqual(await page.evaluate(() => window.scans), ['package-lock.'])
  assert.equal(await chip('file').count(), 1)
  assert.equal(await menu.count(), 0)
  assert.deepEqual(errors, [])
})

test('late file results, debounced draft save and renamed reference', async t => {
  const { page, text, press, menu, pick, chip, cli, other, errors } = await setup(t)
  // Hold the first request at the port. Both responses come from the real daemon.
  await page.evaluate(() => {
    const post = MessagePort.prototype.postMessage
    window.saved = []
    MessagePort.prototype.postMessage = function(message, ...args) {
      if (message?.op === 'draft.put') window.saved.push(message.args.parts)
      if (message?.op === 'fs.search' && message.args.query === 'pack') {
        window.release = () => post.call(this, message)
      } else post.call(this, message, ...args)
    }
  })
  await text('@pack')
  await page.waitForFunction(() => !!window.release)
  await text('age-lock')
  await menu.getByText('package-lock.json', { exact: true }).waitFor()
  await page.evaluate(() => window.release())
  await page.waitForFunction(() => window.saved.length > 0)
  assert.deepEqual(await page.evaluate(() => window.saved), [[{ kind: 'text', text: '@package-lock' }]])
  assert.equal(await menu.getByText('package.json', { exact: true }).count(), 0)
  await press('Escape')
  await press('Control+a')
  await pick('@tests', 'thread')
  cli('rename', other, 'regression')
  await chip('thread').filter({ hasText: 'regression' }).waitFor()
  assert.deepEqual(errors, [])
})

test('360px settings prioritize the model and keep secondary controls identifiable, running and idle', async t => {
  const { page, cli, id, field, errors } = await setup(t)
  const tile = page.locator('.tile')
  await tile.evaluate(el => { el.style.maxWidth = '360px' })
  assert.equal((await tile.boundingBox()).width, 360)
  cli('send', id, 'script:stream')
  await page.locator('[data-writing=true]').waitFor()
  for (const [kind, name] of [['model', 'echo-plus'], ['effort', 'high'], ['permission', '自动接受编辑']]) {
    await field(kind).click()
    await page.locator('.settings-popup').getByRole('button', { name, exact: true }).click()
    await until(async () => (await field(kind).getAttribute('title')).includes(name))
  }
  await page.keyboard.press('Escape')
  for (const running of [true, false]) {
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      await settle(page)
      const values = await page.locator('.composer-how .composer-pill').evaluateAll(pills => pills.map(pill => {
        const text = pill.querySelector('span')
        return [text.textContent, text.clientWidth > 0, !!pill.querySelector('svg')?.clientWidth, pill.title.includes('下一回合生效')]
      }))
      assert.deepEqual(values, [['echo-plus',true,!running,running], ['high',false,true,running], ['自动接受编辑',false,true,running]])
      assert.equal(await field('permission').getAttribute('aria-description'), '权限 · 自动接受编辑' + (running ? ' · 下一回合生效' : ''))
      assert.ok(await field('host').locator('svg').isVisible())
      assert.ok(await field('cwd').locator('span').isVisible())
      assert.equal(await page.locator('.composer-pending').count(), running ? 1 : 0)
      assert.ok(await page.locator('.composer-settings').evaluate(el => {
        const root = el.closest('.composer-surface')
        const card = root.querySelector('.composer-card').getBoundingClientRect()
        const button = root.querySelector('.composer-stop, .send-group').getBoundingClientRect()
        const scroller = root.querySelector('.cm-scroller')
        return el.clientWidth === el.scrollWidth && scroller.scrollWidth === scroller.clientWidth &&
          card.top < button.top && card.bottom > button.bottom && button.left > scroller.getBoundingClientRect().right &&
          Math.abs(card.right - button.right - 8) < 1 && el.offsetHeight <= 36 && root.offsetHeight < 96
      }))
    }
    // A long model name must truncate without pushing actions out of the pane.
    assert.ok(await page.locator('.composer-settings').evaluate(el => {
      const model = el.querySelector('[data-field=model] span')
      const bdi = model.querySelector('bdi')
      const label = bdi.textContent
      bdi.textContent = label.repeat(8)
      const fits = el.scrollWidth === el.clientWidth && model.scrollWidth > model.clientWidth &&
        model.clientWidth >= 50 && el.querySelector('[data-field=permission]').getBoundingClientRect().right <= el.getBoundingClientRect().right
      bdi.textContent = label
      return fits
    }))
    if (running) {
      assert.equal(await page.locator('.send-group').count(), 0)
      await page.getByRole('button', { name: '停止', exact: true }).click()
      await page.getByRole('button', { name: '发送', exact: true }).waitFor()
    }
  }
  assert.deepEqual(errors, [])
})

test('configure, slash skills, partial tools, new thread draft and creation', async t => {
  const f = await setup(t)
  const { page, press, field, inputs, box, text, option, menu, pick, dir, id } = f
  const set = async (kind, name) => {
    await field(kind).click()
    await page.locator('.settings-popup').getByRole('button', { name, exact: true }).click()
  }
  await field('model').getByText('echo', { exact: true }).waitFor()
  await set('model', 'echo-plus')
  await set('effort', 'high')
  await set('permission', '自动接受编辑')
  const selected = { model: 'echo-plus', effort: 'high', permission: 'edits' }
  const summary = async id => (await snapshot(dir, 'index')).threads.find(t => t.id === id)
  assert.deepEqual((await summary(id)).settings, selected)
  await f.reload()
  await field('permission').getByText('自动接受编辑').waitFor()
  await box.focus()
  await text('/')
  await option('skill').waitFor()
  assert.equal(await option('command').count(), 0)
  assert.equal(await option('tool').count(), 0)
  await text('aud')
  await menu.getByText('Tab', { exact: true }).waitFor()
  await press('Tab')
  assert.equal(await f.current(), id)
  assert.equal(await box.locator('.chip[data-kind=skill]').innerText(), 'audit')
  assert.ok(!(await inputs()).some(e => e.parts?.length))
  await text(' 整理当前进度')
  await field('permission').click()
  await screenshots(f, '-permission')
  await press('Escape')
  await box.focus()
  await press('Enter')
  await page.locator('.cm-placeholder').waitFor()
  const invocation = await until(async () => (await inputs()).find(e => e.parts?.length))
  assert.deepEqual(invocation.parts[0], { kind: 'skill', name: 'audit', path: 'skills/audit/SKILL.md' })
  await page.locator('.user-message .chip[data-kind=skill] svg').waitFor()
  await field('model').click()
  assert.equal(await page.locator('.settings-popup').getByText('默认', { exact: true }).count(), 0)
  await page.locator('.settings-popup').getByRole('button', { name: 'echo', exact: true }).click()
  assert.equal((await summary(id)).settings.model, 'echo')
  await f.openNew()
  await field('instance').getByText('fake').waitFor()
  await field('model').getByText('echo', { exact: true }).waitFor()
  await screenshots(f, '-new')
  await field('cwd').click()
  const input = page.getByLabel('工作目录')
  await input.fill(dir)
  await input.press('Enter')
  await input.waitFor({ state: 'detached' })
  await box.focus()
  await text('$')
  await option('server').click()
  await page.getByText('会话加载后才能列出工具').waitFor()
  await press('Escape')
  await press('Backspace')
  await text('新任务')
  await set('effort', 'high')
  await f.open(id)
  await page.locator('.composer[data-thread="' + id + '"] .cm-placeholder').waitFor()
  await f.openNew()
  await box.getByText('新任务').waitFor()
  await page.locator('.pane[data-new]').getByRole('button', { name: '发送' }).click()
  const created = await until(async () => {
    const key = await f.current()
    return key !== id && key
  })
  const next = await summary(created)
  assert.equal(next.cwd, dir)
  assert.equal(next.settings.effort, 'high')
  assert.equal(next.instance, 'fake')
  assert.deepEqual((await until(async () => (await inputs(created))[0])).parts, [{ kind: 'text', text: '新任务' }])
  assert.deepEqual(f.errors, [])
})

test('IME never sends or completes a chip until commit, Shift+Enter inserts one newline', async t => {
  const { page, menu, press, text, box, inputs, errors } = await setup(t)
  const cdp = await page.context().newCDPSession(page)
  const compose = text => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  await page.evaluate(() => {
    window.keys = []
    document.addEventListener('keydown', e => {
      if (e.key === 'Enter') window.keys.push([e.isTrusted, e.isComposing])
    }, true)
  })
  for (const [steps, result] of [[['@', '@ni', '@nihao'], '你好'], [['$', '$に', '$にほん'], '日本']]) {
    for (const step of steps) {
      await compose(step)
      assert.equal(await menu.count(), 0)
    }
    await press('Enter')
    assert.equal(await menu.count(), 0)
    await cdp.send('Input.insertText', { text: result })
    await box.getByText(result).first().waitFor()
    await text(' ')
  }
  assert.deepEqual(await page.evaluate(() => window.keys), [[true, true], [true, true]])
  assert.equal(await box.locator('.cm-line').count(), 1)
  assert.equal((await inputs()).length, 1)
  await text('@')
  await menu.waitFor()
  await compose('に')
  assert.equal(await menu.count(), 0)
  await cdp.send('Input.insertText', { text: '日' })
  await press('Escape')
  await press('Shift+Enter')
  await text('完成')
  await press('Enter')
  const stored = await until(async () => (await inputs()).find(e => e.parts?.length))
  assert.equal(stored.parts[0].text, '你好 日本 @日\n完成')
  assert.deepEqual(errors, [])
})

test('image uploads explain format mismatches and preserve other errors', async t => {
  const { page, errors } = await setup(t)
  const picker = page.locator('.pane[data-focused=true] .composer input[type=file]')
  await picker.setInputFiles({ name: 'invalid.png', mimeType: 'image/png', buffer: Buffer.from('invalid') })
  await page.getByText('图片上传失败：仅支持 PNG、JPEG、GIF 和 WebP，且扩展名要与实际格式一致', { exact: true }).waitFor()
  await picker.setInputFiles({ name: 'empty.png', mimeType: 'image/png', buffer: Buffer.alloc(0) })
  await page.getByText('图片上传失败：图片大小应在 1 字节到 20 MiB 之间', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
})

test('thread and disk file drops use actual coordinates and absolute paths', async t => {
  const { page, box, press, text, other, chip, inputs, errors, dir } = await setup(t)
  const cdp = await page.context().newCDPSession(page)
  const drop = async (data, x, y) => {
    const dispatch = type => cdp.send('Input.dispatchDragEvent', { type, x, y, data: { dragOperationsMask: 1, ...data } })
    await dispatch('dragEnter')
    await dispatch('dragOver')
    const caret = await page.locator('.composer-caret').boundingBox()
    assert(caret && Math.abs(caret.x - x) < 2)
    await dispatch('drop')
    assert.equal(await page.locator('.composer-caret').count(), 0)
  }
  await text('Left Right')
  const { x, y } = await box.locator('.cm-line').evaluate(line => {
    const range = document.createRange()
    range.setStart(line.firstChild, 5)
    range.collapse(true)
    const rect = range.getBoundingClientRect()
    return { x: rect.x + 0.5, y: rect.y + rect.height / 2 }
  })
  await drop({ items: [{ mimeType: 'application/x-lumi-thread', data: other }] }, x, y)
  await chip('thread').waitFor()
  assert.equal(await box.textContent(), 'Left testsRight')
  await press('Control+z')
  assert.equal(await box.textContent(), 'Left Right')
  await press('Control+y')
  await chip('thread').waitFor()
  await drop({ items: [], files: [resolve('package.json'), resolve('src')] }, x, y)
  await chip('file').waitFor()
  await chip('directory').waitFor()
  // A real disk image crossing two frame boundaries. Check both removal and bytes.
  const large = Buffer.alloc(2 ** 21 + 15)
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64').copy(large)
  const path = join(dir, 'large.png')
  writeFileSync(path, large)
  await drop({ items: [], files: [path] }, x, y)
  await chip('image').waitFor()
  const blobs = join(dir, 'blobs')
  const [name] = readdirSync(blobs)
  assert(readFileSync(join(blobs, name)).equals(large))
  await page.getByRole('button', { name: '移除图片' }).click()
  await box.focus()
  await press('Enter')
  const stored = await until(async () => (await inputs()).find(e => e.parts?.length))
  assert.deepEqual(stored.parts, [
    { kind: 'text', text: 'Left ' }, { kind: 'file', path: resolve('package.json') },
    { kind: 'text', text: ' ' }, { kind: 'directory', path: resolve('src') },
    { kind: 'thread', id: other }, { kind: 'text', text: 'Right' },
  ])
  assert.deepEqual(errors, [])
})

test('a new conversation shows the sent text and image before the client starts its turn', async t => {
  const f = await setup(t, 30)
  const { page, dir, press, text, box, open, inputs, errors } = f
  await f.openNew()
  await box.focus()
  await text('hold-receipt 请看这个图')
  await pasteImage(page)
  await box.focus()
  await press('Enter')
  const sent = page.locator('.pane[data-focused=true] .user-record').filter({ hasText: '请看这个图' })
  const pending = sent.locator('.user-actions[data-pending]')
  await pending.waitFor()
  const id = await f.current()
  assert.ok(id && id !== f.id)
  await sent.locator('.chip[data-kind=image] img').waitFor()
  await page.locator('.pane[data-thread="' + id + '"] .cm-placeholder').waitFor()
  assert.equal(await sent.getByRole('button', { name: '重新编辑' }).count(), 0)
  assert.equal(await page.locator('.composer-queue').count(), 0)
  assert.equal((await inputs(id)).length, 0)
  const sentAt = await sent.locator('time').getAttribute('datetime')
  await open(f.other)
  await open(id)
  await pending.waitFor()
  await sent.locator('.chip[data-kind=image] img').waitFor()
  await sent.evaluate(node => { window.pendingBubble = node })
  writeFileSync(join(dir, 'release-input'), '')
  await sent.getByRole('button', { name: '重新编辑' }).waitFor()
  assert.equal(await pending.count(), 0)
  assert.equal(await sent.count(), 1)
  assert.ok(await sent.evaluate(node => window.pendingBubble === node))
  assert.equal(await sent.locator('time').getAttribute('datetime'), sentAt)
  assert.equal((await inputs(id)).length, 1)
  assert.deepEqual(errors, [])
})

test('a failed delivery can be retried from the saved bubble without retyping', async t => {
  const { page, dir, press, text, box, openNew, current, inputs, errors } = await setup(t, 30)
  await openNew()
  await box.focus()
  await text('fail-before-receipt')
  await press('Enter')
  const sent = page.locator('.pane[data-focused=true] .user-record').filter({ hasText: 'fail-before-receipt' })
  const retry = sent.getByRole('button', { name: '重试投递' })
  await retry.waitFor()
  const id = await current()
  const sentAt = await sent.locator('time').getAttribute('datetime')
  assert.equal((await inputs(id)).length, 0)
  writeFileSync(join(dir, 'release-input'), '')
  await retry.click()
  await sent.getByRole('button', { name: '重新编辑' }).waitFor()
  assert.equal(await sent.count(), 1)
  assert.equal(await sent.locator('time').getAttribute('datetime'), sentAt)
  assert.equal((await inputs(id)).length, 1)
  assert.deepEqual(errors, [])
})

test('the mouse can queue, advance a queued message or steer without moving the stop control', async t => {
  const { page, box, inputs, errors } = await setup(t, 30)
  const composer = page.locator('.pane[data-focused=true] .composer')
  const button = name => composer.getByRole('button', { name, exact: true })
  const queue = composer.locator('.composer-queue')
  const mode = async name => {
    await button('发送方式').click()
    await composer.getByRole('menuitemradio', { name }).click()
  }
  const input = async value => { await box.focus(); await page.keyboard.insertText(value) }
  const initial = await button('停止').boundingBox()
  assert.equal(await button('立即插话').count(), 0)
  await input('run')
  await mode(/排队/)
  await button('加入队列').click()
  await queue.getByText('run').waitFor()
  await input('请检查未完成的测试')
  await button('加入队列').click()
  await queue.getByText('已排队 · 2').waitFor()
  assert.equal((await inputs()).filter(e => e.parts).length, 0)
  await button('改为插话').click()
  await queue.getByText('请检查未完成的测试').waitFor()
  await input('再检查一遍')
  await mode(/插话/)
  assert.deepEqual(await button('停止').boundingBox(), initial)
  await button('立即插话').click()
  await until(async () => (await inputs()).find(e => e.parts?.[0]?.text === '请检查未完成的测试'))
  const sent = (await inputs()).filter(e => e.parts).map(e => [e.parts[0].text, !!e.steer])
  assert.deepEqual(sent, [['run', true], ['再检查一遍', true], ['请检查未完成的测试', false]])
  const message = text => page.locator('.user-record').filter({ has: page.getByText(text, { exact: true }) })
  await message('请检查未完成的测试').getByRole('button', { name: '重新编辑' }).waitFor()
  assert.equal(await message('请检查未完成的测试').locator('.steer-label').count(), 0)
  const guided = message('再检查一遍')
  await guided.getByText('引导', { exact: true }).waitFor()
  assert.equal(await guided.getByRole('button', { name: '重新编辑' }).count(), 0)
  assert.equal(await guided.getByRole('button', { name: '复制消息' }).count(), 1)
  const time = async text => Date.parse(await message(text).locator('time').getAttribute('datetime'))
  assert.ok(await time('请检查未完成的测试') <= await time('再检查一遍'))
  await queue.waitFor({ state: 'detached' })
  await button('发送').waitFor()
  assert.deepEqual(errors, [])
})

test('steer and interrupt address the observed running turn', async t => {
  const f = await setup(t, 30)
  const { page, text, press, box, inputs, cli, id, errors } = f
  const toggle = page.getByRole('button', { name: '发送方式' })
  await box.focus()
  await text('更新计划')
  assert.equal(await toggle.getAttribute('title'), '发送方式 · 插话')
  await page.getByRole('button', { name: '模型' }).click()
  await page.getByRole('button', { name: 'echo-plus' }).click()
  await page.getByLabel('下一回合生效').waitFor()
  await toggle.click()
  await page.getByRole('menuitemradio', { name: /排队/ }).click()
  await delay(570)
  await f.reload()
  await page.getByTitle('发送方式 · 排队').waitFor()
  await toggle.click()
  await page.getByRole('menuitemradio', { name: /排队/, checked: true }).waitFor()
  await press('ArrowUp')
  await press('Enter')
  await page.getByTitle('发送方式 · 插话').waitFor()
  await box.focus()
  await press('Enter')
  const inserted = await until(async () => (await inputs()).find(e => e.parts?.[0]?.text === '更新计划'))
  assert.equal(inserted.steer, true)
  await page.getByRole('button', { name: '发送' }).waitFor()
  cli('send', id, 'run')
  await page.getByRole('button', { name: '停止' }).click()
  await page.getByRole('button', { name: '发送' }).waitFor()
  assert.match(cli('log', id), /interrupted/)
  assert.deepEqual(errors, [])
})

test('trusted 1 MiB log paste stays editable and intact', async t => {
  const { page, box, press, errors } = await setup(t)
  const samples = []
  for (let i = 0; i < 6; i++) {
    await press('Control+a')
    await page.evaluate(async () => {
      window.payload = ('0123456789abcdef'.repeat(8).slice(1) + '\n').repeat(8192)
      await navigator.clipboard.writeText(window.payload)
      window.measurement = new Promise(done => {
        const long = []
        const observer = new PerformanceObserver(list => long.push(...list.getEntries()))
        observer.observe({ type: 'longtask' })
        let start, sync
        document.addEventListener('paste', e => {
          start = performance.now()
          const trusted = e.isTrusted
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const end = performance.now()
            setTimeout(() => {
              long.push(...observer.takeRecords())
              observer.disconnect()
              const tasks = long.filter(e => e.startTime < end && e.startTime + e.duration > start)
              done({ trusted, sync, frame: end - start, longest: Math.max(0, ...tasks.map(e => e.duration)) })
            }, 60)
          }))
        }, { capture: true, once: true })
        document.querySelector('.composer-editor').addEventListener('paste', () => {
          sync = performance.now() - start
        }, { capture: true, once: true })
      })
    })
    await press('Control+v')
    const result = await page.evaluate(() => window.measurement)
    assert(result.trusted && Number.isFinite(result.sync))
    if (i) samples.push(result)
    assert(await box.evaluate(node => node.clientHeight > 1000))
    assert(await page.locator('.composer-card').evaluate(card =>
      Math.abs(card.getBoundingClientRect().height - card.closest('.pane').clientHeight * .4) < 1))
    await press('Control+a')
    await press('Control+c')
    assert(await page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll('\r\n', '\n') === window.payload))
  }
  await press('Backspace')
  const median = key => samples.map(row => row[key]).sort((a, b) => a - b)[2].toFixed(1)
  t.diagnostic('1 MiB paste, 5 runs (ms): median sync ' + median('sync') + ', median two rAF ' + median('frame') +
    ', max two rAF ' + Math.max(...samples.map(s => s.frame)).toFixed(1) + ', longest task ' + Math.max(...samples.map(s => s.longest)))
  assert.deepEqual(errors, [])
})

test('a late close acknowledgement cannot settle a later attempt after cancellation', async t => {
  const { app, page, errors } = await setup(t)
  await page.evaluate(() => {
    const post = MessagePort.prototype.postMessage
    let first
    MessagePort.prototype.postMessage = function(m, ...args) {
      if (m?.t === 'prepared') {
        if (!first) { first = m; return }
        MessagePort.prototype.postMessage = post
        post.call(this, { ...first, reason: '上一次' })
        m = { ...m, reason: '这一次' }
      }
      return post.call(this, m, ...args)
    }
  })
  const warnings = await app.evaluate(({ BrowserWindow, dialog }) => new Promise(resolve => {
    const win = BrowserWindow.getAllWindows()[0]
    const show = dialog.showMessageBoxSync, timer = global.setTimeout
    const messages = []
    dialog.showMessageBoxSync = (_, options) => {
      messages.push(options.message)
      if (messages.length === 1) setImmediate(() => win.close())
      else {
        dialog.showMessageBoxSync = show
        setImmediate(() => resolve(messages))
      }
      return 0
    }
    // Trigger the real main-process timeout without a ten-second delay.
    global.setTimeout = (fn, delay, ...args) => timer(fn, delay === 10000 ? 100 : delay, ...args)
    win.close()
    global.setTimeout = timer
  }))
  assert.match(warnings[0], /暂时无法确认/)
  assert.equal(warnings[1], '这一次')
  assert.deepEqual(errors, [])
})

test('directory suggestions debounce typing, wait for IME commit and honor an immediate Enter', async t => {
  const { page, home, errors } = await fixture(t)
  const folder = join(home, '项目开发')
  require('node:fs').mkdirSync(folder)
  const pill = page.locator('button[data-field=cwd]')
  await pill.click()
  await page.getByRole('option', { name: '项目开发' }).waitFor()
  const cdp = await page.context().newCDPSession(page)
  await page.evaluate(() => {
    window.lookups = []
    const post = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function(message, ...args) {
      if (message?.op === 'fs.directories') window.lookups.push(message.args.cwd)
      post.call(this, message, ...args)
    }
  })
  const input = page.getByLabel('工作目录')
  await input.fill('~')
  await input.fill('~/')
  await cdp.send('Input.imeSetComposition', { text: 'xiangmu', selectionStart: 7, selectionEnd: 7 })
  await delay(220)
  assert.deepEqual(await page.evaluate(() => window.lookups), [])
  await cdp.send('Input.insertText', { text: '项目' })
  await input.press('Enter')
  await input.waitFor({ state: 'detached' })
  assert.equal(await pill.getAttribute('title'), '选择工作目录 · ' + folder)
  assert.deepEqual(await page.evaluate(() => window.lookups), ['~/项目'])
  assert.deepEqual(errors, [])
})

test('the first project can be picked from home with the mouse, Tab and Enter', async t => {
  const { mkdirSync, writeFileSync } = require('node:fs')
  const { page, home, errors } = await fixture(t)
  const folder = join(home, '项目 2026')
  const nested = join(folder, '测试')
  mkdirSync(nested, { recursive: true })
  mkdirSync(join(home, '.hidden'))
  mkdirSync(join(home, 'Suite'))
  writeFileSync(join(home, 'omit.txt'), 'file')
  const pill = page.locator('button[data-field=cwd]')
  const input = page.getByLabel('工作目录')
  const option = name => page.getByRole('option', { name, exact: true })
  const choose = page.getByRole('button', { name: '选择此目录' })
  const picked = async expected => {
    await input.waitFor({ state: 'detached' })
    assert.equal(await pill.getAttribute('title'), '选择工作目录 · ' + expected)
  }
  await pill.getByText(/home/).waitFor()
  await pill.click()
  await option('项目 2026').waitFor()
  assert.equal(await option('.hidden').count(), 0)
  assert.equal(await option('omit.txt').count(), 0)
  await page.getByLabel('显示隐藏目录').click()
  await option('.hidden').waitFor()
  await option('项目 2026').click()
  await option('测试').click()
  await page.getByText('没有子目录').waitFor()
  await input.press('Tab')
  assert.ok(await page.getByLabel('显示隐藏目录').evaluate(el => el.matches(':focus-visible')))
  await page.getByLabel('上一级').click()
  await option('测试').waitFor()
  const beforeHover = await choose.evaluate(el => getComputedStyle(el).backgroundColor)
  await choose.hover()
  assert.equal(await choose.evaluate(el => getComputedStyle(el).backgroundColor), beforeHover)
  await choose.click()
  await picked(folder)

  await pill.click()
  await input.fill('~/项')
  await input.press('Tab')
  await option('测试').waitFor()
  await input.fill(join(folder, '测'))
  await option('测试').waitFor()
  await input.press('Alt+ArrowUp')
  await page.waitForFunction(folder => document.querySelector('.directory-bar input').value.slice(0, -1) === folder, folder)
  await option('测试').waitFor()
  assert.ok(await input.evaluate(el => el.matches(':focus')))
  await input.press('ArrowDown')
  await input.press('Enter')
  await picked(nested)
  await pill.click()
  await input.fill('~/missing/not-found/')
  await input.press('Enter')
  await page.getByText('找不到这个目录').waitFor()
  assert.ok(await choose.isDisabled())
  await input.fill('~/Su')
  await input.press('Enter')
  await picked(join(home, 'Suite'))
  await pill.click()
  await page.getByLabel('主目录', { exact: true }).click()
  await option('项目 2026').waitFor()
  await choose.click()
  await picked(home)
  assert.deepEqual(errors, [])
})

test('open panes retain native tools, restore after close and reconnect without a turn', async t => {
  const { page, dir, cli, errors, stop, start } = await fixture(t, 0, '', undefined, { idleUnloadSeconds: 1 })
  const id = cli('new', '-H', 'fake', '-C', process.cwd(), 'echo')
  const index = async () => (await snapshot(dir, 'index')).threads.find(u => u.id === id)
  const open = async () => {
    await page.locator(`.row[data-kind=thread][data-thread="${id}"]`).first().click()
    await page.locator('.pane[data-focused=true] .cm-content').focus()
  }
  const tools = async () => {
    await page.keyboard.insertText('$look')
    await page.getByRole('listbox').locator('[data-kind=tool]').first().waitFor()
    await page.keyboard.press('Escape')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
  }
  await until(async () => {
    const thread = await index()
    return thread?.state === 'idle' && !thread.loaded
  })
  await open()
  await tools()
  await delay(1300)
  assert.ok((await index()).loaded)
  await page.locator('.pane[data-focused=true] [aria-label="关闭窗格"]').click()
  await until(async () => !(await index()).loaded)
  await open()
  await tools()
  await stop()
  await start()
  await page.locator('.dot[data-state=online]').waitFor()
  await until(async () => (await index()).loaded)
  await delay(1300)
  assert.ok((await index()).loaded)
  assert.equal((await snapshot(dir, 'thread/' + id)).filter(e => e.kind === 'input').length, 1)
  assert.deepEqual(errors, [])
})

test('reading an archived transcript stays cold until a picker or the session is opened', async t => {
  const { page, dir, cli, errors } = await fixture(t, 0, '', undefined, { idleUnloadSeconds: 1 })
  const id = cli('new', '-H', 'fake', '-C', process.cwd(), '找回旧记录')
  const thread = async () => (await snapshot(dir, 'index')).threads.find(u => u.id === id)
  await until(async () => {
    const current = await thread()
    return current?.state === 'idle' && !current.loaded
  })
  const client = await connect(t, dir)
  await client.command('thread.archive', { thread: id, archived: true })
  await page.evaluate(id => {
    const post = MessagePort.prototype.postMessage
    window.capCalls = 0
    MessagePort.prototype.postMessage = function(m, ...args) {
      if (m?.op === 'caps.list' && m.args?.thread === id) window.capCalls++
      return post.call(this, m, ...args)
    }
  }, id)
  await page.locator('.archive-link').click()
  await page.locator('.archive-entry').click()
  const pane = page.locator('.pane[data-focused=true]')
  await pane.locator('.markdown').getByText('找回旧记录').waitFor()
  await pane.locator('.cm-content').waitFor()
  await settle(page)
  assert.equal(await page.evaluate(() => capCalls), 0)
  assert.ok(!(await thread()).loaded)
  await pane.locator('button[data-field=model]').click()
  await pane.locator('.settings-popup').getByText('echo-plus').waitFor()
  assert.equal(await page.evaluate(() => capCalls), 1)
  assert.ok(!(await thread()).loaded)
  await page.keyboard.press('Escape')
  await pane.locator('.pane-restore').click()
  await until(async () => (await thread()).loaded)
  const restored = await thread()
  assert.equal(restored.turn, 1)
  assert.ok(!restored.archived)
  assert.deepEqual(errors, [])
})

test('starting a new task makes the directory visible and offers one-click recent locations', async t => {
  const { page, cli, home, errors } = await fixture(t)
  const { mkdirSync } = require('node:fs')
  const project = join(home, 'recent-project')
  mkdirSync(project)
  cli('new', '-H', 'fake', '-C', project, 'echo')
  const pane = page.locator('.pane[data-new]')
  const cwd = pane.locator('button[data-field=cwd]')
  await cwd.getByText(home, { exact: true }).waitFor()
  const field = pane.locator('.cm-content')
  await field.fill('继续我的项目')
  await pane.locator('.launch-recent').getByRole('button', { name: 'recent-project' }).click()
  assert.equal(await cwd.getAttribute('title'), '选择工作目录 · ' + project)
  assert.equal(await field.innerText(), '继续我的项目')
  assert.ok(await field.evaluate(el => el.matches(':focus')))
  await cwd.click()
  await pane.getByText('没有子目录').waitFor()
  const [button, dialog] = await Promise.all([cwd.boundingBox(), pane.locator('.settings-popup').boundingBox()])
  assert.ok(dialog.y >= button.y + button.height || dialog.y + dialog.height <= button.y)
  assert.ok(dialog.y >= 0 && dialog.y + dialog.height <= await page.evaluate(() => innerHeight))
  assert.deepEqual(errors, [])
})

test('skill and MCP descriptions stay available on selected, restored and sent chips', async t => {
  const { page, pick, text, press, chip, box, reload, errors, inputs } = await setup(t)
  await page.evaluate(() => {
    const send = MessagePort.prototype.postMessage
    window.lookups = 0
    MessagePort.prototype.postMessage = function (msg, ...rest) {
      if (msg?.op === 'caps.list' && msg.args.kinds.includes('skill')) window.lookups++
      return send.call(this, msg, ...rest)
    }
  })
  await box.pressSequentially('/aud', { delay: 45 })
  const option = page.locator('.choices [data-kind=skill]')
  await option.getByText(/回归和测试遗漏/).waitFor()
  assert.equal(await page.evaluate(() => window.lookups), 1)
  await press('Tab')
  const panel = name => page.getByRole('dialog', { name })
  await chip('skill').hover()
  await panel('技能说明').getByText(/回归和测试遗漏/).waitFor()
  assert.match(await panel('技能说明').innerText(), /skills\/audit\/SKILL.md/)
  await press('Escape')
  await panel('技能说明').waitFor({ state: 'detached' })
  await box.focus()
  await press('End')
  await text(' 查询 ')
  await pick('$look', 'tool')
  await chip('tool').click()
  await panel('MCP 工具说明').getByText(/发货明细/).waitFor()
  await press('Escape')
  await delay(620)
  await reload()
  await chip('skill').click()
  await panel('技能说明').getByText(/回归和测试遗漏/).waitFor()
  await press('Escape')
  await box.focus()
  await press('Enter')
  await page.locator('.user-message .chip[data-kind=tool]').click()
  await panel('MCP 工具说明').getByText(/发货明细/).waitFor()
  assert.doesNotMatch(JSON.stringify((await inputs()).at(-1)), /回归和测试遗漏|发货明细/)
  assert.deepEqual(errors, [])
})

test('partial slash matches require Tab or navigation and never replace a plain line on Enter', async t => {
  const { page, box, text, option, press, inputs, menu, pick, errors } = await setup(t)
  await text('/aud')
  await option('skill').waitFor()
  await press('Enter')
  const plain = await until(async () => (await inputs()).find(e => e.parts?.[0].text === '/aud'))
  assert.deepEqual(plain.parts, [{ kind: 'text', text: '/aud' }])
  await box.focus()
  await text('/udit')
  await settle(page)
  assert.equal(await menu.count(), 0)
  await press('Control+a')
  await press('Backspace')
  await text('/a')
  await option('skill').waitFor()
  await press('ArrowDown')
  await press('Enter')
  await box.locator('.chip[data-kind=skill]').waitFor()
  await press('Control+a')
  await press('Backspace')
  await pick('/audit', 'skill')
  assert.equal(await box.locator('.chip[data-kind=skill]').innerText(), 'audit')
  assert.deepEqual(errors, [])
})

test('unmatched slash lines go straight through as plain text even during skill discovery', async t => {
  const { page, box, text, menu, press, inputs, errors } = await setup(t)
  await holdReply(page, 'caps.list')
  for (const line of ['/compact', '/btw', '/config', '/side', '/review', '/unknown-command']) {
    await box.focus()
    await text(line)
    if (line === '/compact') await page.waitForFunction(() => !!window.release)
    await settle(page)
    assert.equal(await menu.count(), 0)
    await press('Enter')
    await page.locator('.cm-placeholder').waitFor()
    if (line === '/compact') await page.evaluate(() => window.release())
    const message = await until(async () => (await inputs()).find(e => e.parts?.[0].text === line))
    assert.deepEqual(message.parts, [{ kind: 'text', text: line }])
  }
  assert.deepEqual(errors, [])
})

test('a keyboard picker owns Enter during loading and returns focus to the correct composer', async t => {
  const { page, dir, errors } = await fixture(t, 0, '', undefined, {
    instances: [{ id: 'another', name: '第二个实例', harness: 'fake' }],
  })
  const pane = page.locator('.pane[data-focused=true]')
  const box = pane.locator('.cm-content')
  const popup = pane.locator('.settings-popup')
  const press = key => page.keyboard.press('ControlOrMeta+' + key)
  await pane.locator('[data-field=model]').getByText('echo').waitFor()
  await box.focus()
  await page.keyboard.insertText('还没写完')
  await holdReply(page, 'caps.list')
  await pane.locator('[data-field=instance]').click()
  await popup.getByText('第二个实例').click()
  await page.waitForFunction(() => !!window.release)
  await press('Shift+m')
  await popup.getByText('正在读取…').waitFor()
  await page.keyboard.press('Enter')
  assert.ok(await popup.evaluate(el => el === document.activeElement))
  await page.evaluate(() => window.release())
  await popup.locator('button:focus').waitFor()
  await press('Shift+p')
  await press('l')
  await popup.waitFor({ state: 'detached' })
  await press('Shift+p')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await pane.locator('.cm-content:focus').waitFor()
  assert.match(await box.innerText(), /还没写完/)
  assert.equal((await snapshot(dir, 'index')).threads?.length || 0, 0)
  await page.keyboard.press('Enter')
  await page.locator('.pane[data-thread] .cm-content:focus').waitFor()
  await page.keyboard.type('Next input')
  assert.match(await box.innerText(), /Next input/)
  assert.deepEqual(errors, [])
})
