// Sensitivity checks separate from the uncorrected 5-way comparison.
import { chromium } from 'playwright'
import { preview } from 'vite'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || path.resolve('.local/chrome-headless-shell-win64/chrome-headless-shell.exe'),
})
const runs = []
try {
  for (let round = 0; round < 3; round++) {
    for (const list of ['tanstack', 'tanstack&strict', 'css']) {
      const page = await browser.newPage({ viewport: { width: 1720, height: 820 } })
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      await page.goto(server.resolvedUrls.local[0] + '?list=' + list)
      await page.evaluate(() => window.api.bottom())
      const stream = await page.evaluate(() => window.api.stream(45))
      const run = { round, list, maxGap: stream.maxGap, tail: stream.tails[0] }
      if (list === 'css') {
        run.jumps = await page.evaluate(async () => (await window.api.effects(true)).jumps)
      } else {
        await page.mouse.move(240, 320)
        await page.mouse.wheel(0, -1)
        run.tiny = await page.evaluate(() => window.api.tinyScroll())
        await page.mouse.wheel(0, 900)
        run.repin = await page.evaluate(() => window.api.repin())
      }
      assert.deepEqual(errors, [])
      console.log(list, round, run.tiny?.before, run.tiny?.after, run.jumps?.map(j => j.ms))
      runs.push(run)
      await page.close()
    }
  }
  writeFileSync('edges.json', JSON.stringify({ chromium: browser.version(), runs },
    (_, v) => typeof v === 'number' ? +v.toFixed(3) : v, 2) + '\n')
} finally {
  await browser.close()
  await server.close()
}
