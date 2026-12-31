const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync } = require('node:child_process')
const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { fixture, screenshots, settle, daemon, holdReply } = require('./fixture.cjs')
const { commandKeys, commandKey, actionKey, shortcuts, formatKey } = require('../dist/shared/shortcuts')

const mac = process.platform === 'darwin'
const mod = mac ? 'Meta+' : 'Control+'
const dialog = page => page.locator('.settings[open]')
const button = (el, name) => el.getByRole('button', { name, exact: true })
const section = (page, label) => button(dialog(page).locator('nav'), label).click()
const open = async page => {
  await page.keyboard.press(mod + ',')
  await dialog(page).waitFor()
}
const close = async page => {
  await page.keyboard.press('Escape')
  await dialog(page).waitFor({ state: 'detached' })
}
const prefs = dir => JSON.parse(readFileSync(join(dir, 'profile', 'settings.json')))
const config = dir => JSON.parse(readFileSync(join(dir, 'config.json')))
const read = file => readFileSync('src/renderer/' + file, 'utf8')

test('every listed binding has a command or a matching contextual key handler', () => {
  const bar = read('commands/CommandBar.tsx')
  const tree = read('ThreadTree.tsx')
  const zoom = read('Zoom.tsx')
  const editor = read('composer/editor.ts') + read('composer/suggest.tsx')
  const pane = read('pane/Pane.tsx')
  const names = { '↑': 'ArrowUp', '↓': 'ArrowDown', '←': 'ArrowLeft', '→': 'ArrowRight', Esc: 'Escape' }
  for (const mac of [true, false]) {
    assert.ok(editor.includes('...historyKeymap, ...standardKeymap'))
    for (const [group, rows] of Object.entries(shortcuts)) for (const [name, ...keys] of rows) {
      if (!keys.length) {
        const key = commandKeys[name]
        assert.ok(key && bar.includes("'" + name + "'") && actionKey(name, mac), name)
        const k = key.split('+').at(-1)
        assert.equal(commandKey({ key: names[k] ?? k.toLowerCase(), ctrlKey: !mac,
          metaKey: mac, altKey: key.includes('Alt+'), shiftKey: key.includes('Shift+') }, mac), key, name)
      }
      for (const key of keys) {
        if (group === '缩放') {
          assert.ok(zoom.includes(key === 'Mod+滚轮' ? "'wheel'" : "'" + key.at(-1) + "'"), key)
          continue
        }
        const k = key.split('+').at(-1)
        const source = group === '输入框' ? editor : group === '对话' ? pane + bar : bar + tree
        if (/^[CXV]$/.test(k)) assert.ok(source.includes("'" + ({ C: 'copy', X: 'cut', V: 'paste' })[k] + "'"))
        else if (k === '1–8' || k === '9') assert.ok(bar.includes('[1-9]') && bar.includes("k === '9'"))
        else assert.ok(source.includes("'" + (names[k] ?? k) + "'"), name + ' ' + key)
        if (key.includes('Shift+')) assert.ok(source.includes('.shiftKey'))
      }
    }
  }
})

test('settings gear, keyboard, theme, native overlay, persistence, command and about', async t => {
  const f = await fixture(t, 5)
  const { page, app, dir, errors } = f
  await page.emulateMedia({ colorScheme: null })
  await app.evaluate(({ BrowserWindow, shell }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const update = w.setTitleBarOverlay.bind(w)
    w.setTitleBarOverlay = options => { global.symbol = options.symbolColor; return update(options) }
    shell.openPath = async path => { global.opened = path; return '' }
    shell.openExternal = async url => { global.link = url }
  })
  await button(page.locator('aside'), '设置').click()
  const d = dialog(page)
  await d.waitFor()
  assert.deepEqual(await d.evaluate(el => [el.offsetWidth, el.offsetHeight, el.querySelector('nav').offsetWidth]), [880, 620, 184])
  await page.keyboard.press('Tab')
  await page.keyboard.press('ArrowRight')
  await d.locator('[aria-pressed=true]').filter({ hasText: '浅色' }).waitFor()
  for (const [label, dark] of [['深色', true], ['浅色', false]]) {
    await button(d, label).click()
    await settle(page)
    await page.waitForFunction(dark => matchMedia('(prefers-color-scheme: dark)').matches === dark, dark)
    assert.equal(await d.evaluate(el => getComputedStyle(el).backgroundColor), dark ? 'rgb(31, 29, 33)' : 'rgb(255, 255, 255)')
    const [symbol, bg] = await app.evaluate(({ BrowserWindow }) => [global.symbol, BrowserWindow.getAllWindows()[0].getBackgroundColor()])
    if (!mac) assert.equal(symbol, dark ? '#f3edef' : '#1f1d22')
    assert.equal(bg.toLowerCase(), dark ? '#332d39' : '#f3e7f1')
  }
  await close(page)
  await open(page)
  await page.keyboard.press('ArrowDown')
  await d.getByPlaceholder(/SSH 主机/).waitFor()
  await close(page)
  await page.keyboard.press(mod + 'k')
  await page.getByRole('combobox').fill('设置')
  await page.locator('.command-bar [role=option]').filter({ hasText: /^设置/ }).click()
  await d.getByPlaceholder(/SSH 主机/).waitFor()
  await section(page, '快捷键')
  await d.getByText(mac ? '⌘F' : 'Ctrl+F').waitFor()
  await section(page, '关于')
  await button(d, '打开').click()
  await button(d, 'github.com/WAcry/lumi').click()
  await settle(page)
  assert.deepEqual(await app.evaluate(() => [global.opened, global.link]), [dir, 'https://github.com/WAcry/lumi'])
  await section(page, '外观')
  await button(d, '宽松').click()
  await page.locator('html[data-density=comfortable]').waitFor()
  assert.deepEqual(prefs(dir), {
    theme: 'light', density: 'comfortable', zoom: 100, frame: 'rose',
    typography: require('../dist/shared/appearance').defaultType, machines: [],
  })
  const again = await f.launch()
  await again.locator('html[data-density=comfortable]').waitFor()
  await again.emulateMedia({ colorScheme: null })
  assert.equal(await again.evaluate(() => matchMedia('(prefers-color-scheme: light)').matches), true)
  assert.deepEqual(errors, [])
})

test('built-in names in the composer and the new thread command', async t => {
  const { page, errors, home } = await fixture(t)
  const pill = page.locator('.composer-pill[data-field=instance]')
  await pill.getByText('fake').waitFor()
  for (const name of ['Claude Code', 'Codex']) {
    await pill.click()
    await button(page.locator('.settings-popup'), name).click()
    assert.equal(await pill.innerText(), name)
    await page.keyboard.press(mod + 'k')
    await page.getByRole('combobox').fill('检查')
    await page.getByText('本机 · ' + name + ' · ' + home).waitFor()
    await page.keyboard.press('Escape')
  }
  assert.deepEqual(errors, [])
})

test('live instance editor, thread options, failed change rollback and screenshots', async t => {
  const f = await fixture(t, 5)
  const { page, dir, errors, cli } = f
  const row = page.locator('.row.thread').first()
  await row.click()
  await page.locator('.transcript').waitFor()
  await open(page)
  const d = dialog(page)
  await page.mouse.move(5, 5)
  await screenshots(f, 'settings-appearance')
  await section(page, '机器')
  await screenshots(f, 'settings-machines')
  const line = d.locator('.machine-line')
  assert.ok(await line.evaluate(el => el.lastElementChild.matches('svg') &&
    el.lastElementChild.getBoundingClientRect().left > el.querySelector('small:not(.local-host)').getBoundingClientRect().right))
  await line.click({ position: { x: (await line.boundingBox()).width - 5, y: 14 } })
  const instances = d.locator('.instance-summary')
  await instances.filter({ hasText: 'Claude Code' }).click()
  assert.equal(await d.locator('h2').innerText(), '本机')
  assert.match(await d.locator('.machine-details').innerText(), /^在线 · lumid [\d.]+ · 数据目录 /)
  assert.deepEqual(await instances.locator('.instance-label').allTextContents(), ['Claude Code', 'Codex', 'fake默认'])
  await instances.filter({ hasText: 'fake' }).click()
  const name = d.getByRole('textbox', { name: '名称' })
  const hand = config(dir)
  hand.instances.push({ id: 'busy', harness: 'fake', name: '测试账号' })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(hand))
  await name.fill('助理')
  await name.press('Enter')
  await instances.filter({ hasText: '助理' }).waitFor()
  await d.getByRole('radio', { name: '青', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.frame').style.getPropertyValue('--accent') === '#2fa39a')
  assert.equal(await row.locator('.dot').first().getAttribute('title'), '助理')
  assert.equal(await row.locator('.dot').first().evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(47, 163, 154)')
  assert.equal(await button(d, '删除实例').count(), 0)
  const defaults = d.getByLabel('新线程默认使用')
  await defaults.selectOption('busy')
  await instances.filter({ hasText: '测试账号' }).filter({ hasText: '默认' }).waitFor()
  cli('new', '-H', 'busy', 'test')
  await instances.filter({ hasText: '测试账号' }).filter({ hasText: '1 个线程' }).click()
  const blocked = button(d, '删除实例')
  assert.ok(await blocked.isDisabled())
  assert.equal(await blocked.getAttribute('title'), '还有 1 个线程在用这个实例，不能删除')
  await button(d, '添加实例').click()
  await button(d.locator('.segments'), 'Codex').click()
  await name.fill('工作')
  await d.getByLabel('配置目录').fill('/work')
  await button(d, '添加').click()
  await instances.filter({ hasText: '工作' }).click()
  await button(d, '删除实例').click()
  await instances.filter({ hasText: '工作' }).waitFor({ state: 'detached' })
  await d.getByLabel('自动归档').selectOption('3')
  await d.getByLabel('释放空闲会话').selectOption('600')
  const budget = d.getByLabel('自动唤醒上限')
  await budget.fill('71')
  await budget.press('Enter')
  await close(page)
  await open(page)
  await instances.first().waitFor()
  assert.equal(await d.getByLabel('自动归档').inputValue(), '3')
  assert.equal(await d.getByLabel('释放空闲会话').inputValue(), '600')
  assert.equal(await budget.inputValue(), '71')
  const saved = config(dir)
  assert.equal(saved.instances.find(i => i.id === 'fake').name, '助理')
  assert.equal(saved.wakeBudget, 71)
  assert.equal(saved.default, 'busy')
  assert.equal(await defaults.inputValue(), 'busy')
  await budget.fill('1001')
  await budget.press('Enter')
  await d.getByRole('alert').filter({ hasText: '1–1000' }).waitFor()
  assert.equal(await budget.inputValue(), '71')
  writeFileSync(join(dir, 'config.json'), '{')
  await d.getByLabel('自动归档').selectOption('1')
  await d.getByRole('alert').filter({ hasText: 'config.json' }).waitFor()
  assert.equal(await d.getByLabel('自动归档').inputValue(), '3')
  writeFileSync(join(dir, 'config.json'), JSON.stringify(saved))
  await close(page)
  await page.keyboard.press(mod + 'k')
  await page.getByRole('combobox').fill('test')
  await page.locator('.command-messages small').filter({ hasText: ' · 测试账号 · ' }).first().waitFor()
  assert.deepEqual(errors, [])
})

test('add and remove SSH hosts, offline controls, install, upgrade and reconnect', async t => {
  let remote
  const { page, dir, errors } = await fixture(t, 0, '', async (_, env) => {
    const exe = process.platform === 'win32' ? '.exe' : ''
    const home = join(env.LUMI_HOME, 'remote')
    mkdirSync(home)
    writeFileSync(join(home, 'config.json'), JSON.stringify({ default: 'fake', archiveAfterDays: 5, idleUnloadSeconds: 45 }))
    remote = daemon({ ...env, LUMI_HOME: home })
    await remote.start()
    env.LUMI_SSH = join(env.LUMI_HOME, 'ssh' + exe)
    execFileSync('go', ['build', '-o', env.LUMI_SSH, './tests/ssh'])
    const local = join(env.LUMI_HOME, 'lumid' + exe)
    copyFileSync(env.LUMI_BIN, local)
    env.LUMI_BIN = local
    writeFileSync(join(env.LUMI_HOME, 'lumid-linux-amd64'), 'test release')
  })
  try {
    await open(page)
    const d = dialog(page)
    await section(page, '机器')
    const add = async host => {
      await d.getByPlaceholder(/SSH 主机/).fill(host)
      await button(d, '添加').click()
    }
    for (const host of ['', '-bad']) {
      await add(host)
      await d.getByRole('alert').waitFor()
    }
    await add('newbox')
    await button(d, '安装 Lumi').click()
    await button(d, '正在安装…').waitFor()
    const machine = host => d.locator('.setting-row').filter({ has: page.locator('.machine-name').filter({ hasText: host }) })
    await machine('newbox').getByText('在线').waitFor()
    await add('newbox')
    await d.getByRole('alert').waitFor()
    assert.deepEqual(prefs(dir).machines, ['newbox'])
    await machine('newbox').locator('.machine-name').click()
    await d.locator('.instance').first().waitFor()
    assert.match(await d.locator('.machine-details').innerText(), /^newbox · 在线 · lumid /)
    assert.equal(await d.getByLabel('自动归档').inputValue(), '5')
    assert.equal(await d.getByLabel('释放空闲会话').inputValue(), '45')
    await remote.stop()
    await d.getByText(/离线，连上后才能修改/).waitFor()
    assert.equal(await d.locator('fieldset :enabled').count(), 0)
    await remote.start()
    await section(page, '机器')
    await add('oldbox')
    await button(d, '更新 Lumi').click()
    await machine('oldbox').getByText('在线').waitFor()
    await add('offline')
    await d.getByText('无法连接：ssh: connection refused').waitFor()
    await add('failed')
    await button(d, '安装 Lumi').click()
    await d.getByText(/安装失败：.*install denied/).waitFor()
    const remove = button(machine('oldbox'), '移除')
    await remove.click()
    await button(machine('oldbox'), '取消').click()
    await remove.click()
    await d.getByText('移除后不再连接这台机器，远程机器上的线程和数据不受影响。').waitFor()
    await remove.click()
    await machine('oldbox').waitFor({ state: 'detached' })
    assert.deepEqual(prefs(dir).machines, ['newbox', 'offline', 'failed'])
    assert.deepEqual(errors, [])
  } finally { await remote.stop() }
})

test('model choices retain alias and version, and effort belongs to the chosen model', () => {
  const { modelDisabled, toggleModel, selection, changeModel, modelLabel, threadModelLabel } = require('../src/renderer/models.ts')
  const opus = { kind: 'model', name: 'opus', resolved: 'claude-opus-5-5', default: true, efforts: ['high', 'medium'], defaultEffort: 'medium' }
  const sonnet = { kind: 'model', name: 'sonnet', resolved: 'claude-sonnet-5-5', efforts: ['low', 'medium'], defaultEffort: 'low' }
  const caps = [opus, sonnet]
  const disabled = toggleModel(opus, ['unrelated'])
  assert.deepEqual(disabled, ['unrelated', 'claude-opus-5-5', 'opus'])
  assert.ok(modelDisabled(opus, disabled))
  assert.ok(!modelDisabled(sonnet, disabled))
  assert.deepEqual(toggleModel(opus, disabled), ['unrelated'])
  assert.equal(modelLabel('opus', { ...opus, displayName: 'opus' }), 'Opus 5.5')
  assert.equal(modelLabel('opus', { ...opus, resolved: 'claude-opus-5-6' }), 'Opus 5.6')
  assert.equal(modelLabel('us.anthropic.claude-opus-5-6-v1:0'), 'Opus 5.6')
  assert.equal(modelLabel('claude-sonnet-5-5@20261001[1m]'), 'Sonnet 5.5 · 1M')
  assert.equal(modelLabel('opus', { ...opus, resolved: 'partner.special-3', displayName: 'Acme Large' }), 'Acme Large')
  assert.equal(modelLabel('opus', { name: 'opus', displayName: 'Opus' }), 'Opus')
  assert.equal(threadModelLabel({ settings: { model: 'opus', effort: 'low' },
    effective: { model: 'claude-opus-5-5', effort: 'high' } }), 'Opus 5.5 · high')
  assert.equal(selection(caps, {}, { effort: 'high' }).effort, 'high')
  assert.equal(selection(caps, { model: 'sonnet' }, { effort: 'medium' }).effort, 'low')
  assert.equal(selection(caps, { model: sonnet.resolved }, { model: 'sonnet', effort: 'high' }).effort, 'low')
  assert.equal(selection(caps, { model: 'opus' }, { model: opus.resolved, effort: 'high' }).effort, 'high')
  assert.deepEqual(changeModel(sonnet, 'high'), { model: sonnet.resolved, effort: 'low' })
})

test('instance choices reach the composer and new sessions, the model checklist filters the picker', async t => {
  const f = await fixture(t)
  const { page, dir, errors } = f
  const d = dialog(page)
  await open(page)
  await section(page, '机器')
  const line = d.locator('.machine-line')
  await line.click({ position: { x: (await line.boundingBox()).width - 5, y: 14 } })
  await d.locator('.instance-summary').filter({ hasText: 'fake' }).click()
  const field = name => d.getByLabel(name, { exact: true })
  const saved = () => config(dir).instances.find(i => i.id === 'fake')
  const select = async (name, value) => {
    await field(name).selectOption(value)
    await page.waitForFunction(([name, value]) => {
      const node = [...document.querySelectorAll('.instance-edit select')].find(el => el.ariaLabel === name)
      return node && !node.matches(':disabled') && !node.closest('[aria-busy=true]') && node.value === value
    }, [name, value])
  }
  await select('新线程推理强度', 'high')
  assert.deepEqual(saved().defaults, { model: 'echo', effort: 'high' })
  await select('新线程模型', 'echo-plus')
  await select('新线程推理强度', 'high')
  await select('新线程权限', 'edits')
  await select('会话标题', 'first')
  await d.locator('.model-catalog summary').click()
  const list = d.getByRole('group', { name: '可用模型' })
  const echo = list.getByRole('checkbox', { name: 'echo', exact: true })
  const primary = list.getByRole('checkbox', { name: 'echo-plus', exact: true })
  assert.ok(await primary.isChecked() && await primary.isDisabled())
  assert.ok(await echo.isChecked() && await echo.isEnabled())
  await list.getByText('echo', { exact: true }).click()
  await list.locator('input:not(:checked):enabled').waitFor()
  await d.locator('.instance[aria-busy=false] .model-list').waitFor()
  assert.ok(!await echo.isChecked())
  assert.deepEqual(saved().disabledModels, ['echo'])
  assert.deepEqual(saved().defaults, { model: 'echo-plus', effort: 'high', permission: 'edits' })
  assert.equal(saved().firstLineTitle, true)
  await page.mouse.move(5, 5)
  await d.locator('.instance-summary').first().evaluate(el => el.scrollIntoView({ block: 'start' }))
  await d.locator('.settings-content').evaluate(el => el.scrollTop -= 8)
  const rows = await list.locator('label').evaluateAll(rows => rows.map(row => ({
    fill: getComputedStyle(row).backgroundColor, height: row.getBoundingClientRect().height
  })))
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => row.fill === 'rgba(0, 0, 0, 0)' && row.height >= 32))
  await screenshots(f, 'settings-machine')
  await d.getByRole('radio', { name: '天蓝' }).click()
  await d.getByRole('radio', { name: '天蓝', checked: true }).waitFor()
  assert.equal(saved().defaults.model, 'echo-plus')
  await close(page)
  const visible = key => page.locator('.pane[data-focused=true] .composer-pill[data-field=' + key + ']')
  for (const [key, value] of [['model', 'echo-plus'], ['effort', 'high'], ['permission', '自动接受编辑']]) {
    await visible(key).getByText(value, { exact: true }).waitFor()
  }
  await visible('model').click()
  assert.deepEqual(await page.locator('.settings-popup button').allTextContents(), ['echo-plus'])
  await page.keyboard.press('Escape')
  await page.locator('.cm-content').fill('settings test')
  await page.keyboard.press('Enter')
  await page.locator('.user-message').getByText('settings test').waitFor()
  await visible('model').getByText('echo-plus').waitFor()
  await visible('effort').getByText('high').waitFor()
  await visible('permission').getByText('自动接受编辑').waitFor()
  assert.deepEqual(errors, [])
})

test('model checklist keeps focus and combines quick edits across slow saves', async t => {
  const { app, page, dir, errors } = await fixture(t)
  const d = dialog(page)
  await open(page)
  await section(page, '本机')
  // Expand only the capability response. All writes go to the fake instance
  // in the isolated daemon and must be reflected on disk.
  await page.evaluate(() => {
    const post = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function(msg, ...args) {
      if (msg?.op === 'caps.list' && msg.args.instance === 'fake') {
        MessagePort.prototype.postMessage = post
        const original = this.onmessage
        this.onmessage = event => {
          const r = event.data
          if (r.t === 'res' && r.id === msg.id) {
            this.onmessage = original
            for (let i = 0; i < 15; i++) r.result.items.push({ kind: 'model', name: 'studio-' + i })
            r.result.items.push({ kind: 'model', name: 'opus', resolved: 'claude-opus-5-5' })
          }
          return original.call(this, event)
        }
      }
      post.call(this, msg, ...args)
    }
  })
  const row = d.locator('.instance').filter({ hasText: 'fake' })
  await row.click({ position: { x: 10, y: 3 } })
  await row.locator('.model-catalog summary').click()
  const filter = row.getByRole('searchbox')
  await filter.fill('CLAUDE-OPUS')
  const boxes = row.getByRole('checkbox')
  assert.equal(await boxes.count(), 1)
  assert.equal(await boxes.first().getAttribute('aria-label'), 'Opus 5.5')
  await filter.fill('no_result')
  await row.getByText('没有匹配的模型').waitFor()
  await filter.press('Escape')
  assert.equal(await filter.inputValue(), '')
  assert.equal(await boxes.count(), 18)
  assert.ok(await row.locator('.model-list').evaluate(el => el.clientHeight < el.scrollHeight))
  await filter.fill('studio')
  await filter.press('Tab')
  const focus = () => page.evaluate(() => document.activeElement?.ariaLabel)
  assert.equal(await focus(), 'studio-0')
  await holdReply(page, 'config.set')
  await page.keyboard.press('Space')
  await page.waitForFunction(() => !!window.release)
  assert.equal(await focus(), 'studio-0')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Space')
  assert.equal(await focus(), 'studio-1')
  await row.and(d.locator('[aria-busy=false]')).waitFor()
  await page.evaluate(() => window.release())
  await settle(page)
  assert.deepEqual(await boxes.evaluateAll(elements => elements.filter(el => !el.checked).map(el => el.ariaLabel)), ['studio-0', 'studio-1'])
  assert.deepEqual(config(dir).instances.find(i => i.id === 'fake').disabledModels, ['studio-0', 'studio-1'])
  await row.locator('summary').click()
  const name = row.getByLabel('名称')
  await name.focus()
  await page.keyboard.press('Tab')
  assert.equal(await focus(), '橙')
  await page.keyboard.press('ArrowRight')
  assert.equal(await focus(), '珊瑚')
  await page.keyboard.press('Tab')
  assert.equal(await focus(), '新线程模型')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(640, 500))
  const colors = row.getByRole('radio')
  await page.waitForFunction(() => document.querySelector('.palette').offsetHeight > 40)
  assert.equal(await colors.evaluateAll(els => els.filter(el => el.offsetTop === els[0].offsetTop).length), 6)
  await colors.nth(1).press('ArrowDown')
  assert.equal(await focus(), '青')
  await row.and(d.locator('[aria-busy=false]')).waitFor()
  assert.equal(config(dir).instances.find(i => i.id === 'fake').color, '#2fa39a')
  const permission = row.getByLabel('新线程权限')
  if (process.platform === 'win32') {
    await permission.press('End')
    await page.keyboard.press('Escape')
    assert.equal(await permission.inputValue(), 'ask')
    assert.ok(await d.isVisible())
  }
  assert.deepEqual(errors, [])
})
