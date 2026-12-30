import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { elementScroll, useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUpRight, MessageSquare, SquareTerminal, X } from 'lucide-react'
import type { Summary } from '../../shared/messages'
import { color, hasTerminal, requestLabels, status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { threadStore, type Anchor, type Resolution, type Row, type Target, type ThreadStore, type Usage } from '../threadStore'
import { useDensityAnchor, useSizes } from '../density'
import { dragThread } from '../strip/drag'
import { Markdown } from './Markdown'
import { Tools, Diff } from './Tools'
import { RequestCard } from './RequestCard'
import { highlightMessage } from './search'
import { Composer } from '../composer/Composer'
import { ChipContent, ImageChip, type Part } from '../composer/parts'
import { TerminalView } from './TerminalView'
import './pane.css'

interface Props {
  terminal: boolean
  command?: { text: string }
  host: string
  threadId: string
  store: IndexStore
  target?: Target
  anchor?: Anchor
  remember(anchor?: Anchor): void
  close(): void
}
type Thread = Summary & { cwd?: string }

function fail(error: Error) {
  window.dispatchEvent(new CustomEvent('lumi-error', { detail: error.message }))
}

export function Header({ thread, usage, store, index, close, terminal = false }: {
  terminal?: boolean
  thread: Thread, usage?: Usage, store: IndexStore, index: MachineIndex, close(): void
}) {
  const [editing, setEditing] = useState(false)
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    function rename() {
      if (bar.current?.closest('[data-focused=true]')) setEditing(true)
    }
    window.addEventListener('lumi-rename', rename)
    return () => window.removeEventListener('lumi-rename', rename)
  }, [])
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(timer)
  }, [])
  const { host, connection } = index
  const current = connection.state === 'online' ? status(thread, now) : { text: '状态未知', icon: '' }
  const used = usage?.contextTokens ?? 0
  const max = usage?.contextWindow
  const label = used ? '上下文 · ' + used.toLocaleString() + (max ? ' / ' + max.toLocaleString() : '') + ' tokens' : '尚无上下文用量'
  return <div ref={bar} className="pane-header" draggable={!editing}
    onDragStart={e => dragThread(e.dataTransfer, host, thread.id)}>
    <span className="dot" style={{ backgroundColor: color(thread, index.status) }} />
    {editing ? <input autoFocus aria-label="线程名" defaultValue={thread.name} maxLength={100}
      onFocus={e => e.target.select()} onBlur={() => setEditing(false)} onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') setEditing(false)
        if (e.key === 'Enter') {
          const name = e.currentTarget.value.trim()
          if (name) store.send({ host, op: 'thread.rename', thread: thread.id, name })
          setEditing(false)
        }
      }} /> :
      <strong title="双击改名" onDoubleClick={() => setEditing(true)}>{thread.name || thread.id}</strong>}
    <span className="pane-status" data-icon={current.icon}>{current.text}</span>
    <div className="usage" title={label} aria-label={label}>
      <div style={{ width: (max ? Math.min(100, used / max * 100) : 0) + '%' }} />
    </div>
    {hasTerminal(thread, index.status) && <div className="view-switch">
      {([['对话', MessageSquare], ['终端', SquareTerminal]] as const).map(([label, Icon], i) =>
        <button key={label} title={label} aria-label={label} aria-pressed={terminal === !!i}
          disabled={!!i && thread.state === 'stopped'}
          onClick={() => window.dispatchEvent(new CustomEvent('lumi-open', {
            detail: { host, thread: thread.id, view: i ? 'terminal' : 'chat' },
          }))}><Icon size={14} /></button>)}
    </div>}
    <button title="关闭" aria-label="关闭窗格" onClick={close}><X size={15} /></button>
  </div>
}

interface Context {
  store: IndexStore
  index: MachineIndex
  thread: Thread
  outcomes: Map<string, string>
  resolve(id: string, answer: Resolution, outcome: string): Promise<void>
}

function Chip({ part, ctx }: { part: Part, ctx: Context }) {
  if (part.kind === 'text') return part.text
  if (part.kind === 'image') return <ImageChip image={part} />
  const { index } = ctx
  const content = <ChipContent part={part} target={{ ...index, cwd: ctx.thread.cwd }} />
  if (part.kind === 'thread') return <button className="chip" data-kind="thread" title={part.id} draggable
    onDragStart={e => dragThread(e.dataTransfer, index.host, part.id)}
    onClick={() => window.dispatchEvent(new CustomEvent('lumi-open', {
      detail: { host: index.host, thread: part.id },
    }))}>{content}</button>
  return <span className="chip" data-kind={part.kind} title={'path' in part ? part.path : undefined}>{content}</span>
}

const RecordView = memo(function RecordView({ row, partial, ctx }: { row: Row, partial?: string, ctx: Context }) {
  const { thread, index, store } = ctx
  switch (row.kind) {
    case 'user':
      return <div className="user-message">{row.parts?.length
        ? row.parts.map((part, i) => <Chip key={i} part={part} ctx={ctx} />) : row.text}</div>
    case 'agent': {
      const { from, replyTo, text } = row.message
      const sender = index.threads.get(from)
      const harness = sender?.harness === 'claude' ? 'Claude' : sender?.harness === 'codex' ? 'Codex' : sender?.harness
      const accent = color(sender, index.status)
      return <div className="agent-message" style={{ borderColor: accent }}>
        <button style={{ color: accent }} onClick={() => window.dispatchEvent(new CustomEvent('lumi-open', {
          detail: { host: index.host, thread: from, message: replyTo },
        }))}>来自 {sender?.name || from}{harness && '（' + harness + '）'}<ArrowUpRight size={13} /></button>
        {text}
      </div>
    }
    case 'text':
      return <Markdown bridge={store.bridge} text={partial ?? row.text} writing={partial !== undefined} />
    case 'tools': return <Tools tools={row.tools} />
    case 'diff': return <Diff code={row.tool.output!} title={row.tool.title} />
    case 'notice': return <div className="notice" title={row.text}>{row.text}</div>
    case 'turn':
      return <div className="turn">{[
        row.outcome === 'interrupted' ? '已打断' : row.outcome === 'failed' ? '出错' : '',
        row.ms !== undefined && (row.ms < 1000 ? row.ms + ' 毫秒' : (row.ms / 1000).toFixed(1) + ' 秒'),
        row.tokens && row.tokens.toLocaleString() + ' tokens',
      ].filter(Boolean).join(' · ')}</div>
    case 'request': {
      const id = thread.id + '/' + row.prompt.id
      const outcome = ctx.outcomes.get(id)
      const pending = thread.inbox?.some(item => item.request?.id === id)
      if (row.resolved || outcome || !pending && index.connection.state === 'online') {
        const { prompt, resolution } = row
        const answers = resolution?.answers
        const labels = requestLabels(prompt)
        const result = !resolution ? outcome || '已处理' : prompt.kind === 'question' ? '已回答'
          : !resolution.allow ? '已拒绝' : prompt.kind === 'trust' ? labels.done : '已允许'
        return <div className="notice decision-result">
          {result} · {labels.text}
          {prompt.kind === 'permission' && !resolution?.allow && resolution?.message &&
            <div>理由：{resolution.message}</div>}
          {prompt.kind === 'question' && answers && prompt.questions?.map(q =>
            <div key={q.id}>{q.text} → {answers[q.id]}</div>)}
        </div>
      }
      return <RequestCard prompt={row.prompt} resolve={(answer, result) => ctx.resolve(id, answer, result)} />
    }
  }
})

function Conversation({ history, data, ctx, remember, terms }: {
  terms?: string[]
  remember(anchor?: Anchor): void
  history: ThreadStore, data: ReturnType<ThreadStore['getSnapshot']>, ctx: Context
}) {
  const box = useRef<HTMLDivElement>(null)
  const top = useRef(0)
  const { rows, streams, position, historical } = data
  const [away, setAway] = useState(historical || !!position.id)
  const left = useRef(away)
  const first = useRef(data.first)
  useLayoutEffect(() => { first.current = data.first }, [data.first])
  // While reading, anchor at the start except on the commit that prepends
  // a page. End anchoring preserves the visible key across the insertion.
  const reading = away && first.current === data.first
  const sizes = useSizes()
  const v = useVirtualizer({
    count: rows.length, getScrollElement: () => box.current,
    getItemKey: useCallback(i => rows[i].id, [rows]),
    // Start a live snapshot at the tail. Mounting the first screen of rows
    // just to scroll past it wastes a full Markdown render and measurement.
    initialOffset: v => historical || position.id ? 0 : v.getTotalSize(),
    estimateSize: i => rows[i].kind === 'turn' ? sizes.turn : rows[i].kind === 'user' ? sizes.user : sizes.record,
    overscan: 8, anchorTo: reading ? 'start' : 'end', followOnAppend: !away && !historical && !left.current,
    scrollEndThreshold: 0,
    scrollToFn(offset, options, instance) {
      elementScroll(offset, options, instance)
      // Compare the next scroll event to the applied (possibly clamped)
      // correction, so even a one-pixel scrollbar drag is distinct.
      if (instance.scrollElement) top.current = instance.scrollElement.scrollTop
    },
  })
  useDensityAnchor(v, !away && !historical)
  function setReading(value: boolean) {
    left.current = value
    setAway(value)
  }
  const last = useRef<typeof position>(undefined)
  const positioning = useRef(false)
  useLayoutEffect(() => {
    if (!rows.length || last.current === position) return
    last.current = position
    const index = rows.findIndex(row => row.id === position.id)
    if (index < 0 || index === rows.length - 1 && position.offset === undefined && !position.terms) {
      setReading(historical)
      positioning.current = false
      v.scrollToEnd()
      return
    }
    setReading(true)
    positioning.current = true
    v.scrollToIndex(index, {
      align: position.offset === undefined ? 'center' : 'start',
      onSettled(reached) {
        if (last.current !== position) return
        positioning.current = false
        const el = box.current
        // Clamping to the start of the list can leave scrollTop unchanged,
        // so there is no scroll event to save the corrected offset.
        if (reached && position.offset !== undefined && index === 0 && el?.scrollTop === 0) {
          remember({ id: rows[0].id, seq: rows[0].seq, offset: 0 })
        }
        if (!historical && el && el.scrollHeight - el.clientHeight - el.scrollTop < 1) setReading(false)
      },
    })
  }, [v, position, rows, historical])
  useLayoutEffect(() => {
    // TanStack refreshes options each render and rechecks the scrollToIndex
    // target as rows mount. Skip pixels only once we know the actual height.
    if (!positioning.current || !position.id || position.offset === undefined) return
    const size = v.itemSizeCache.get(position.id)
    if (size !== undefined) v.options.scrollPaddingStart = -Math.max(0, Math.min(position.offset, size - 1))
  })

  const visible = v.getVirtualItems()
  const mounted = terms && terms === position.terms && visible.some(item => item.key === position.id)
  const flashed = useRef<typeof position>(undefined)
  useLayoutEffect(() => {
    if (!mounted || !terms || !position.id || flashed.current === position) return
    const row = box.current!.querySelector<HTMLElement>('[data-id="' + CSS.escape(position.id) + '"]')!
    flashed.current = position
    return highlightMessage(row, terms)
  }, [mounted, position, terms])

  const focused = useRef<typeof position>(undefined)
  useLayoutEffect(() => {
    if (!position.request || !position.id || focused.current === position) return
    const card = box.current?.querySelector<HTMLElement>('[data-id="' + CSS.escape(position.id) + '"] .decision')
    const action = card?.querySelector<HTMLElement>('button:enabled') ?? card?.querySelector<HTMLElement>('input')
    if (action && box.current?.closest('[data-focused=true]')) {
      focused.current = position
      action.focus({ preventScroll: true })
    }
  })

  // Wheel and keys can precede the actual scroll by a frame. Stop following
  // immediately so an incoming delta cannot swallow that step.
  const follow = !away && !historical
  function stick() {
    const el = box.current
    if (el && !left.current && el.scrollTop + el.clientHeight < el.scrollHeight) {
      el.scrollTop = el.scrollHeight
      top.current = el.scrollTop
    }
  }
  function leave(el: HTMLElement) {
    v.cancelScroll()
    if (el.scrollHeight <= el.clientHeight) return
    setReading(true)
  }
  function latest() {
    remember()
    if (historical) return history.latest()
    setReading(false)
    v.scrollToEnd()
    stick()
  }
  // After every commit, so a frame sampled before the next ResizeObserver
  // tick is already at the bottom.
  useLayoutEffect(() => { if (follow) stick() })
  // Recheck the bottom after measurements or a composer resize, even if
  // the user flung to the end and there is no further scroll event.
  useLayoutEffect(() => {
    if (!follow && !historical) return
    const el = box.current!
    const observer = new ResizeObserver(() => {
      if (follow) stick()
      else if (el.scrollHeight - el.clientHeight - el.scrollTop < 240) void history.newer()
    })
    observer.observe(el)
    observer.observe(el.firstElementChild!)
    return () => observer.disconnect()
  }, [follow, historical, history])

  return <div className="conversation">
    <div className="transcript" ref={box} role="region" aria-label="对话" tabIndex={0}
      data-first={data.first} onScroll={e => {
        const el = e.currentTarget
        const gap = el.scrollHeight - el.clientHeight - el.scrollTop
        if (gap < 1 && !historical && !positioning.current) setReading(false)
        else if (el.scrollTop < top.current) setReading(true)
        top.current = el.scrollTop
        const item = left.current && v.getVirtualItemForOffset(el.scrollTop)
        if (item) {
          const { id, seq } = rows[item.index]
          remember({ id, seq, offset: el.scrollTop - item.start })
        } else remember()
        if (el.scrollTop < 240) history.older()
        if (historical && gap < 240) history.newer()
      }}
      onWheel={e => {
        if (e.defaultPrevented || e.deltaY >= 0) return
        for (let node = e.target as Element; node !== e.currentTarget; node = node.parentElement!) {
          if (node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) return
        }
        leave(e.currentTarget)
      }}
      onKeyDown={e => {
        if (e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'End') {
          e.preventDefault()
          latest()
        } else if (e.key === 'Home') {
          // Measuring unseen rows can interrupt Chromium's animated Home scroll.
          e.preventDefault()
          leave(e.currentTarget)
          e.currentTarget.scrollTop = 0
        } else if (['ArrowUp', 'PageUp'].includes(e.key)) leave(e.currentTarget)
      }}
      onPointerDown={() => v.cancelScroll()}>
      <div className="timeline" style={{ height: v.getTotalSize() }}>
        {visible.map(item => {
          const row = rows[item.index]
          return <div className="record" key={item.key} data-id={row.id} data-record={row.kind}
            data-index={item.index} ref={v.measureElement} style={{ transform: 'translateY(' + item.start + 'px)' }}>
            <RecordView row={row} ctx={ctx} partial={row.kind === 'text' && row.streaming !== undefined
              ? streams.get(row.streaming) : undefined} />
          </div>
        })}
      </div>
    </div>
    {(historical || away) && <button className="latest" onClick={latest}>
      <ArrowDown size={14} />新消息
    </button>}
  </div>
}

export function Pane({ terminal, command, host, threadId, store, target, close, anchor, remember }: Props) {
  const index = useSyncExternalStore(store.subscribe, () => store.getSnapshot().find(m => m.host === host)!)
  const thread = index.threads.get(threadId)
  const saved = useRef(anchor)
  const history = useMemo(() => threadStore(store.bridge, host, threadId, fail, () => saved.current), [store, host, threadId])
  const data = useSyncExternalStore(history.subscribe, history.getSnapshot)
  const [outcomes, setOutcomes] = useState(new Map<string, string>())
  const ctx = useMemo((): Context => ({
    index, thread: thread!, store, outcomes,
    async resolve(request, resolution, outcome) {
      try {
        await store.bridge.command(host, 'request.resolve', { request, resolution })
        setOutcomes(prev => new Map(prev).set(request, outcome))
      } catch (e) { fail(e as Error) }
    },
  }), [index, thread, store, host, outcomes])
  useEffect(() => {
    if (data.ready && !data.restoring && target) void history.navigate(target)
  }, [target, data.ready, data.restoring, history])
  if (!thread) return null
  return <>
    <Header {...ctx} close={close} usage={data.usage} terminal={terminal} />
    {terminal ? <TerminalView store={store} host={host} thread={threadId} command={command} /> : <>
      {data.restoring ? <div className="conversation" /> :
        <Conversation key={data.epoch} data={data} history={history} ctx={ctx} terms={target?.terms} remember={value => {
          saved.current = value
          remember(value)
        }} />}
      <Composer store={store} host={host} thread={thread} />
    </>}
  </>
}
