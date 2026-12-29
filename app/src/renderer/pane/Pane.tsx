import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUpRight, X } from 'lucide-react'
import type { Appearance, Summary } from '../../shared/messages'
import { status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { threadStore, type Part, type Row, type Target, type ThreadStore, type Usage } from '../threadStore'
import { Markdown } from './Markdown'
import { Tools, Diff } from './Tools'
import { RequestCard, type Resolution } from './RequestCard'
import { Composer } from '../composer/Composer'
import './pane.css'

interface Props {
  host: string
  threadId: string
  store: IndexStore
  appearance: Appearance
  target: Target
  close(): void
}
type Thread = Summary & { cwd?: string }

export function color(appearance: Appearance, host: string, thread?: Summary) {
  return thread?.color || (!host && thread?.instance && appearance.colors[thread.instance])
    || (thread && appearance.colors[thread.harness]) || appearance.accent
}

function fail(error: Error) {
  window.dispatchEvent(new CustomEvent('lumi-error', { detail: error.message }))
}

function Header({ thread, usage, store, index, appearance, close }: {
  thread: Thread, usage?: Usage, store: IndexStore, index: MachineIndex, appearance: Appearance, close(): void
}) {
  const [editing, setEditing] = useState(false)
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
  return <div className="pane-header">
    <span className="dot" style={{ backgroundColor: color(appearance, host, thread) }} />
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
    <button title="关闭" aria-label="关闭窗格" onClick={close}><X size={15} /></button>
  </div>
}

function relative(path: string, cwd?: string) {
  if (!cwd) return path
  const base = cwd.replaceAll('\\', '/').replace(/\/?$/, '/')
  const file = path.replaceAll('\\', '/')
  const inside = /^[A-Za-z]:|^\/\//.test(base)
    ? file.toLowerCase().startsWith(base.toLowerCase()) : file.startsWith(base)
  return inside ? file.slice(base.length) : path
}

interface Context {
  store: IndexStore
  index: MachineIndex
  thread: Thread
  appearance: Appearance
  outcomes: Map<string, string>
  resolve(id: string, answer: Resolution, outcome: string): Promise<void>
}

function Chip({ part, ctx }: { part: Part, ctx: Context }) {
  if (part.kind === 'text') return part.text
  const { index, appearance } = ctx
  const sender = part.kind === 'thread' ? index.threads.get(part.id) : undefined
  const label = part.kind === 'thread' ? sender?.name || part.id
    : part.kind === 'file' ? relative(part.path, ctx.thread.cwd)
    : part.kind === 'skill' ? '$' + part.name
    : part.kind === 'tool' ? part.server + ' · ' + part.name
    : part.kind === 'command' ? '/' + part.name : part.name
  return <span className="chip" data-kind={part.kind}>
    {part.kind === 'thread' && <span className="dot" style={{ backgroundColor: color(appearance, index.host, sender) }} />}
    {label}
  </span>
}

const RecordView = memo(function RecordView({ row, partial, ctx }: { row: Row, partial?: string, ctx: Context }) {
  const { thread, index, appearance, store } = ctx
  switch (row.kind) {
    case 'user':
      return <div className="user-message">{row.parts?.length
        ? row.parts.map((part, i) => <Chip key={i} part={part} ctx={ctx} />) : row.text}</div>
    case 'agent': {
      const { from, replyTo, text } = row.message
      const sender = index.threads.get(from)
      const harness = sender?.harness === 'claude' ? 'Claude' : sender?.harness === 'codex' ? 'Codex' : sender?.harness
      const accent = color(appearance, index.host, sender)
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
        return <div className="notice">{outcome || '已处理'} · {row.prompt.title}</div>
      }
      return <RequestCard prompt={row.prompt} resolve={(answer, result) => ctx.resolve(id, answer, result)} />
    }
  }
})

function Conversation({ history, data, ctx }: {
  history: ThreadStore, data: ReturnType<ThreadStore['getSnapshot']>, ctx: Context
}) {
  const box = useRef<HTMLDivElement>(null)
  const [away, setAway] = useState(false)
  const { rows, streams, position, historical } = data
  const first = useRef(data.first)
  useLayoutEffect(() => { first.current = data.first }, [data.first])
  // A wheel step can arrive in the same scroll event as the virtualizer's
  // last write. Trust the DOM's exact bottom distance even for that 1px.
  // Prepending still needs end anchoring to preserve the first visible key.
  const reading = away && first.current === data.first
  const v = useVirtualizer({
    count: rows.length, getScrollElement: () => box.current,
    getItemKey: useCallback(i => rows[i].id, [rows]),
    estimateSize: i => rows[i].kind === 'turn' ? 28 : rows[i].kind === 'user' ? 55 : 64,
    overscan: 8, anchorTo: reading ? 'start' : 'end', followOnAppend: !away && !historical,
    scrollEndThreshold: 0,
  })
  const last = useRef<typeof position>(undefined)
  useLayoutEffect(() => {
    if (!rows.length || last.current === position) return
    last.current = position
    const index = rows.findIndex(row => row.id === position.id)
    if (index < 0 || index === rows.length - 1) v.scrollToEnd()
    else v.scrollToIndex(index, { align: 'center' })
  }, [v, position, rows])

  return <div className="conversation">
    <div className="transcript" ref={box} role="region" aria-label="对话" tabIndex={0}
      data-first={data.first} onScroll={e => {
        const el = e.currentTarget
        setAway(el.scrollHeight - el.clientHeight > el.scrollTop)
        if (el.scrollTop < 240) history.older()
        if (historical && v.getDistanceFromEnd() < 240) history.newer()
      }}
      onWheel={e => { if (e.deltaY < 0) v.cancelScroll() }}
      onKeyDown={e => { if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) v.cancelScroll() }}
      onPointerDown={() => v.cancelScroll()}>
      <div className="timeline" style={{ height: v.getTotalSize() }}>
        {v.getVirtualItems().map(item => {
          const row = rows[item.index]
          return <div className="record" key={item.key} data-id={row.id} data-record={row.kind}
            data-index={item.index} ref={v.measureElement} style={{ transform: 'translateY(' + item.start + 'px)' }}>
            <RecordView row={row} ctx={ctx} partial={row.kind === 'text' && row.streaming !== undefined
              ? streams.get(row.streaming) : undefined} />
          </div>
        })}
      </div>
    </div>
    {(historical || away) && <button className="latest" onClick={() => historical ? history.latest() : v.scrollToEnd()}>
      <ArrowDown size={14} />新消息
    </button>}
  </div>
}

export function Pane({ host, threadId, store, appearance, target, close }: Props) {
  const index = useSyncExternalStore(store.subscribe, () => store.getSnapshot().find(m => m.host === host)!)
  const thread = index.threads.get(threadId)
  const history = useMemo(() => threadStore(store.bridge, host, threadId, fail), [store, host, threadId])
  const data = useSyncExternalStore(history.subscribe, history.getSnapshot)
  const [outcomes, setOutcomes] = useState(new Map<string, string>())
  const ctx = useMemo((): Context => ({
    index, thread: thread!, store, appearance, outcomes,
    async resolve(request, resolution, outcome) {
      try {
        await store.bridge.command(host, 'request.resolve', { request, resolution })
        setOutcomes(prev => new Map(prev).set(request, outcome))
      } catch (e) { fail(e as Error) }
    },
  }), [index, thread, store, host, appearance, outcomes])
  useEffect(() => {
    if (data.ready) history.navigate(target)
  }, [target, data.ready, history])
  if (!thread) return <section className="card">等待线程信息…</section>
  return <section className="card pane" data-thread={threadId}>
    <Header {...ctx} close={close} usage={data.usage} />
    <Conversation key={data.epoch} data={data} history={history} ctx={ctx} />
    <Composer store={store} host={host} thread={thread} />
  </section>
}

// The empty pane. Once the thread exists, the same spot becomes its conversation.
export function NewPane({ store, created }: { store: IndexStore, created(host: string, id: string): void }) {
  return <section className="card pane" data-new>
    <div className="pane-header"><strong>新建线程</strong></div>
    <div className="conversation" />
    <Composer store={store} host="" onCreated={created} />
  </section>
}
