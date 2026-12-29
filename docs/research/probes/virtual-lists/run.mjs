import { chromium } from 'playwright'
import { preview, build } from 'vite'
import { gzipSync } from 'node:zlib'
import { writeFileSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const modules = {
  tanstack: ['@tanstack/react-virtual', 'useVirtualizer'],
  virtua: ['virtua', 'VList'],
  legend: ['@legendapp/list/react', 'LegendList'],
  virtuoso: ['react-virtuoso', 'Virtuoso'],
  css: null,
}
const names = process.env.LISTS?.split(',') ?? Object.keys(modules)
const repeats = Number(process.env.RUNS || 3)
const ticks = Number(process.env.TICKS || 90)
const strict = process.env.STRICT === '1'
const json = obj => JSON.stringify(obj, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v, 2)

// Measure only the public export used by the adapter, keeping React external.
async function size(entry) {
  if (!entry) return 0
  const [pkg, symbol] = entry
  const id = path.resolve('virtual-entry.js')
  const result = await build({
    configFile: false, logLevel: 'error',
    plugins: [{ name: 'entry', resolveId: s => s === id ? s : null,
      load: s => s === id ? `export { ${symbol} } from "${pkg}"` : null }],
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, minify: true, rolldownOptions: {
      input: id, preserveEntrySignatures: 'strict',
      external: /^react(?:-dom)?(?:\/|$)/, output: { format: 'es' },
    } },
  })
  const code = result.output.map(o => o.code).join('')
  if (code.length < 500) throw Error('missing export: ' + pkg)
  return gzipSync(code, { level: 9 }).length
}

async function memory(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('HeapProfiler.collectGarbage')
  const { usedSize } = await cdp.send('Runtime.getHeapUsage')
  const { nodes } = await cdp.send('Memory.getDOMCounters')
  await cdp.detach()
  return { heapMiB: usedSize / 2 ** 20, nodes }
}

function parseProbe() {
  const encoder = new TextEncoder()
  const rows = []
  let remaining = 2 ** 20 - encoder.encode(JSON.stringify({ rows, pad: '' })).length
  while (remaining > 512) {
    const item = { id: rows.length, thread: rows.length % 73, type: 'message',
      tokens: [1, 2, 3], text: '分析结果。Some notes from the test fixture. '.repeat(4) }
    remaining -= encoder.encode(JSON.stringify(item)).length + (rows.length ? 1 : 0)
    rows.push(item)
  }
  const bytes = encoder.encode(JSON.stringify({ rows, pad: 'a'.repeat(remaining) }))
  const text = new TextDecoder().decode(bytes)
  const times = []
  for (let i = 0; i < 110; i++) {
    const start = performance.now()
    const decoded = JSON.parse(text)
    const ms = performance.now() - start
    if (decoded.rows.length !== rows.length) throw Error('parse error')
    if (i >= 10) times.push(ms)
  }
  times.sort((a, b) => a - b)
  return { bytes: bytes.length, rows: rows.length, p50: times[49], p95: times[94], max: times[99] }
}

async function sidebar(page) {
  const host = page.locator('section')
  await host.focus()
  const press = async key => {
    await page.keyboard.press(key)
    return page.evaluate(() => window.api.keyResult())
  }
  const end = await press('End')
  const home = await press('Home')
  const collapsed = await press('ArrowLeft')
  const next = await press('ArrowDown')
  await press('ArrowUp')
  const expanded = await press('ArrowRight')
  const row = page.locator('[data-id="0"]')
  const b = await row.count() ? await row.boundingBox() : null
  if (b && b.y >= 0 && b.y < 690) {
    await page.mouse.move(b.x + 50, b.y + 10)
    await page.mouse.down()
    await page.mouse.move(b.x + 60, b.y + 80, { steps: 5 })
    await page.mouse.up()
  }
  const final = await page.evaluate(() => window.api.treeState())
  return { end, home, collapsed, next, expanded, drags: final.drags, ...await memory(page) }
}

async function test(browser, url, name, mode) {
  const page = await browser.newPage({ viewport: { width: 1720, height: 820 }, deviceScaleFactor: 1 })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    await page.goto(`${url}?list=${name}&${mode}${strict ? '&strict' : ''}`)
    await page.evaluate(() => window.api.frames(8))
    if (mode === 'tree') return { ...await sidebar(page), errors }
    const miss = await page.evaluate(() => window.api.bottom())
    const stream = await page.evaluate(n => window.api.stream(n), ticks)
    const mem = await memory(page)
    const base = { miss, stream, ...mem, errors }
    if (mode === 'multi') return { ...base, remount: await page.evaluate(() => window.api.remount()) }
    await page.mouse.move(240, 320)
    await page.evaluate(() => { window.detachResult = window.api.detached() })
    await page.evaluate(() => window.api.frames(8))
    await page.mouse.wheel(0, -36)
    const detached = await page.evaluate(() => window.detachResult)
    await page.mouse.wheel(0, 900)
    const repin = await page.evaluate(() => window.api.repin())
    const effects = await page.evaluate(() => window.api.effects())
    return { ...base, detached, repin, ...effects }
  } catch (e) {
    console.error(name, mode, errors, e)
    throw e
  } finally { await page.close() }
}

const gzip = {}
for (const name of names) gzip[name] = await size(modules[name])
console.log('gzip', gzip)
const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || path.resolve('.local/chrome-headless-shell-win64/chrome-headless-shell.exe'),
})
try {
  const info = { chromium: browser.version(), os: os.release(), cpu: os.cpus()[0].model,
    cores: os.cpus().length, ramGiB: os.totalmem() / 2 ** 30, node: process.version,
    packages: JSON.parse(readFileSync('package.json')).dependencies, gzip,
    ...(strict ? { scrollEndThreshold: 0 } : {}) }
  const blank = await browser.newPage()
  const parse = await blank.evaluate(parseProbe)
  console.log('parse', parse)
  await blank.close()
  const runs = []
  for (let round = 0; round < repeats; round++) {
    for (let i = 0; i < names.length; i++) {
      const name = names[(i + round * 2) % names.length]
      const run = { name, round }
      for (const mode of ['single', 'multi', 'tree']) {
        run[mode] = await test(browser, server.resolvedUrls.local[0], name, mode)
        const m = run[mode]
        console.log(round, name, mode, json(mode === 'tree' ?
          [m.end.visible, m.next.active, m.drags] :
          [m.stream.p95, m.stream.tails[0], m.detached?.dy, m.prepend?.dy, m.resize?.dy,
            m.jumps?.map(j => j.dy), m.remount?.corrected, m.errors]).replace(/\s+/g, ' '))
      }
      runs.push(run)
      writeFileSync(process.env.OUTPUT || 'results.json', json({ info, parse, runs }) + '\n')
    }
  }
} finally {
  await browser.close()
  await server.close()
}
