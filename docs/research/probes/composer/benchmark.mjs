import assert from 'node:assert/strict'

export async function benchmark(page, id) {
  for (const shape of ['single', 'logs', 'dense']) {
    const rows = []
    // One full-size warmup per shape, then five measured trusted paste events.
    for (let i = 0; i <= 5; i++) {
      await page.evaluate(async shape => {
        probe.restore([])
        const line = '0123456789abcdef'.repeat(8)
        window.payload = shape === 'dense'
          ? 'x\n'.repeat(524288)
          : (shape === 'single' ? line : line.slice(1) + '\n').repeat(8192)
        await navigator.clipboard.writeText(payload)
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
        window.measurement = new Promise(done => {
          const long = []
          const observer = new PerformanceObserver(list => long.push(...list.getEntries()))
          observer.observe({ type: 'longtask' })
          let start, sync
          document.addEventListener('paste', event => {
            start = performance.now()
            const trusted = event.isTrusted
            requestAnimationFrame(() => requestAnimationFrame(() => {
              const end = performance.now()
              setTimeout(() => {
                long.push(...observer.takeRecords())
                observer.disconnect()
                const tasks = long.filter(e => e.startTime < end && e.startTime + e.duration > start)
                done({ trusted, sync, frame: end - start, longest: Math.max(0, ...tasks.map(e => e.duration)) })
              }, 80)
            }))
          }, { capture: true, once: true })
          document.querySelector('#host').addEventListener('paste', () => {
            sync = performance.now() - start
          }, { capture: true, once: true })
        })
      }, shape)
      await page.keyboard.press('Control+v')
      const result = await page.evaluate(() => measurement)
      assert(result.trusted && Number.isFinite(result.sync))
      assert(await page.evaluate(() => {
        const parts = probe.editor.read()
        return payload.length === 2 ** 20 && probe.editor.range().from === payload.length &&
          parts.length === 1 && parts[0].text === payload
      }), id + ' paste lost content or caret')
      if (i > 0) rows.push(result)
      else console.log(id, shape, 'warmup', result)
    }
    const samples = key => rows.map(r => Number(r[key].toFixed(1)))
    const median = key => samples(key).sort((a, b) => a - b)[2]
    // Timing is a research outcome, not a flaky CI assertion.
    console.log(id, shape, '1 MiB (ms)', {
      sync: samples('sync'), frame: samples('frame'), longest: samples('longest'),
      medianSync: median('sync'), medianFrame: median('frame'),
      budget: rows.every(r => !r.longest && r.frame < 100) ? 'PASS' : 'FAIL',
    })
  }
}
