import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const { info, parse, runs } = JSON.parse(readFileSync(process.argv[2] || 'results.json'))
const abs = Math.abs
const sum = a => a.reduce((x, y) => x + y, 0)
const median = a => {
  const v = a.filter(x => x != null).sort((a, b) => a - b)
  const i = Math.floor(v.length / 2)
  return v.length ? Number(((v[i] + v[v.length - 1 - i]) / 2).toFixed(2)) : null
}
const max = a => a.some(x => x == null) ? 'missing' : Math.max(...a.map(abs))
const ok = n => n != null && abs(n) <= 1
const perf = [], effects = [], jumps = [], tree = []
for (const name of Object.keys(info.gzip)) {
  const group = runs.filter(r => r.name === name)
  if (!group.length) continue
  for (const r of group) {
    for (const m of [r.single, r.multi, r.tree]) assert.deepEqual(m.errors, [])
    assert.equal(r.single.imageHeight, 360)
    assert.equal(r.single.jumps.length, 7)
    assert.equal(r.multi.remount.removed, 2)
  }
  for (const key of ['single', 'multi']) {
    const pages = group.map(r => r[key])
    const streams = pages.map(p => p.stream)
    perf.push({
      name, key, n: pages.length,
      p50: median(streams.map(s => s.p50)), p95: median(streams.map(s => s.p95)),
      worstP95: max(streams.map(s => s.p95)),
      frames: sum(streams.map(s => s.frames)), slow: sum(streams.map(s => s.slow)),
      long: sum(streams.map(s => s.long)), late: sum(streams.map(s => s.late)),
      missing: sum(streams.map(s => s.missing)), blanks: sum(streams.map(s => s.blanks)),
      maxGap: max(streams.map(s => s.maxGap)),
      tailFailures: sum(streams.map(s => s.tails.filter(t => !ok(t.gap) || Number(t.tick) !== s.ticks).length)),
      heap: median(pages.map(p => p.heapMiB)), nodes: median(pages.map(p => p.nodes)),
      gzip: info.gzip[name],
    })
  }
  const a = group.map(r => r.single)
  const remount = group.map(r => r.multi.remount)
  const traces = ['prepend', 'expand', 'load', 'resize', 'detached']
  effects.push({ name,
    ...Object.fromEntries(traces.map(k => [k, [
      max(a.map(s => s[k]?.dy)), max(a.map(s => s[k]?.peak)),
      max(a.map(s => s[k]?.corrected)),
    ].join('/')])),
    lost: sum(a.flatMap(s => traces.map(k => s[k]?.missing ?? 1))),
    blank: sum(a.flatMap(s => traces.map(k => s[k]?.blanks ?? 1))),
    reattached: a.filter(s => s.detached.before <= 1 || s.detached.after <= 1).length,
    repin: max(a.map(s => s.repin)),
    restore: max(remount.map(s => s.corrected)), restoreMs: median(remount.map(s => s.ms)),
  })
  for (const cold of [false, true]) {
    const j = a.flatMap(s => s.jumps.filter(t => t.cold === cold))
    jumps.push({
      name, cold, pass: j.filter(t => t.ms != null).length + '/' + j.length,
      ms: median(j.map(t => t.ms)), maxPx: max(j.map(t => t.dy)),
      blanks: sum(j.map(t => t.blanks)), corrected: j.filter(t => ok(t.corrected)).length,
      correctedMs: median(j.map(t => t.correctedMs)), correctedPx: max(j.map(t => t.corrected)),
    })
  }
  const c = group.map(r => r.tree)
  tree.push({
    name, endMs: median(c.map(t => t.end.ms)),
    rows: median(c.map(t => t.end.rows)), heap: median(c.map(t => t.heapMiB)),
    nav: c.filter(t => t.end.active === 19999 && t.home.active === 0 &&
      t.collapsed.length === 19901 && t.next.active === 100 && t.expanded.length === 20000 &&
      [t.end, t.home, t.collapsed, t.next, t.expanded].every(s => s.visible && s.selected && s.focused)).length,
    drag: c.filter(t => t.drags.includes(0)).length,
  })
}
console.log(info, parse)
for (const t of [perf, effects, jumps, tree]) console.table(t)
