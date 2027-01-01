// Drive a running demo from a short script:
//   require('.../tests/demo/drive.cjs')(async ({ page, open, row, shot }) => { ... })
const fs = require('node:fs'), { join } = require('node:path')
const { chromium } = require('playwright')
const port = process.env.PORT || '9377'
const dir = join(require('node:os').tmpdir(), 'lumi-demo-' + port)
const ids = JSON.parse(fs.readFileSync(join(dir, 'ids.json')))

module.exports = async script => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port)
  const page = browser.contexts()[0].pages()[0]
  page.setDefaultTimeout(5000)
  page.on('pageerror', e => console.log('PAGEERROR', e.message))
  page.on('console', m => m.type() === 'error' && console.log('CONSOLE', m.text()))
  const shot = async (name, wait = 250) => {
    await page.waitForTimeout(wait)
    await page.screenshot({ path: join(dir, 'shots', name + '.png') })
  }
  const fire = (name, detail) => page.evaluate(([name, detail]) => window.dispatchEvent(new CustomEvent(name, { detail })), [name, detail])
  const open = (key, newPane = false) => fire('lumi-open', { host: '', thread: ids[key], newPane })
  const float = key => fire('lumi-float', { host: '', thread: ids[key] })
  const row = key => page.locator('.row[data-kind=thread][data-thread="' + ids[key] + '"]').last()
  const pane = key => page.locator('.pane[data-thread="' + ids[key] + '"]')
  try {
    await script({ page, ids, dir, shot, fire, open, float, row, pane })
  } catch (e) {
    console.log('FAIL', e.message)
    process.exitCode = 1
    await shot('fail', 0)
  } finally { await browser.close() }
}
