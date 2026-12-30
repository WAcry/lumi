import type { ThreadEvent, Update } from '../shared/messages'
import type { Bridge } from './bridge'

export type Part =
  | { kind: 'text', text: string }
  | { kind: 'thread', id: string }
  | { kind: 'file', path: string }
  | { kind: 'skill' | 'command' | 'image', name: string }
  | { kind: 'tool', server: string, name: string }

export interface Question {
  id: string
  text: string
  header?: string
  multi?: boolean
  options?: { label: string, description?: string }[]
}

export interface Resolution { allow: boolean, message?: string, answers?: Record<string, string> }

export interface Prompt {
  id: string
  kind: 'permission' | 'question' | 'trust'
  title: string
  detail?: string
  questions?: Question[]
}

interface Delivered {
  id: string
  from: string
  kind: string
  replyTo?: string
  text: string
}

export interface Tool {
  name: string
  title: string
  status?: string
  output?: string
}

export interface Usage { contextTokens?: number, contextWindow?: number }

interface Wire extends ThreadEvent {
  at?: string
  origin?: string
  parts?: Part[]
  markers?: string[]
  delivered?: Delivered[]
  text?: string
  error?: string
  outcome?: string
  tool?: Tool
  request?: Prompt
  resolution?: Resolution
  usage?: Usage
}

export type Row = { id: string, seq: number } & (
  | { kind: 'user', text: string, parts?: Part[] }
  | { kind: 'agent', message: Delivered }
  | { kind: 'notice', text: string }
  | { kind: 'text', text: string, streaming?: string }
  | { kind: 'tools', tools: Tool[] }
  | { kind: 'diff', tool: Tool }
  | { kind: 'request', prompt: Prompt, resolved?: boolean, resolution?: Resolution }
  | { kind: 'turn', ms?: number, tokens?: number, outcome?: string }
)

type Entry = { seq: number, ev: Wire }
interface Page { first: number, seq: number, events: Wire[], anchor?: number }
export interface Target { request?: string, message?: string, seq?: number, terms?: string[] }
export interface Anchor { id: string, seq: number, offset: number }

// Only a page boundary needs a replay. Live events replace the affected rows
// immutably, including Claude completions that omit the original tool detail.
class History {
  first = 0
  seq = 0
  log: Entry[] = []
  rows: Row[] = []
  drafts = new Map<string, number>()
  requests = new Map<string, number>()
  calls = new Map<string, [number, number]>()
  usage?: Usage
  start?: number
  tokens?: number
  dirty = true

  append(seq: number, ev: Wire) {
    this.log.push({ seq, ev })
    this.first ||= seq
    this.seq = seq
    this.dirty = true
    const { rows, drafts, requests, calls } = this
    const id = String(seq)
    const item = ev.item ?? ''
    const text = ev.text ?? ''
    const at = Date.parse(ev.at ?? '')
    switch (ev.kind) {
      case 'input':
        if (ev.origin === 'user') {
          rows.push({ id, seq, kind: 'user', text, parts: ev.parts })
        } else if (ev.delivered) {
          for (const message of ev.delivered) {
            rows.push(message.from === 'lumi'
              ? { id: message.id, seq, kind: 'notice', text: message.text }
              : { id: message.id, seq, kind: 'agent', message })
          }
        } else {
          rows.push({ id, seq, kind: 'notice', text: ev.origin === 'lumi' ? 'Lumi 提示（旧记录）' : '代理消息（旧记录）' })
        }
        break
      case 'notice':
      case 'compacted':
      case 'exited':
        if (ev.kind === 'exited') drafts.clear()
        if (ev.kind === 'notice' && ev.origin === 'user' && ev.error) {
          rows.push({ id, seq, kind: 'user', text, parts: ev.parts })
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
        rows.push({ id: 'draft:' + seq + ':' + item, seq, kind: 'text', streaming: item, text: '' })
        break
      case 'message': {
        const i = drafts.get(item)
        if (i === undefined) rows.push({ id, seq, kind: 'text', text })
        else rows[i] = { id: rows[i].id, seq, kind: 'text', text }
        drafts.delete(item)
        break
      }
      case 'tool.started':
      case 'tool.completed': {
        if (!ev.tool) break
        const tool = { ...ev.tool, output: ev.tool.output?.slice(-4096) }
        const slot = calls.get(item)
        const group = slot && rows[slot[0]]
        if (ev.kind === 'tool.completed') calls.delete(item)
        if (slot && group?.kind === 'tools') {
          const tools = group.tools.slice()
          const index = slot[1]
          if (tool.title === tool.name) tool.title = tools[index].title
          tools[index] = tool
          rows[slot[0]] = { ...group, tools }
        } else {
          const last = rows.at(-1)
          const tools = last?.kind === 'tools' ? [...last.tools, tool] : [tool]
          if (last?.kind === 'tools') rows[rows.length - 1] = { ...last, tools }
          else rows.push({ id, seq, kind: 'tools', tools })
          if (ev.kind === 'tool.started') calls.set(item, [rows.length - 1, tools.length - 1])
        }
        if (ev.kind === 'tool.completed' && /^@@ .*@@/m.test(tool.output ?? '')) {
          rows.push({ id: 'diff:' + id, seq, kind: 'diff', tool })
        }
        break
      }
      case 'request':
        if (ev.request) {
          requests.set(ev.request.id, rows.length)
          rows.push({ id, seq, kind: 'request', prompt: ev.request })
        }
        break
      case 'request.resolved': {
        const i = requests.get(ev.request!.id)
        if (i !== undefined) {
          const row = rows[i]
          if (row.kind === 'request') rows[i] = { ...row, resolved: true, resolution: ev.resolution }
          requests.delete(ev.request!.id)
        }
        break
      }
      case 'turn.started':
        this.start = at
        this.tokens = undefined
        break
      case 'usage': {
        if (!ev.usage?.contextTokens) break
        this.usage = ev.usage
        this.tokens = ev.usage.contextTokens
        // Claude reports context after the completion event.
        const last = rows.at(-1)
        if (this.start === undefined && last?.kind === 'turn') {
          rows[rows.length - 1] = { ...last, tokens: this.tokens }
        }
        break
      }
      case 'turn.completed':
        if (ev.error) rows.push({ id: 'error:' + id, seq, kind: 'notice', text: ev.error })
        rows.push({ id, seq, kind: 'turn', outcome: ev.outcome, tokens: this.tokens,
          ms: this.start === undefined ? undefined : at - this.start })
        this.start = undefined
        calls.clear()
        drafts.clear()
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
  anchor?: () => Anchor | undefined) {
  const listeners = new Set<() => void>()
  let live = new History(), view = live
  let rows: Row[] = []
  const streams = new Map<string, string>()
  let frame = 0, generation = 0, epoch = 0
  let olderPending = false, newerPending = false
  let ready = false
  let restoring = false
  let position: { id?: string, offset?: number, request?: string, terms?: string[] } = {}
  function read() {
    if (view.dirty) {
      rows = view.rows.slice()
      view.dirty = false
    }
    return { rows, streams: new Map(streams), first: view.first, historical: view !== live,
      usage: live.usage, ready, restoring, position, epoch }
  }
  let snapshot = read()
  function notify() {
    frame ||= requestAnimationFrame(() => {
      frame = 0
      snapshot = read()
      listeners.forEach(fn => fn())
    })
  }

  function show(history: History, next: typeof position = {}) {
    generation++
    epoch++
    restoring = false
    olderPending = newerPending = false
    view = history
    view.dirty = true
    position = next
    notify()
  }

  function receive(update: Update) {
    switch (update.t) {
      case 'reset':
      case 'snapshot':
        streams.clear()
        live = new History()
        ready = update.t === 'snapshot'
        if (update.t === 'snapshot' && Array.isArray(update.data)) {
          live.page({ first: update.first ?? 1, seq: update.seq, events: update.data })
        }
        show(live)
        const saved = ready && anchor?.()
        if (saved) {
          restoring = true
          void restore(saved)
        }
        break
      case 'ev': {
        const event = update.ev as Wire
        if (event.kind === 'message') streams.delete(event.item ?? '')
        if (event.kind === 'turn.completed' || event.kind === 'exited') {
          for (const [item, text] of streams) live.append(live.seq, { kind: 'message', item, text })
          streams.clear()
        }
        live.append(update.seq, event)
        notify()
        break
      }
      case 'delta': {
        const { item, text, off } = update
        if (!streams.has(item)) live.append(live.seq, { kind: 'draft', item })
        // A resumed subscription sends the full unfinished prefix at offset 0.
        streams.set(item, (off ? streams.get(item) ?? '' : '') + text)
        if (view === live) notify()
      }
    }
  }

  const page = (before: number, count = limit) =>
    bridge.command<Page>(host, 'thread.page', { thread, before, limit: count })

  // Seek by sequence even for records with non-numeric ids. Keep a separate
  // window if the reader is far behind the subscribed tail.
  async function restore(saved: Anchor) {
    const token = generation
    let next = live
    try {
      if (saved.seq < live.first) {
        let window = await page(Math.min(saved.seq + limit / 2, live.first))
        if (token !== generation) return
        // A byte-limited page can stop short of a large record.
        if (window.first > saved.seq) window = await page(saved.seq + 1)
        if (token !== generation) return
        next = new History()
        next.page(window)
        if (next.seq + 1 === live.first) {
          next.join(live)
          live = next
        }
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
      const next = new History()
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

  async function navigate({ message, seq, request, terms }: Target) {
    if (!ready || (!message && !seq && !request)) return
    const token = ++generation
    olderPending = newerPending = false
    try {
      let target: Row | undefined
      if (message || seq) {
        function find(history: History, anchor?: number) {
          return history.rows.find(row => message
            ? row.id === message || row.seq === anchor && row.kind === 'user'
            : row.seq === anchor && (row.kind === 'user' || row.kind === 'text'))
        }
        const anchor = seq ?? live.log.find(({ ev }) => ev.markers?.includes(message!))?.seq
        target = find(live, anchor)
        if (!target) {
          const address = message ? { message } : { seq }
          const around = await bridge.command<Page>(host, 'thread.around', { thread, ...address, limit })
          if (token !== generation) return
          const next = new History()
          if (around.seq < live.first) next.page(around)
          else {
            // Keep the subscription's copy of overlapping events, including
            // transient items interleaved with the persisted tail.
            next.page({ ...around, events: around.events.slice(0, live.first - around.first) })
            next.join(live)
            live = next
          }
          return show(next, { id: find(next, around.anchor)?.id, terms })
        }
      } else {
        // Request ids aren't message ids, so only page can locate old cards.
        const native = request!.slice(thread.length + 1)
        const pages: Page[] = []
        let before = live.first
        while (!live.requests.has(native) && before > 1) {
          const prefix = await page(before)
          if (token !== generation || !prefix.first) return
          pages.unshift(prefix)
          before = prefix.first
          if (prefix.events.some(ev => ev.kind === 'request' && ev.request?.id === native)) break
        }
        if (pages.length) {
          const joined = new History()
          for (const prefix of pages) joined.page(prefix)
          joined.join(live)
          live = joined
        }
        target = live.rows[live.requests.get(native) ?? -1]
      }
      const next = { id: target?.id, request, terms }
      if (view !== live) show(live, next)
      else {
        position = next
        notify()
      }
    } catch (e) {
      if (token === generation) fail(e as Error)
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
        cancelAnimationFrame(frame)
        frame = 0
      }
    },
    older, newer, navigate,
    latest: () => show(live),
  }
}
export type ThreadStore = ReturnType<typeof threadStore>
