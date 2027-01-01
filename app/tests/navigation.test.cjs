const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, settle } = require('./fixture.cjs')

function navigation(page) {
  const box = page.locator('.transcript')
  const previous = page.getByRole('button', { name: '上一条用户消息' })
  const next = page.getByRole('button', { name: '下一条用户消息' })
  const latest = page.getByRole('button', { name: '回到最新' })
  async function jump(button, text) {
    await button.click()
    await page.waitForFunction(text => {
      const box = document.querySelector('.transcript')
      const row = box?.querySelector('[data-prompt-target] .user-message')
      if (!row || box.ariaBusy === 'true' || !row.textContent.includes(text)) return false
      const rect = row.getBoundingClientRect()
      return rect.top >= box.getBoundingClientRect().top && rect.bottom <= box.getBoundingClientRect().bottom
    }, text)
    await settle(page)
    assert.equal(await box.locator('[data-prompt-target]').getAttribute('data-record'), 'user')
  }
  async function top() {
    await previous.click()
    await page.waitForFunction(() => {
      const el = document.querySelector('.transcript')
      return el.dataset.first === '1' && el.scrollTop === 0 && el.ariaBusy !== 'true'
    })
    await settle(page)
    assert.ok(await previous.isDisabled())
    assert.match(await box.locator('.record').first().innerText(), /请核对这个项目/)
  }
  async function end() {
    await latest.click()
    await latest.waitFor({ state: 'detached' })
    await settle(page)
    assert.ok(await box.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1))
    assert.equal(await box.locator('[data-prompt-target]').count(), 0)
    assert.ok(await next.isDisabled())
  }
  return { box, previous, next, latest, jump, top, end }
}

test('step through human messages over a long gap and past the first prompt to the assigned task', async t => {
  const { page, seeded, errors } = await fixture(t, 3, '', undefined, { seed: 'prompts' })
  const { box, previous, next, latest, jump, top, end } = navigation(page)
  await page.locator('.row[data-thread="' + seeded[1].id + '"]').click()
  await box.getByText(/检查完成/).waitFor()
  await settle(page)
  assert.ok(await next.isDisabled())
  const first = +await box.getAttribute('data-first')
  assert.ok(first > 2)
  await jump(previous, '汇总结果')
  await jump(previous, '加上回滚方案')
  await jump(next, '汇总结果')
  assert.ok(await next.isDisabled())
  await jump(previous, '加上回滚方案')
  await jump(previous, '先检查变更记录')
  assert.ok(await latest.isVisible())
  assert.equal(await previous.getAttribute('title'), '跳到对话顶部')
  assert.ok(await box.evaluate(el => el.scrollTop > 0))
  await top()
  await jump(next, '先检查变更记录')
  await jump(next, '加上回滚方案')
  assert.equal(+await box.getAttribute('data-first'), first)
  await jump(next, '汇总结果')
  await end()
  await jump(previous, '汇总结果')
  await box.evaluate(el => { el.scrollTop -= 600 })
  await settle(page)
  await jump(next, '加上回滚方案')
  await end()
  assert.deepEqual(errors, [])
})

test('a delegated transcript without any user message jumps to the top and returns to live', async t => {
  const { page, seeded, errors } = await fixture(t, 3, '', undefined, { seed: 'prompts' })
  const { box, next, top, end } = navigation(page)
  await page.locator('.row[data-thread="' + seeded[2].id + '"]').click()
  await box.getByText(/检查完成/).waitFor()
  await settle(page)
  await top()
  assert.ok(await next.isDisabled())
  await end()
  assert.deepEqual(errors, [])
})

test('the only prompt can be far behind the last activity in a narrow pane', async t => {
  const { page, cli, seeded, errors } = await fixture(t, 4, '', undefined, { seed: 'prompts' })
  const { box, previous, next, jump, top, end } = navigation(page)
  await page.locator('.row[data-thread="' + seeded[3].id + '"]').click()
  await box.getByText(/检查完成/).waitFor()
  await page.locator('.tile').first().evaluate(el => el.style.setProperty('max-width', '360px', 'important'))
  await settle(page)
  await jump(previous, '先检查变更记录')
  assert.ok(await next.isDisabled(), 'do not point down into an answer with no more prompts')
  await top()
  await jump(next, '先检查变更记录')
  assert.ok(await next.isDisabled())
  await end()

  cli('send', seeded[3].id, 'script:approve')
  const card = box.locator('.decision')
  const allow = card.getByRole('button', { name: '允许' })
  await allow.waitFor()
  await settle(page)
  await allow.click({ trial: true, timeout: 2000 })
  await jump(previous, 'script:approve')
  await card.getByRole('button', { name: '拒绝' }).click({ trial: true, timeout: 2000 })
  await allow.click({ timeout: 2000 })
  await box.locator('.notice').filter({ hasText: '已允许' }).waitFor()
  assert.deepEqual(errors, [])
})
