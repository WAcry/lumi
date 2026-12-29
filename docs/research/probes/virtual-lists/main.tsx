import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { adapters } from './adapters'
import { createStream, items, LAST, type Align, type Control, type Item } from './rows'
import './style.css'

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
async function frames(n: number) { for (let i = 0; i < n; i++) await frame() }
const now = () => performance.now()
const abs = Math.abs
const strip = document.querySelector<HTMLElement>('#strip')!
const query = new URLSearchParams(location.search)
const Adapter = adapters[(query.get('list') || 'tanstack') as keyof typeof adapters]
const tree = query.has('tree')
const count = query.has('multi') ? 4 : 1
type Anchor = { id: number; y: number }
const tasks: PerformanceEntry[] = []
new PerformanceObserver(l => tasks.push(...l.getEntries())).observe({ type: 'longtask' })

class Pane {
  host = document.createElement('section')
  control: Control = {
    jump: () => {}, pinned: false, stream: createStream(),
    active: 0, collapsed: new Set(), drags: [],
  }
  root?: Root
  data: Item[]
  original: Item[]
  epoch = 0
  keyAt = 0
  wheelDown = false

  constructor(public index: number) {
    this.data = this.original = items(tree ? 0 : 200, 20_000, index, tree)
    strip.append(this.host)
    this.host.style.width = count === 1 ? '820px' : '420px'
    this.host.addEventListener('wheel', e => {
      this.wheelDown = e.deltaY > 0
      if (e.deltaY < 0) this.control.pinned = false
    }, { passive: true })
    this.host.addEventListener('scroll', e => {
      const el = e.target as HTMLElement
      if (this.wheelDown && el.scrollHeight - el.clientHeight - el.scrollTop <= 1) {
        this.control.pinned = true
        this.wheelDown = false
      }
    }, true)
    if (tree) {
      this.host.tabIndex = 0
      this.host.role = 'tree'
      this.host.onkeydown = e => this.navigate(e)
    }
    this.render()
  }

  render(prepend = false) {
    this.root ??= createRoot(this.host)
    flushSync(() => this.root!.render(
      <Adapter key={this.epoch} control={this.control} tree={tree} prepend={prepend} data={this.data}/>
    ))
    if (tree) this.host.setAttribute('aria-activedescendant', 'row-' + this.control.active)
  }

  navigate(e: KeyboardEvent) {
    this.keyAt = now()
    const c = this.control
    let i = this.data.findIndex(r => r.id === c.active)
    if (e.key === 'Home') i = 0
    else if (e.key === 'End') i = this.data.length - 1
    else if (e.key === 'ArrowDown') i++
    else if (e.key === 'ArrowUp') i--
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (c.active % 100) return
      if (e.key === 'ArrowLeft') c.collapsed.add(c.active)
      else c.collapsed.delete(c.active)
      this.data = this.original.filter(r => !(r.id % 100) || !c.collapsed.has(r.id - r.id % 100))
    } else return
    e.preventDefault()
    i = Math.max(0, Math.min(this.data.length - 1, i))
    c.active = this.data[i].id
    this.render()
    const rect = this.row(c.active)?.getBoundingClientRect()
    if (!rect || rect.top < 0 || rect.bottom > this.host.clientHeight)
      c.jump(i, e.key === 'ArrowUp' || e.key === 'Home' ? 'start' : 'end')
  }

  get box(): HTMLElement {
    let el = this.host.querySelector<HTMLElement>('[data-id]')?.parentElement
    while (el && el !== this.host) {
      if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el
      el = el.parentElement
    }
    return this.host.firstElementChild as HTMLElement
  }

  row(id: number) { return this.host.querySelector<HTMLElement>(`[data-id="${id}"]`) }

  at(y: number) {
    const h = this.host.getBoundingClientRect()
    const el = document.elementFromPoint(h.x + 20, h.y + y)?.closest<HTMLElement>('[data-id]')
    if (el && this.host.contains(el)) return { id: Number(el.dataset.id), y: el.getBoundingClientRect().top - h.y }
    // Some virtualizers disable pointer events during scroll.
    for (const node of this.host.querySelectorAll<HTMLElement>('[data-id]')) {
      const r = node.getBoundingClientRect()
      if (r.top <= h.y + y && r.bottom > h.y + y && node.checkVisibility())
        return { id: Number(node.dataset.id), y: r.top - h.y }
    }
  }

  error(a: Anchor) {
    const rect = this.row(a.id)?.getBoundingClientRect()
    return rect ? rect.top - this.host.getBoundingClientRect().top - a.y : null
  }

  go(id: number, align: Align = 'start') {
    this.control.pinned = false
    const i = this.data.findIndex(r => r.id === id)
    if (i < 0) throw Error('target outside page')
    this.control.jump(i, align)
  }

  // Bounded correction after a discrete navigation. Never run this during wheel input.
  async restore(a: Anchor, timing?: { start: number; ms: number | null }) {
    for (let k = 0; k < 10; k++) {
      const dy = this.error(a)
      if (dy === null) {
        if (k % 4 === 0) this.go(a.id)
      } else if (abs(dy) > 1) this.box.scrollTop += dy
      await frame()
      if (timing) {
        const d = this.error(a)
        if (d === null || abs(d) > 1) timing.ms = null
        else timing.ms ??= now() - timing.start
      }
    }
    return this.error(a)
  }

  async jump(id: number, align: Align, cold: boolean, immediate = false) {
    const start = now()
    if (cold) {
      this.data = this.original.slice(id - 300, id - 99)
      this.epoch++
      this.render()
    }
    this.go(id, align)
    const samples = []
    for (let k = 0; k < 15; k++) {
      await frame()
      const h = this.row(id)?.getBoundingClientRect().height || 0
      const a = { id, y: align === 'start' ? 0 : (this.host.clientHeight - h) / 2 }
      const dy = this.error(a)
      samples.push({ ms: now() - start, dy, blank: !this.at(360) })
      if (immediate && dy !== null && abs(dy) > 1) this.box.scrollTop += dy
    }
    const last = samples.at(-1)!
    const first = samples.findLastIndex(s => s.dy === null || abs(s.dy) > 1) + 1
    const ok = first <= samples.length - 3
    const h = this.row(id)?.getBoundingClientRect().height || 0
    const a = { id, y: align === 'start' ? 0 : (720 - h) / 2 }
    const timing = { start, ms: ok ? samples[first].ms : null }
    const corrected = ok ? last.dy : await this.restore(a, timing)
    return { id, align, cold, ms: ok ? samples[first].ms : null, dy: last.dy,
      firstMounted: samples.find(s => s.dy !== null)?.ms ?? null,
      blanks: samples.filter(s => s.blank).length,
      corrected, correctedMs: timing.ms }
  }

  async trace(a: Anchor, action: (i: number) => void, length = 15, correct = true) {
    const trace = []
    for (let i = 0; i < length; i++) {
      action(i)
      await frame()
      trace.push({ dy: this.error(a), blank: !this.at(360) })
    }
    const dy = trace.at(-1)!.dy
    return { ...a, dy, peak: Math.max(...trace.map(f => abs(f.dy ?? 0))),
      missing: trace.filter(f => f.dy === null).length, blanks: trace.filter(f => f.blank).length,
      corrected: correct && (dy === null || abs(dy) > 1) ? await this.restore(a) : dy }
  }

  async effects(immediate = false) {
    this.control.pinned = false
    this.go(200)
    await frames(14)
    this.box.scrollTop = 150
    await frames(12)
    const before = this.at(2)!
    const prepend = await this.trace(before, i => {
      if (i === 0) {
        this.data = [...items(0, 200, this.index), ...this.data]
        this.render(true)
      }
    })
    this.render(false)
    const jumps = []
    for (const [id, align] of [[13333, 'center'], [2117, 'start'], [9700, 'start'], [9001, 'start']] as const)
      jumps.push(await this.jump(id, align, false, immediate))
    // Row 9000 is a tool group immediately above the reading position.
    await this.restore({ id: 9001, y: -15 })
    await frames(12)
    const tool = this.row(9000)?.querySelector('button')
    const expand = tool ? await this.trace({ id: 9001, y: this.error({ id: 9001, y: 0 })! },
      i => { if (i === 0) tool.click() }) : null
    this.go(9015)
    await frames(16)
    await this.restore({ id: 9015, y: -15 })
    await frames(12)
    const img = this.row(9014)?.querySelector('img')
    const load = img ? await this.trace({ id: 9015, y: this.error({ id: 9015, y: 0 })! },
      i => { if (i === 0) img.src = img.dataset.src! }) : null
    const imageHeight = img?.naturalHeight
    this.go(9003)
    await frames(14)
    await this.restore({ id: 9003, y: -15 })
    const a = this.at(2)!
    const resize = await this.trace(a, i => {
      if (i < 12) this.host.style.width = (820 - 30 * (i + 1)) + 'px'
    }, 24)
    this.host.style.width = '820px'
    await frames(10)
    for (const [id, align] of [[15555, 'start'], [7654, 'center'], [10670, 'start']] as const)
      jumps.push(await this.jump(id, align, true, immediate))
    return { prepend, jumps, expand, load, imageHeight, resize }
  }

  async bottom() {
    await frames(6)
    this.go(LAST, 'end')
    await frames(16)
    // Standardize the precondition. Count missed initial end jumps separately.
    const miss = abs((this.row(LAST)?.getBoundingClientRect().bottom ?? 0) - 720) > 1
    if (miss) {
      this.box.scrollTop = this.box.scrollHeight
      await frames(10)
    }
    this.control.pinned = true
    return miss
  }
}

const panes = Array.from({ length: count }, (_, i) => new Pane(i))
const first = panes[0]

async function stream(ticks: number) {
  const durations: number[] = []
  let maxGap = 0, missing = 0, late = 0, blanks = 0
  const start = now()
  let previous = start, sent = 0
  while (sent < ticks) {
    await frame()
    const t = now()
    if (sent) durations.push(t - previous)
    previous = t
    for (const p of panes) {
      const r = p.row(LAST)?.getBoundingClientRect()
      if (!p.at(360)) blanks++
      if (!r) missing++
      else {
        const gap = abs(r.bottom - 720)
        maxGap = Math.max(maxGap, gap)
        if (gap > 1) late++
      }
    }
    if (t - start >= sent * 1000 / 30) {
      panes.forEach(p => p.control.stream.tick())
      sent++
    }
  }
  const end = now()
  await frames(6)
  const tails = panes.map(p => ({
    gap: p.row(LAST) ? p.row(LAST)!.getBoundingClientRect().bottom - 720 : null,
    tick: p.host.querySelector<HTMLElement>('[data-tick]')?.dataset.tick,
    rows: p.host.querySelectorAll('[data-id]').length,
  }))
  const sorted = durations.sort((a, b) => a - b)
  const pct = (q: number) => sorted[Math.ceil(sorted.length * q) - 1]
  return { ticks, elapsed: end - start, frames: sorted.length, p50: pct(.5), p95: pct(.95), max: sorted.at(-1),
    slow: sorted.filter(v => v > 25).length,
    long: tasks.filter(e => e.startTime >= start && e.startTime < end).length,
    late, missing, blanks, maxGap, tails }
}

async function detached() {
  // Keep delivering tokens across Playwright's native wheel event.
  const wheel = new Promise<void>(resolve => first.host.addEventListener('wheel', () => resolve(), { once: true }))
  const id = setInterval(() => first.control.stream.tick(), 1000 / 30)
  const gap = () => first.box.scrollHeight - first.box.clientHeight - first.box.scrollTop
  await wheel
  const early = []
  for (let i = 0; i < 3; i++) {
    await frame()
    early.push(gap())
  }
  clearInterval(id)
  const a = first.at(2)!
  const before = gap()
  const trace = await first.trace(a, i => {
    if (i % 2 === 0) first.control.stream.tick()
  }, 26, false)
  return { early, before, ...trace, after: gap() }
}

async function repin() {
  await frames(8)
  for (let i = 0; i < 6; i++) {
    first.control.stream.tick()
    await frames(2)
  }
  await frames(4)
  return first.row(LAST) ? first.row(LAST)!.getBoundingClientRect().bottom - 720 : null
}

async function remount() {
  first.go(8213)
  await frames(16)
  first.box.scrollTop += 37
  await frames(10)
  const saved = first.at(2)!
  strip.style.width = '840px'
  strip.scrollLeft = 840
  await frames(3)
  const visible = (p: Pane) => {
    const b = p.host.getBoundingClientRect()
    return b.right > 0 && b.left < strip.clientWidth
  }
  for (const p of panes.filter(p => !visible(p))) {
    p.root!.unmount()
    p.root = undefined
  }
  const removed = panes.filter(p => !p.host.childElementCount).length
  await frames(4)
  strip.scrollLeft = 0
  await frames(2)
  const timing = { start: now(), ms: null }
  for (const p of panes.filter(visible)) p.render()
  first.go(saved.id)
  await frames(2)
  const corrected = await first.restore(saved, timing)
  return { saved, removed, corrected, ms: timing.ms }
}

function treeState() {
  const active = first.control.active
  const row = first.row(active)
  const rect = row?.getBoundingClientRect()
  return { active, length: first.data.length, rows: first.host.querySelectorAll('[data-id]').length,
    visible: !!rect && rect.top >= 0 && rect.bottom <= 720,
    selected: !!row && row.getAttribute('aria-selected') === 'true',
    focused: first.host === document.activeElement,
    drags: first.control.drags }
}

async function keyResult() {
  let ms = null
  for (let n = 0; n < 8; n++) {
    await frame()
    const s = treeState()
    if (!s.visible || !s.selected) ms = null
    else ms ??= now() - first.keyAt
  }
  return { ...treeState(), ms }
}

const api = { frames, stream, bottom: () => Promise.all(panes.map(p => p.bottom())),
  detached, repin, effects: (immediate = false) => first.effects(immediate), remount, treeState, keyResult,
  tinyScroll: async () => {
    await frames(5)
    const a = first.at(2)!
    const gap = () => first.box.scrollHeight - first.box.clientHeight - first.box.scrollTop
    const before = gap()
    const drift = await first.trace(a, i => {
      if (i % 2 === 0) first.control.stream.tick()
    }, 26, false)
    return { before, after: gap(), drift }
  },
}
Object.assign(window, { api })
