// Explicit opt-in only. Sends a single billed foreground turn to Codex,
// with a scripted fork and a disposable workspace. No paid title requests.
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { fixture, snapshot, screenshotStyle } = require('./fixture.cjs')

test('Astra reads a fork and edits the test file in the desktop client',
  { timeout: 140000, skip: process.env.LUMI_ASTRA_TRIAL !== '1' }, async t => {
    const model = 'gpt-6.3-astra'
    const trial = {
      id: 'trial', harness: 'codex', firstLineTitle: true,
      configDir: process.env.CODEX_HOME || join(homedir(), '.codex'),
      defaults: { model, effort: 'low', permission: 'edits' },
      args: ['features.hooks=false', 'features.plugins=false', 'features.apps=false',
        'features.multi_agent=false', 'features.multi_agent_v2=false', 'web_search="disabled"'],
    }
    const { page, cli, dir, home, errors } = await fixture(t, 0, '', undefined, { instances: [trial] })
    const history = id => snapshot(dir, 'thread/' + id)
    const completed = async (id, ms) => {
      const until = Date.now() + ms
      while (Date.now() < until) {
        const events = await history(id)
        const completion = events.find(e => e.kind === 'turn.completed')
        if (completion) {
          assert.equal(completion.outcome, 'done', completion.error)
          return events
        }
        const problem = (await snapshot(dir, 'index')).threads.find(u => u.id === id)?.problem
        assert.ok(!problem, problem)
        await delay(300)
      }
      assert.fail('No completed turn within the test budget')
    }
    const source = cli('new', '-H', 'fake', '-C', home, '发货地点代号 ZINC-48，普通配送。')
    await completed(source, 5000)
    const branch = cli('fork', source)
    cli('send', branch, '沿用之前的地点，配送改为 Express。文件格式为代号、空格、配送方式。')
    await completed(branch, 5000)
    cli('send', source, '原计划改到 VIOLET-32。')
    const path = join(home, 'report.txt')
    writeFileSync(path, 'draft\n')
    const task = '请用 Lumi 的 thread_read 查看分支 ' + branch +
      '，结合分叉前后的要求，用 apply_patch 把当前目录 report.txt 的 draft 一行改成最终发货标签。' +
      '只用一次命令读回验证。只操作这个文件，不联网、不委派。最后用两句话给出结果和你使用 thread_read 的实际感受。'
    const id = cli('new', '-H', trial.id, '-C', home, '-m', model, '-e', 'low', task)
    await page.locator('.row[data-thread="' + id + '"]').first().click()
    const pane = page.locator('.pane[data-thread="' + id + '"]')
    const events = await completed(id, 105000)
    await pane.locator('.turn').last().waitFor()
    const calls = events.filter(e => e.kind === 'tool.completed').map(e => e.tool)
    const summaries = events.filter(e => e.kind === 'reasoning' && e.text?.trim())
    const final = events.find(e => e.kind === 'turn.completed')
    t.diagnostic(JSON.stringify({
      tools: calls.map(c => ({ name: c.name, status: c.status, files: c.changes?.map(f => [f.kind, f.added, f.removed]) })),
      summaries: summaries.length, answer: final.text, usage: events.findLast(e => e.usage?.last)?.usage?.last,
    }))
    for (const selector of ['.tools > button', '.diff > button']) {
      const closed = pane.locator(selector + '[aria-expanded=false]')
      for (let i = await closed.count(); i > 0; i--) await closed.first().click()
    }
    if (process.env.LUMI_TRIAL_SCREENSHOT) {
      await page.screenshot({ path: process.env.LUMI_TRIAL_SCREENSHOT, style: screenshotStyle })
    }
    assert.equal(readFileSync(path, 'utf8').trim(), 'ZINC-48 Express')
    assert.ok(calls.some(c => c.title.includes('thread_read')))
    assert.ok(calls.some(c => c.command && c.output.includes('ZINC-48 Express')))
    assert.match(await pane.locator('.diff').first().innerText(), /-draft[\s\S]*\+ZINC-48 Express/)
    assert.doesNotMatch(await pane.innerText(), /没有输出/)
    assert.doesNotMatch(await pane.locator('.turn').last().innerText(), /token/i)
    await pane.getByRole('button', { name: '上下文用量' }).click()
    await pane.getByRole('dialog', { name: '上下文详情' }).waitFor()
    assert.deepEqual(errors, [])
  })
