import type { Part, PendingInput, Summary, ThreadEvent, Update } from '../shared/messages'
import type { Bridge } from './bridge'

// Pace only transient text. Progress and the virtual list share one paint
// cycle so a growing last paragraph cannot move away from the bottom.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export function streamFrame(previous: string, text: string, elapsed: number) {
  const rest = text.length - previous.length
  if (rest <= 1 || rest > 512 || elapsed >= 38 || !text.startsWith(previous)) return text
  const portion = text.slice(previous.length)
  const step = Math.ceil(rest * Math.max(8, elapsed) / 38)
  const cluster = graphemes.segment(portion).containing(step - 1)
  return cluster ? previous + portion.slice(0, cluster.index + cluster.segment.length) : text
}

export interface Question {
  id: string
  text: string
  header?: string
  multi?: boolean
  secret?: boolean
  options?: { label: string, description?: string }[]
}

export interface Resolution { by?: string, allow: boolean, message?: string, answers?: Record<string, string> }

export interface Prompt {
  agent?: string
  truncated?: boolean
  id: string
  kind: 'permission' | 'question'
  title: string
  detail?: string
  questions?: Question[]
  async?: boolean
  responders?: string[]
}

interface Delivered {
  id: string
  from: string
  kind: string
  replyTo?: string
  request?: string
  text: string
}

export interface FileChange {
  path: string
  moveTo?: string
  kind: 'add' | 'delete' | 'update'
  added: number
  removed: number
  diff?: string
  truncated?: boolean
}

export interface Tool {
  seq?: number // receipt within a group that may span many events
  name: string
  title: string
  status?: string
  command?: string
  commandTruncated?: boolean
  exitCode?: number
  output?: string
  outputTail?: string
  omitted?: number
  changes?: FileChange[]
  truncated?: boolean
}

export interface Usage {
  contextTokens?: number
  contextWindow?: number
  last?: { input: number, cached: number, cacheWrite?: number, output: number, reasoning?: number }
}

interface Wire extends ThreadEvent {
  turn?: string
  truncated?: boolean
  reasoning?: boolean
  at?: string
  sentAt?: string
  to?: string
  answerTo?: string
  steer?: boolean
  origin?: string
  parts?: Part[]
  markers?: string[]
  delivered?: Delivered[]
  text?: string
  error?: string
  outcome?: string
  forkPoint?: string
  tool?: Tool
  request?: Prompt
  resolution?: Resolution
  usage?: Usage
}

export type Row = { id: string, seq: number } & (
  | { kind: 'user', text: string, parts?: Part[], at?: string, steer?: boolean, editable: boolean, pending?: boolean, truncated?: boolean }
  | { kind: 'agent', message: Delivered }
  | { kind: 'sent', to: string, text: string }
  | { kind: 'notice', text: string }
  | { kind: 'text' | 'reasoning', text: string, at?: string, streaming?: string, truncated?: boolean }
  | { kind: 'tools', tools: Tool[] }
  | { kind: 'request', prompt: Prompt, resolved?: boolean, resolutionSeq?: number, resolution?: Resolution }
  | { kind: 'turn', canFork?: boolean, ms?: number, at?: string, outcome?: string }
)

type Entry = { seq: number, ev: Wire }
interface Page { first: number, seq: number, events: Wire[], anchor?: number }
export interface Target { request?: string, message?: string, seq?: number, source?: string, terms?: string[] }
export interface Anchor { id: string, seq: number, offset: number }

type Link = Pick<Summary, 'forkedFrom' | 'forkSeq'>

// Give a fork one continuous scroll range. A segment's local seq starts at
// 1, and ends at its pinned turn, even if the source has continued since.
function timeline(thread: string, summaries?: ReadonlyMap<string, Link>) {
  const sources: { thread: string, length: number }[] = []
  let link = summaries?.get(thread)
  while (link?.forkedFrom) {
    if (link.forkSeq) sources.push({ thread: link.forkedFrom, length: link.forkSeq })
    link = summaries?.get(link.forkedFrom)
  }
  let offset = 0
  const segments = sources.reverse().map(({ thread, length }) => {
    const segment = { thread, offset, length }
    offset += length
    return segment
  })
  const local = { thread, offset, length: Infinity }
  const boundaries = new Set(segments.map(s => s.offset + s.length))
  function locate(seq: number) {
    return seq > offset ? local : segments.find(s => seq <= s.offset + s.length) ?? local
  }
  function segment(id: string) {
    return id === thread ? local : segments.find(s => s.thread === id)
  }
  return { offset, boundaries, locate, segment }
}

function shift(page: Page, offset: number): Page {
  if (!offset || !page.first) return page
  return { ...page, first: page.first + offset, seq: page.seq + offset, anchor: page.anchor && page.anchor + offset }
}

// Only a page boundary needs a replay. Live events replace the affected rows
// immutably, including Claude completions that omit the original tool detail.
class History {
  first = 0
  seq = 0
  log: Entry[] = []
  rows: Row[] = []
  drafts = new Map<string, number>()
  requests = new Map<string, number>()
  calls = new Map<string, { row: number, index: number, turn?: string }>()
  usage?: Usage
  start?: number
  dirty = true
  boundaries: Set<number>

  constructor(boundaries: Set<number>) { this.boundaries = boundaries }

  // A background command can finish several turns after it started.
  // A session boundary is the last point at which receipts can arrive.
  endCalls(turn?: Wire) {
    for (const slot of this.calls.values()) {
      if (turn && slot.turn !== turn.turn) continue
      const group = this.rows[slot.row]
      if (group.kind !== 'tools') continue
      const tools = group.tools.slice()
      tools[slot.index] = { ...tools[slot.index], status: 'unknown' }
      this.rows[slot.row] = { ...group, tools }
    }
    if (!turn) this.calls.clear()
  }

  append(seq: number, ev: Wire) {
    if (this.boundaries.has(seq - 1)) {
      // IDs, tool groups and usage reports belong to a single native session.
      this.drafts.clear()
      this.requests.clear()
      this.endCalls()
      this.usage = this.start = undefined
    }
    this.log.push({ seq, ev })
    this.first ||= seq
    this.seq = seq
    this.dirty = true
    const { rows, drafts, requests, calls } = this
    const id = String(seq)
    const item = ev.item ?? ''
    const text = ev.text ?? ''
    const at = Date.parse(ev.at ?? '')
    const userMessage = () => rows.push({ id: ev.markers?.[0] ?? id, seq, kind: 'user',
      text, parts: ev.parts, at: ev.sentAt ?? ev.at,
      steer: ev.steer, truncated: ev.truncated, editable: ev.kind === 'input' && !ev.steer })
    switch (ev.kind) {
      case 'sent':
        if (ev.to) rows.push({ id, seq, kind: 'sent', to: ev.to, text })
        break
      case 'input':
        if (ev.origin === 'user') {
          if (ev.answerTo) break // the receipt on the question already shows the answer
          userMessage()
        } else if (ev.delivered) {
          for (const message of ev.delivered) {
            if (message.kind === 'answer') continue
            rows.push(message.from === 'lumi'
              ? { id: message.id, seq, kind: 'notice', text: message.text }
              : { id: message.id || id, seq, kind: 'agent', message })
          }
        }
        break
      case 'unloaded':
        this.endCalls()
        break
      case 'notice':
      case 'compacted':
      case 'exited':
        if (ev.kind === 'exited') {
          drafts.clear()
          this.endCalls()
        }
        if (ev.kind === 'compacted') this.usage = undefined
        if (ev.kind === 'notice' && ev.origin === 'user' && ev.error) {
          userMessage()
          rows.push({ id: 'error:' + id, seq, kind: 'notice', text: ev.error })
          break
        }
        if (text || ev.error || ev.kind === 'compacted') rows.push({
          id, seq, kind: 'notice', text: ev.kind === 'compacted' ? '上下文已压缩' : text || ev.error!,
        })
        break
      case 'draft':
        // A local placeholder fixes the position even if tools interleave.
        drafts.set(item, rows.length)
        rows.push({ id: 'draft:' + seq + ':' + item, seq, kind: ev.reasoning ? 'reasoning' : 'text', streaming: item, text: '' })
        break
      case 'reasoning':
      case 'message': {
        const i = drafts.get(item)
        if (ev.kind === 'reasoning' && i === undefined && !text.trim()) break
        const row: Row = { id: i === undefined ? id : rows[i].id, seq,
          kind: ev.kind === 'reasoning' ? 'reasoning' : 'text', text, at: ev.at, truncated: ev.truncated }
        if (i === undefined) rows.push(row)
        else rows[i] = row
        drafts.delete(item)
        break
      }
      case 'tool.started':
      case 'tool.completed': {
        if (!ev.tool) break
        const tool = { ...ev.tool, truncated: ev.truncated, seq }
        const slot = calls.get(item)
        const group = slot && rows[slot.row]
        if (ev.kind === 'tool.completed') calls.delete(item)
        if (slot && group?.kind === 'tools') {
          const tools = group.tools.slice()
          const { index } = slot
          if (tool.title === tool.name) tool.title = tools[index].title
          tools[index] = tool
          rows[slot.row] = { ...group, tools }
        } else {
          const last = rows.at(-1)
          const tools = last?.kind === 'tools' ? [...last.tools, tool] : [tool]
          if (last?.kind === 'tools') rows[rows.length - 1] = { ...last, tools }
          else rows.push({ id, seq, kind: 'tools', tools })
          if (ev.kind === 'tool.started' && item) calls.set(item, { row: rows.length - 1, index: tools.length - 1, turn: ev.turn })
        }
        break
      }
      case 'request':
        if (ev.request) {
          const i = drafts.get(item) ?? rows.length
          drafts.delete(item)
          requests.set(ev.request.id, i)
          rows[i] = { id, seq, kind: 'request', prompt: ev.truncated ? { ...ev.request, truncated: true } : ev.request }
        }
        break
      case 'request.resolved': {
        if (!ev.request) break
        const i = requests.get(ev.request.id)
        if (i !== undefined) {
          const row = rows[i]
          if (row.kind === 'request') rows[i] = { ...row, resolved: true, resolutionSeq: seq, resolution: ev.resolution }
        } else if (ev.request?.kind && ev.resolution) {
          // An async question can be many pages above its answer.
          requests.set(ev.request.id, rows.length)
          rows.push({ id, seq, kind: 'request', prompt: ev.request, resolved: true, resolution: ev.resolution })
        }
        break
      }
      case 'turn.started':
        this.start = at
        break
      case 'usage':
        if (ev.usage?.contextTokens) this.usage = ev.usage
        break
      case 'turn.completed':
        if (ev.error) rows.push({ id: 'error:' + id, seq, kind: 'notice', text: ev.error })
        rows.push({ id, seq, kind: 'turn', outcome: ev.outcome, at: ev.at,
          canFork: ev.outcome === 'done' && !!ev.forkPoint,
          ms: this.start === undefined ? undefined : at - this.start })
        this.start = undefined
        if (ev.outcome === 'interrupted' || ev.outcome === 'failed') this.endCalls(ev)
        drafts.clear()
    }
  }

  // A detached window can hold the question while the live subscription
  // receives its answer. Keep the receipt out of the window's page cursor.
  syncAnswers(live: History, offset: number) {
    if (this === live || this.seq <= offset) return
    for (const [id, i] of this.requests) {
      const row = this.rows[i]
      if (row.kind !== 'request' || row.resolved || row.seq <= offset) continue
      const receipt = live.rows[live.requests.get(id) ?? -1]
      if (receipt?.kind !== 'request' || !receipt.resolved || receipt.seq <= offset) continue
      this.rows[i] = { ...row, resolved: true, resolution: receipt.resolution, resolutionSeq: receipt.resolutionSeq ?? receipt.seq }
    }
  }

  page(page: Page) {
    page.events.forEach((ev, i) => this.append(page.first + i, ev))
  }

  join(next: History) {
    for (const { seq, ev } of next.log) this.append(seq, ev)
  }
}

const limit = 200
export function threadStore(bridge: Bridge, host: string, thread: string, fail: (e: Error) => void,
  anchor?: () => Anchor | undefined, summaries?: ReadonlyMap<string, Link>) {
  const { offset, boundaries, locate, segment } = timeline(thread, summaries)
  const listeners = new Set<() => void>()
  let live = new History(boundaries), view = live
  let rows: Row[] = []
  let pending: PendingInput | null = null
  const streams = new Map<string, string>()
  let frame = 0, generation = 0, epoch = 0
  let olderPending = false, newerPending = false
  let ready = false
  let restoring = false
  let position: { id?: string, offset?: number, prompt?: boolean, top?: boolean, request?: string, terms?: string[], toolSeq?: number } = {}
  type Destination = Target & { prompt?: true }
  let pendingJump: { target: Destination, seq?: number } | undefined
  let userSeek = 0
  // A long answer can put the last prompt in a detached window. Remember
  // where the prompt list ends until a new bubble arrives on the live feed.
  let noUserAfter: number | undefined
  function read() {
    if (view.dirty) {
      view.syncAnswers(live, offset)
      rows = view.rows.slice()
      // Keep unconfirmed content out of paging, search and inherited history.
      // The receipt reuses the same message id, even if another event arrived first.
      if (pending && view === live) rows.push({ kind: 'user', id: pending.id, seq: 0,
        pending: true, editable: false, text: pending.text, parts: pending.parts, at: pending.sentAt,
        steer: pending.steer, truncated: pending.truncated })
      view.dirty = false
    }
    return { rows, streams: new Map(streams), first: view.first, last: view.seq, historical: view !== live,
      laterPrompts: view !== live && (!!pending || noUserAfter === undefined || view.seq < noUserAfter),
      usage: live.usage, ready, restoring, position, epoch }
  }
  let snapshot = read()
  let lastFrame = 0
  const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
  function publish(now?: number) {
    frame = 0
    const next = read()
    if (now && view === live && streams.size && !reduced?.matches && !document.hidden) {
      for (const [key, full] of streams) {
        const shown = snapshot.streams.get(key)
        if (shown === undefined || full === shown) continue
        const display = streamFrame(shown, full, now - lastFrame)
        if (display !== full) {
          next.streams.set(key, display)
          notify()
        }
      }
      lastFrame = now
    }
    snapshot = next
    listeners.forEach(fn => fn())
  }
  function notify() {
    frame ||= requestAnimationFrame(publish)
  }

  function beginNavigation() {
    pendingJump = undefined
    olderPending = newerPending = false
    return ++generation
  }

  function show(history: History, next: typeof position = {}, immediate = false) {
    beginNavigation()
    epoch++
    restoring = false
    view = history
    view.dirty = true
    position = next
    if (immediate && !frame) publish()
    else notify()
  }

  function receive(update: Update) {
    switch (update.t) {
      case 'reset':
      case 'snapshot':
        pending = null
        noUserAfter = undefined
        streams.clear()
        live = new History(boundaries)
        ready = update.t === 'snapshot'
        if (update.t === 'snapshot' && Array.isArray(update.data) && update.first !== undefined) {
          live.page({ first: update.first + offset, seq: update.seq + offset, events: update.data })
        }
        if (ready && offset && !live.first) {
          live.first = offset + 1
          live.seq = offset
        }
        const jump = pendingJump
        const saved = ready && !jump && anchor?.()
        // A fresh tail is ready to render even if the window's first frame
        // is delayed. Keep streaming updates batched and wait for saved anchors.
        show(live, {}, ready && !saved && !jump)
        if (jump) {
          if (ready) void navigate(jump.target)
          else pendingJump = jump
        } else if (saved) {
          restoring = true
          void restore(saved)
        }
        break
      case 'pending':
        if (!pending && !update.data) break
        pending = update.data
        live.dirty = true
        if (view === live || noUserAfter !== undefined) notify()
        break
      case 'ev': {
        const event = update.ev as Wire
        if (pending && event.markers?.includes(pending.id)) pending = null
        if (event.kind === 'message' || event.kind === 'reasoning') streams.delete(event.item ?? '')
        if (event.kind === 'request' && event.item && streams.has(event.item)) {
          // A streamed async question is replaced by the interactive card.
          streams.delete(event.item)
        }
        if (event.kind === 'turn.completed' || event.kind === 'exited') {
          for (const [item, text] of streams) {
            const row = live.rows[live.drafts.get(item) ?? -1]
            live.append(live.seq, { kind: row?.kind === 'reasoning' ? 'reasoning' : 'message', item, text })
          }
          streams.clear()
        }
        const firstNew = live.rows.length
        live.append(update.seq + offset, event)
        if (live.rows[firstNew]?.kind === 'user') noUserAfter = undefined
        if (pendingJump?.seq !== undefined && live.seq >= pendingJump.seq) void navigate(pendingJump.target)
        if (event.kind === 'request.resolved') view.dirty = true
        notify()
        break
      }
      case 'delta': {
        const { item, text, off } = update
        if (update.reasoning && !streams.has(item) && !text.trim()) break
        if (!streams.has(item)) live.append(live.seq, { kind: 'draft', item, reasoning: update.reasoning })
        // A resumed subscription sends the full unfinished prefix at offset 0.
        streams.set(item, (off ? streams.get(item) ?? '' : '') + text)
        if (view === live) notify()
      }
    }
  }

  function page(before: number, count = limit) {
    const segment = locate(before - 1)
    const read = bridge.command<Page>(host, 'thread.page', {
      thread: segment.thread, before: before - segment.offset, limit: count,
    })
    return segment.offset ? read.then(value => shift(value, segment.offset)) : read
  }

  // Only read up to the pinned end of this segment. A byte-limited
  // page can still stop short of a large record, so retry at the hit.
  async function windowAt(seq: number, token: number) {
    const source = locate(seq)
    const end = Math.min(seq + limit / 2, live.first, source.offset + source.length + 1)
    let window = await page(end)
    if (token === generation && window.first > seq) window = await page(seq + 1)
    return { ...window, anchor: seq }
  }

  // A scroll can extend the live tail while a seek is in flight. Keep
  // its rows (including streaming items) and add only the missing prefix.
  function withWindow(page: Page) {
    if (!page.first || live.first && page.first >= live.first) return live
    const next = new History(boundaries)
    if (!live.first || page.seq + 1 < live.first) {
      next.page(page)
      return next
    }
    next.page({ ...page, events: page.events.slice(0, live.first - page.first) })
    next.join(live)
    live = next
    return live
  }

  // Seek by sequence even for records with non-numeric ids. Keep a separate
  // window if the reader is far behind the subscribed tail.
  async function restore(saved: Anchor) {
    const token = generation
    let next = live
    try {
      if (saved.seq < live.first) {
        const window = await windowAt(saved.seq, token)
        if (token !== generation) return
        next = withWindow(window)
      }
      const row = next.rows.find(row => row.id === saved.id) ?? next.rows.find(row => row.seq === saved.seq)
      if (row) show(next, { id: row.id, offset: saved.offset })
      else show(live)
    } catch (e) {
      if (token === generation) {
        show(live)
        fail(e as Error)
      }
    }
  }
  async function older() {
    if (olderPending || view.first <= 1 || snapshot.first !== view.first) return
    olderPending = true
    const token = generation
    try {
      const prefix = await page(view.first)
      if (token !== generation || !prefix.first) return
      const next = new History(boundaries)
      next.page(prefix)
      next.join(view)
      if (view === live) live = next
      view = next
      notify()
    } catch (e) {
      if (token === generation) fail(e as Error)
    } finally {
      if (token === generation) olderPending = false
    }
  }

  // thread.page only takes a "before" cursor. Fill a byte-limited gap from
  // its far edge before publishing, then rejoin the subscribed live tail.
  async function newer() {
    if (newerPending || view === live) return
    newerPending = true
    const token = generation
    try {
      const pages: Page[] = []
      let before = Math.min(view.seq + limit + 1, live.first)
      while (before > view.seq + 1) {
        const next = await page(before, before - view.seq - 1)
        if (token !== generation || !next.first) return
        pages.unshift(next)
        before = next.first
      }
      for (const next of pages) view.page(next)
      if (view.seq + 1 === live.first) {
        view.join(live)
        live = view
      }
      notify()
    } catch (e) {
      if (token === generation) fail(e as Error)
    } finally {
      if (token === generation) newerPending = false
    }
  }

  // Use the visible bubble when possible, including an unconfirmed send.
  // Beyond a loaded edge ask for a sequence, then read just that window.
  async function jumpUser(mode: 'previous' | 'next', row?: Row) {
    if (!ready) return
    const seek = ++userSeek
    const token = beginNavigation()
    const stale = () => token !== generation || seek !== userSeek
    const previous = mode === 'previous'
    const edge = previous ? snapshot.first : snapshot.last
    function land(window: History, id?: string) {
      const next = id ? { id, offset: 0, prompt: true } : { top: true }
      if (window !== view) return show(window, next, true)
      position = next
      if (!frame) publish()
    }
    if (row?.kind === 'user') return land(view, row.id)
    if (previous && edge <= 1) return land(view)
    if (!previous && view === live) return
    try {
      const seq = await bridge.command<number>(host, 'thread.userMessage', { thread, seq: edge, mode })
      if (stale()) return
      if (previous && view === live && !live.rows.some(r => r.kind === 'user' && r.seq >= edge)) {
        noUserAfter = seq
      }
      if (!seq && !previous) {
        const arrived = live.rows.find(r => r.kind === 'user' && r.seq > edge)
        if (arrived || pending) return land(live, arrived?.id ?? pending?.id)
        noUserAfter = edge
        notify()
        return
      }
      if (seq > live.seq) {
        // The lookup can beat the subscription on a new message.
        pendingJump = { target: { seq: seq - offset, prompt: true }, seq }
        return
      }
      // Zero is the absolute top, including any inherited history or
      // assignment that preceded the first human message.
      const at = seq || 1
      let window = view
      if (at >= live.first) window = live
      else if (at < view.first || at > view.seq) {
        const page = await windowAt(at, token)
        if (stale()) return
        window = withWindow(page)
      }
      if (!seq) return land(window)
      const hit = window.rows.find(r => r.seq === seq && r.kind === 'user')
      if (hit) land(window, hit.id)
    } catch (e) {
      if (!stale()) fail(e as Error)
    }
  }

  async function navigate(destination: Destination) {
    const { message, seq, source = thread, request, terms } = destination
    if (!ready || (!message && seq === undefined && !request)) return
    const from = segment(source)
    if (!from || (source !== thread && (!seq || seq < 1 || seq > from.length))) return
    // Zero names the boundary before the first local turn. A branch
    // already has a prefix there, even with no local events of its own.
    const beginning = seq === 0 && !message && !request
    const token = beginNavigation()
    try {
      function find(history: History, anchor?: number) {
        if (beginning) return offset
          ? history.rows.find(row => row.seq === offset && row.kind === 'turn')
          : history.first === 1 ? history.rows[0] : undefined
        if (request) {
          const row = history.rows[history.requests.get(request.slice(thread.length + 1)) ?? -1]
          return row && row.seq > offset ? row : undefined
        }
        if (message) {
          const match = history.rows.find(row => row.id === message &&
            (anchor !== undefined ? row.seq === anchor : row.seq > offset))
          if (match) return match
        }
        if (anchor === undefined) return
        return history.rows.find(row => row.kind === 'request' && row.resolutionSeq === anchor ||
          row.kind === 'tools' && row.tools.some(t => t.seq === anchor) ||
          row.seq === anchor && (row.kind === 'user' || row.kind === 'text' || row.kind === 'turn' ||
            row.kind === 'agent' || row.kind === 'sent' || row.kind === 'request'))
      }
      function place(row?: Row, anchor?: number) {
        if (destination.prompt && row?.kind === 'user') return { id: row.id, offset: 0, prompt: true }
        const position = { id: row?.id, request, terms }
        return row?.kind === 'tools' ? { ...position, toolSeq: anchor } : position
      }
      const anchor = seq ? seq + from.offset : (message ? live.log.find(({ ev }) => ev.markers?.includes(message))?.seq : undefined)
      const target = find(live, anchor)
      if (!target) {
        if (beginning && !live.seq) return show(live)
        // A reset invalidates this page, but the next snapshot may
        // already cover the same target.
        pendingJump = { target: destination }
        // A search hit's sequence locates the page. The message id
        // selects the matching row in a batch delivered at that sequence.
        const address = request ? { request } : seq || beginning ? { seq: seq || 1 } : { message }
        const around = source !== thread && anchor !== undefined ? await windowAt(anchor, token)
          : beginning && offset ? await page(offset + 1)
          : shift(await bridge.command<Page>(host, 'thread.around', { thread, ...address, limit }), offset)
        if (token !== generation) return
        // The search and subscription replies travel independently. Let
        // the subscription append the batch exactly once, then resolve
        // the precise row (several messages can share one sequence).
        const at = around.anchor
        if (source === thread && at !== undefined && at > live.seq) {
          pendingJump = { target: destination, seq: at }
          return
        }
        const next = withWindow(around)
        return show(next, place(find(next, around.anchor), around.anchor))
      }
      const next = place(target, anchor)
      if (view !== live) show(live, next)
      else {
        position = next
        notify()
      }
    } catch (e) {
      if (token === generation) {
        pendingJump = undefined
        fail(e as Error)
      }
    }
  }

  let unsubscribe: (() => void) | undefined
  return {
    getSnapshot: () => snapshot,
    subscribe(fn: () => void) {
      listeners.add(fn)
      unsubscribe ??= bridge.subscribe(host, 'thread/' + thread, receive, 500)
      return () => {
        listeners.delete(fn)
        if (listeners.size) return
        unsubscribe?.()
        unsubscribe = undefined
        generation++
        pendingJump = undefined
        cancelAnimationFrame(frame)
        frame = 0
      }
    },
    older, newer, navigate, locate, jumpUser,
    cancelUserJump() {
      userSeek++
      if (pendingJump?.target.prompt) pendingJump = undefined
    },
    latest: () => show(live),
  }
}
export type ThreadStore = ReturnType<typeof threadStore>
