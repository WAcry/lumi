import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { elementScroll, useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUpRight, ChevronUp, ChevronDown, Clock3, RotateCw, CornerUpRight, ArchiveRestore, GitFork, MessageSquarePlus, PencilLine, X } from 'lucide-react'
import type { Summary } from '../../shared/messages'
import { color, status, threadRef, type MachineIndex, type ThreadRef } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { threadStore, type Anchor, type Resolution, type Row, type Target, type ThreadStore, type Usage } from '../threadStore'
import { useRead } from '../library/useRead'
import { restoreReading, useReadingAnchor, useSizes } from '../density'
import { glance } from '../preview/hover'
import { dragThread } from '../strip/drag'
import { Lift, LiftButton } from '../strip/lift'
import { StatusIcon } from '../StatusIcon'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { Answer, Reasoning } from './Markdown'
import { CopyButton, measurePrompt, UserMessage } from './Content'
import { ContextUsage } from './ContextUsage'
import { Tools } from './Tools'
import { PendingRequest, RequestCard } from './RequestCard'
import { Relations, openThread } from './Relations'
import { ChildApprovals } from './ChildApprovals'
import { RecordKey } from './blockState'
import { atEnd, promptStops, ReadingMark } from './reading'
import { FindBar } from '../commands/FindBar'
import { highlightMessage, revealMatch } from './search'
import { Composer } from '../composer/Composer'
import { ChipContent, ImageChip, type Part } from '../composer/parts'
import { inUse, viewOf } from '../windows'
import './pane.css'

interface Props {
  host: string
  threadId: string
  store: IndexStore
  target?: Target
  focused: boolean
  autoFocus?: boolean
  anchor?: Anchor
  remember(anchor?: Anchor): void
  close(): void
  // A float has its own title bar and room for little else.
  compact?: boolean
  bar?: ReactNode
}
type Thread = Summary & { cwd?: string }

function fail(error: Error) {
  window.dispatchEvent(new CustomEvent('lumi-error', { detail: error.message }))
}

// A title bar, of a column or a window, where F2 and the command bar can
// rename the conversation in use.
export function useRename() {
  const [editing, setEditing] = useState(false)
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    function rename() {
      if (bar.current?.closest('[data-focused=true]')) setEditing(true)
    }
    window.addEventListener('lumi-rename', rename)
    return () => window.removeEventListener('lumi-rename', rename)
  }, [])
  return { bar, editing, setEditing }
}

export function NameField({ host, thread, store, close }: { host: string, thread: Summary, store: IndexStore, close(): void }) {
  const [before] = useState(() => inUse().document.activeElement as HTMLElement | null)
  function done() {
    close()
    // Back to the message they were writing, which may not have been there yet
    // in a window that opened for this.
    const back = before?.matches('.pane') && before.querySelector<HTMLElement>('.cm-content') || before
    if (back && !back.matches('body')) back.focus({ preventScroll: true })
  }
  return <input autoFocus aria-label="会话名" defaultValue={thread.name} maxLength={100}
    onFocus={e => e.target.select()} onBlur={close} onKeyDown={e => {
      if (e.nativeEvent.isComposing) return
      if (e.key === 'Escape') {
        // Only this, and not the window that it is in.
        e.preventDefault()
        done()
      }
      if (e.key === 'Enter') {
        const name = e.currentTarget.value.trim()
        if (name) store.send({ host, op: 'thread.rename', thread: thread.id, name })
        done()
      }
    }} />
}

export function Header({ thread, usage, store, index, close }: {
  thread: Thread, usage?: Usage, store: IndexStore, index: MachineIndex, close(): void
}) {
  const { bar, editing, setEditing } = useRename()
  const [menu, setMenu] = useState<MenuState>()
  const lift = useContext(Lift)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(timer)
  }, [])
  const { host, connection } = index
  const current = connection.state === 'online' ? status(thread, now) : { text: '状态未知', icon: '' }
  return <><div ref={bar} className="pane-header" draggable={!editing}
    onContextMenu={e => {
      if (editing || (e.target as Element).closest('button:not(.pane-lift)')) return
      e.preventDefault()
      setMenu({ index, thread, x: e.clientX, y: e.clientY,
        place: { float: () => lift(threadRef(index, thread)) } })
    }}
    onDragStart={e => dragThread(e.dataTransfer, store, host, thread.id, thread.name || thread.id, color(thread, index.status))}>
    {editing ? <NameField host={host} thread={thread} store={store} close={() => setEditing(false)} /> :
      <strong title="双击改名" onDoubleClick={() => setEditing(true)}>{thread.name || thread.id}</strong>}
    {thread.forkedFrom && <button title={'回到分叉点 · ' + (index.threads.get(thread.forkedFrom)?.name || thread.forkedFrom)}
      aria-label="回到分叉点" onClick={() => window.dispatchEvent(new CustomEvent('lumi-open', {
        detail: { host, thread: thread.forkedFrom, seq: thread.forkSeq ?? 0, newPane: true },
      }))}><GitFork size={14} /></button>}
    {thread.archived ? <button className="pane-restore" aria-label="恢复" title="恢复到会话列表"
      disabled={connection.state !== 'online'} onClick={() => store.archive(threadRef(index, thread), false)}>
      <ArchiveRestore size={14} /><span>已搞定</span>
    </button> : <span className="pane-status" data-icon={current.icon} title={current.text}><StatusIcon icon={current.icon} /><span>{current.text}</span></span>}
    <LiftButton item={threadRef(index, thread)} />
    <ContextUsage thread={thread} usage={usage} store={store} index={index} />
    <Relations index={index} thread={thread} store={store} />
    <button title="关闭" aria-label="关闭窗格" onClick={close}><X size={15} /></button>
  </div>
  {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}</>
}

function EditDialog({ cancel, confirm }: { cancel(): void, confirm(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current!.showModal() }, [])
  const title = '重新编辑这条消息？'
  return <dialog className="revision" ref={dialog} aria-label={title} onClose={cancel}>
    <strong>{title}</strong>
    <p>消息会放入新草稿。原会话归档后仍可从会话关系打开，工作区文件保持现状。</p>
    <div>
      <button autoFocus onClick={cancel}>取消</button>
      <button onClick={confirm}>放入草稿</button>
    </div>
  </dialog>
}

interface Context {
  store: IndexStore
  index: MachineIndex
  thread: Thread
  outcomes: Map<string, string>
  revise(seq: number): void
  locate: ThreadStore['locate']
  resolve(id: string, answer: Resolution, outcome: string): Promise<void>
}

function Chip({ part, ctx }: { part: Part, ctx: Context }) {
  const composing = useRef<HTMLElement | null>(null)
  if (part.kind === 'text') return part.text
  if (part.kind === 'image') return <ImageChip image={part} />
  const { index } = ctx
  const content = <ChipContent part={part} target={{ ...index, cwd: ctx.thread.cwd ?? '', store: ctx.store,
    thread: ctx.thread, instance: ctx.thread.instance, machine: index.connection.machine?.id ?? '' }} />
  if (part.kind === 'thread') return <button className="chip" data-kind="thread" draggable
    {...glance.on({ host: index.host, machine: index.connection.machine?.id, thread: part.id }, 'top')}
    onDragStart={e => dragThread(e.dataTransfer, ctx.store, index.host, part.id)}
    onPointerDown={e => {
      const el = e.currentTarget.ownerDocument.activeElement as HTMLElement | null
      composing.current = el?.matches('.cm-content') &&
        el.closest('.pane') === e.currentTarget.closest('.pane') ? el : null
    }}
    onClick={e => {
      const open = e.ctrlKey || e.metaKey
      // Keep native dragging and keyboard focus on the button. A quick
      // pointer preview can resume typing in the same pane immediately.
      if (!open && e.detail) composing.current?.focus({ preventScroll: true })
      composing.current = null
      window.dispatchEvent(new CustomEvent(open ? 'lumi-open' : 'lumi-float', {
        detail: { host: index.host, machine: index.connection.machine?.id, thread: part.id, newPane: true },
      }))
    }}>{content}</button>
  return <span className="chip" data-kind={part.kind} title={'path' in part && part.kind !== 'skill' ? part.path : undefined}>{content}</span>
}

const turnTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function MessageTime({ at, ms }: { at?: string, ms?: number }) {
  if (!at) return null
  const date = new Date(at)
  const duration = ms != null && ms >= 0 ? ' · 本轮耗时 ' + (ms / 1000).toFixed(1) + ' 秒' : ''
  return <time dateTime={at} title={date.toLocaleString() + duration}>{turnTime.format(date)}</time>
}

const RecordView = memo(function RecordView({ row, partial, ctx, reveal, toolSeq, hasFooter, previous }: {
  row: Row, partial?: string, ctx: Context, reveal?: string[], toolSeq?: number, hasFooter?: boolean, previous?: Row,
}) {
  const { thread, index, store } = ctx
  const segment = ctx.locate(row.seq)
  const inherited = segment.thread !== thread.id
  const seq = row.seq - segment.offset
  const offline = index.connection.state !== 'online'
  const busy = !thread.canRevise
  switch (row.kind) {
    case 'user': {
      const body = row.parts?.length ? row.parts.map((part, i) => <Chip key={i} part={part} ctx={ctx} />) : row.text
      return <div className="user-record">
        {row.steer && <div className="steer-label" title="在进行中的回合插话，不能单独编辑">
          <CornerUpRight size={13} />引导
        </div>}
        <UserMessage reveal={reveal}>{body}</UserMessage>
        <div className="user-actions" data-pending={row.pending || undefined}>
          {row.pending && (thread.state === 'failed'
            ? <button className="retry-input" disabled={offline} title="已保存原消息。重试时会先核对投递状态"
                onClick={() => store.send({ ...threadRef(index, thread), op: 'thread.retry', message: row.id })}>
                <RotateCw size={12} />重试投递
              </button>
            : <span role="status" title="消息已保存，等待客户端确认接收">
                <Clock3 size={12} />{offline ? '等待重连' : '等待确认'}
              </span>)}
          <MessageTime at={row.at} />
          {row.editable && !inherited && !thread.nativeAgent && <button
            title={busy ? '等当前任务结束后编辑' : '重新编辑'} aria-label="重新编辑"
            disabled={offline || busy} onClick={() => ctx.revise(seq)}>
            <PencilLine size={14} />
          </button>}
          {row.text && <CopyButton text={row.text} label={row.truncated ? '复制消息预览' : '复制消息'} />}
        </div>
      </div>
    }
    case 'sent':
    case 'agent': {
      const sent = row.kind === 'sent'
      const peer = sent ? row.to : row.message.from
      const target = sent ? {} : { message: row.message.replyTo, request: row.message.request }
      const contact = index.threads.get(peer)
      const harness = contact?.harness === 'claude' ? 'Claude' : contact?.harness === 'codex' ? 'Codex' : contact?.harness
      const accent = color(contact, index.status)
      return <div className="agent-message" style={{ borderColor: accent }}>
        <button style={{ color: accent }} title="打开会话，Shift + 单击用画中画打开"
          onClick={e => window.dispatchEvent(new CustomEvent(e.shiftKey ? 'lumi-float' : 'lumi-open', {
          detail: { host: index.host, machine: index.connection.machine?.id, thread: peer, newPane: e.ctrlKey || e.metaKey, ...target },
        }))}>{sent ? '发给' : '来自'} {contact?.name || peer}{harness && '（' + harness + '）'}<ArrowUpRight size={13} /></button>
        {sent ? row.text : row.message.text}
      </div>
    }
    case 'reasoning':
    case 'text': {
      const Content = row.kind === 'reasoning' ? Reasoning : Answer
      return <Content bridge={store.bridge} text={partial ?? row.text} writing={partial !== undefined}
        truncated={row.truncated} hasFooter={hasFooter} />
    }
    case 'tools': return <Tools tools={row.tools} cwd={thread.cwd} seq={toolSeq} terms={reveal} />
    case 'notice': return <div className="notice" title={row.text}>{row.text}</div>
    case 'turn': {
      return <div className={inherited ? 'past-turn' : 'turn'}>
        {row.outcome === 'interrupted' && <span>已打断</span>}
        {row.outcome === 'failed' && <span className="turn-failure">出错</span>}
        <div className="turn-actions">
          {previous?.kind === 'text' && !!previous.text &&
            <CopyButton text={previous.text} label={previous.truncated ? '复制回复预览' : '复制回复'} />}
          {!inherited && row.canFork && !thread.nativeAgent && <>
            <button className="fork-turn" title="从此处分叉" aria-label="从此处分叉"
              disabled={offline} onClick={() => void store.fork(threadRef(index, thread), seq)}>
              <GitFork size={14} />
            </button>
            <button className="side-turn" title="从此处侧聊" aria-label="从此处侧聊"
              disabled={offline} onClick={() => void store.fork(threadRef(index, thread), seq, 'side')}>
              <MessageSquarePlus size={14} />
            </button>
          </>}
          <MessageTime at={row.at} ms={row.ms} />
        </div>
        {inherited && seq === segment.length && <div className="inherited-turn">
          <button title="在来源会话中打开" onClick={() => openThread(index.host, segment.thread, true, { seq })}>
            <GitFork size={12} /><span>{index.threads.get(segment.thread)?.name || segment.thread}</span> · 继承至此
            <ArrowUpRight size={12} />
          </button>
        </div>}
      </div>
    }
    case 'request': {
      const id = thread.id + '/' + row.prompt.id
      const outcome = ctx.outcomes.get(id)
      const pending = thread.inbox?.some(item => item.request?.id === id)
      if (inherited || row.resolved || outcome || !pending && index.connection.state === 'online') {
        const { prompt, resolution } = row
        const answers = resolution?.answers
        const by = resolution?.by
        const result = !resolution ? outcome || (inherited && !row.resolved ? '分叉时未处理' : '已处理') : prompt.kind === 'question'
          ? by ? (index.threads.get(by)?.name || by) + ' 已回答' : '已回答'
          : resolution.allow ? '已允许' : '已拒绝'
        return <div className="notice decision-result" title={by}>
          {result} · {prompt.title}
          {prompt.kind === 'permission' && !resolution?.allow && resolution?.message &&
            <div>理由：{resolution.message}</div>}
          {prompt.kind === 'question' && answers && prompt.questions?.map(q =>
            <div key={q.id}>{q.text} → {answers[q.id]}</div>)}
        </div>
      }
      const responders = row.prompt.responders?.map(id => index.threads.get(id)?.name || id).join('、')
      const resolve = (answer: Resolution, result: string) => ctx.resolve(id, answer, result)
      return row.prompt.truncated
        ? <PendingRequest key={id} bridge={store.bridge} host={index.host} request={id} kind={row.prompt.kind} responders={responders} resolve={resolve} />
        : <RequestCard prompt={row.prompt} responders={responders} resolve={resolve} />
    }
  }
})

// The transcript paints every streaming frame. These buttons only change
// when the reader crosses a message or the available history changes.
const PromptSteps = memo(function PromptSteps({ stops, earlier, later, scrolled, jump, cancelScroll }: {
  stops: ReturnType<typeof promptStops>
  earlier: boolean
  later: boolean
  scrolled: boolean
  jump: ThreadStore['jumpUser']
  cancelScroll(): void
}) {
  const previous = !!stops.previous || earlier
  function step(mode: 'previous' | 'next') {
    cancelScroll()
    void jump(mode, stops[mode])
  }
  return <div className="prompt-steps" role="group" aria-label="用户消息导航">
    <button aria-label="上一条用户消息" title={!previous && scrolled ? '跳到对话顶部' : '上一条用户消息'}
      disabled={!previous && !scrolled} onClick={() => step('previous')}>
      <ChevronUp size={16} />
    </button>
    <button aria-label="下一条用户消息" title="下一条用户消息" disabled={!stops.next && !later} onClick={() => step('next')}>
      <ChevronDown size={16} />
    </button>
  </div>
})

function Conversation({ history, data, ctx, remember, terms, focused: active, compact }: {
  focused: boolean
  compact?: boolean
  terms?: string[]
  remember(anchor?: Anchor): void
  history: ThreadStore, data: ReturnType<ThreadStore['getSnapshot']>, ctx: Context
}) {
  const box = useRef<HTMLDivElement>(null)
  const top = useRef(0)
  const { rows, streams, position, historical } = data
  const [away, setAway] = useState(historical || !!position.id || !!position.top)
  const [released, setReleased] = useState<typeof position>()
  const selected = position.prompt && position !== released ? position.id : undefined
  function releasePrompt() {
    history.cancelUserJump()
    if (selected) setReleased(position)
  }
  const left = useRef(away)
  const first = useRef(data.first)
  useLayoutEffect(() => { first.current = data.first }, [data.first])
  // While reading, anchor at the start except on the commit that prepends
  // a page. End anchoring preserves the visible key across the insertion.
  const reading = away && first.current === data.first
  const sizes = useSizes()
  const tail = rows.at(-1)
  // The normal turn footer already has room on its right. Keep approval
  // controls, pending sends and the last line of a streaming reply clear.
  const footer = tail?.kind === 'turn' && ctx.locate(tail.seq).thread === ctx.thread.id
  const v = useVirtualizer({
    count: rows.length, getScrollElement: () => box.current,
    paddingStart: compact ? 8 : 12, paddingEnd: !tail ? 0 : footer || compact ? 12 : 44,
    getItemKey: useCallback(i => rows[i].id, [rows]),
    // Start a live snapshot at the tail. Mounting the first screen of rows
    // just to scroll past it wastes a full Markdown render and measurement.
    initialOffset: v => historical || position.id || position.top ? 0 : v.getTotalSize(),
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
  const mark = useMemo(() => new ReadingMark(), [])
  useReadingAnchor(v, !away && !historical, mark.offset)
  function setReading(value: boolean) {
    if (!value) mark.clear()
    left.current = value
    setAway(value)
  }
  function rememberTop(el: HTMLElement) {
    top.current = el.scrollTop
    const item = left.current && v.getVirtualItemForOffset(el.scrollTop)
    if (!item) return remember()
    mark.track(el, v.elementsCache.get(item.key), el.scrollTop - item.start)
    const row = history.getSnapshot().rows[item.index]
    if (row.kind === 'user' && row.pending) return remember()
    remember({ id: row.id, seq: row.seq, offset: el.scrollTop - item.start })
  }
  const last = useRef<typeof position>(undefined)
  useLayoutEffect(() => {
    if (!rows.length || last.current === position) return
    mark.clear()
    last.current = position
    const el = box.current!
    if (position.top) {
      setReading(true)
      el.ariaBusy = 'false'
      v.scrollToOffset(0)
      rememberTop(el)
      return
    }
    const index = rows.findIndex(row => row.id === position.id)
    if (index < 0 || index === rows.length - 1 && position.offset === undefined && !position.terms) {
      setReading(historical)
      el.ariaBusy = 'false'
      v.scrollToEnd()
      return
    }
    setReading(true)
    el.ariaBusy = 'true'
    const go = (align: 'center' | 'start') => v.scrollToIndex(index, {
      align,
      onSettled(reached) {
        if (last.current !== position || box.current !== el) return
        // Centred, a request taller than the view would hide its beginning.
        if (align === 'center' && reached && position.request && v.elementsCache.get(position.id!)!.clientHeight > el.clientHeight) return go('start')
        if (reached && position.terms) revealMatch(el)
        el.ariaBusy = 'false'
        if (!position.prompt && !historical && atEnd(el)) setReading(false)
        // A single user scroll can cancel the command before this callback
        // runs. Its offset differs from the last write in scrollToFn.
        if (reached || el.scrollTop !== top.current) rememberTop(el)
      },
    })
    go(position.offset === undefined ? 'center' : 'start')
  }, [v, position, rows, historical])
  useLayoutEffect(() => {
    // TanStack refreshes options each render and rechecks the scrollToIndex
    // target as rows mount. Skip pixels only once we know the actual height.
    if (box.current?.ariaBusy !== 'true' || !position.id || position.offset === undefined) return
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
  const y = v.scrollOffset ?? 0
  const head = follow ? undefined : v.getVirtualItemForOffset(y + 1)
  const cursor = head?.index ?? rows.length
  const clipped = !!head && y - head.start > 8
  const stops = useMemo(() => promptStops(rows, cursor, selected, clipped), [rows, cursor, selected, clipped])
  const canStep = data.first > 1 || historical || v.getTotalSize() > (v.scrollRect?.height ?? Infinity) + .5
  const lastReply = data.ready && ctx.thread.replyAt && visible.find(item => {
    const row = rows[item.index]
    return row.kind === 'text' && row.at === ctx.thread.replyAt
  })
  useRead(ctx.store.library, ctx.index, ctx.thread, box, active, lastReply ? rows[lastReply.index].id : undefined)
  // Following ends at a pending request. One taller than the view is shown
  // from its beginning, until the reader moves on.
  const passed = useRef<string>(undefined), held = useRef(false)
  function beginning(el: HTMLElement) {
    const row = history.getSnapshot().rows.at(-1)
    if (left.current || row?.kind !== 'request' || row.id === passed.current) return
    const card = v.elementsCache.get(row.id)
    if (!card?.querySelector('.decision')) return
    const y = el.scrollTop + card.getBoundingClientRect().top - el.getBoundingClientRect().top
    return y < el.scrollHeight - el.clientHeight ? y : undefined
  }
  function pass(el: HTMLElement) {
    if (beginning(el) === undefined) return false
    passed.current = history.getSnapshot().rows.at(-1)!.id
    return true
  }
  function stick() {
    const el = box.current
    if (!el || left.current) return
    const start = beginning(el), waiting = held.current
    held.current = start !== undefined
    if (start === undefined ? atEnd(el) : Math.abs(start - el.scrollTop) < 1) return
    // Scrolled there by a press or the focus. The event comes a frame later.
    if (start !== undefined && waiting && el.scrollTop !== top.current) return
    v.cancelScroll()
    el.scrollTop = start ?? el.scrollHeight
    top.current = el.scrollTop
  }
  function leave(el: HTMLElement) {
    v.cancelScroll()
    pass(el)
    if (el.scrollHeight <= el.clientHeight) return
    setReading(true)
  }
  function latest() {
    releasePrompt()
    pass(box.current!)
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
    const el = box.current!
    const observer = new ResizeObserver(entries => {
      if (entries.some(entry => entry.target === el)) {
        el.querySelectorAll('.user-message .fold-body').forEach(fold => measurePrompt(fold, el))
      }
      if (follow) stick()
      else if (!historical && el.clientHeight > 0 && el.scrollHeight <= el.clientHeight && !position.id) setReading(false)
      if (!follow && el.ariaBusy !== 'true') {
        const row = mark.rewrappedRow
        if (row) {
          const offset = mark.offset(row)
          if (offset !== undefined) restoreReading(v, v.indexFromElement(row), offset)
        }
      }
      // Seeking can cancel an earlier page load. Recheck the actual
      // viewport after navigation even when there was no scroll event.
      if (!historical && el.clientHeight > 0 && el.scrollHeight <= el.clientHeight) void history.older()
      if (historical && el.scrollHeight - el.clientHeight - el.scrollTop < 240) void history.newer()
    })
    observer.observe(el)
    observer.observe(el.firstElementChild!)
    return () => observer.disconnect()
  }, [follow, historical, history, data.first, position, mark, v])

  return <div className="conversation">
    <div className="transcript" ref={box} role="region" aria-label="对话" tabIndex={0}
      data-first={data.first} onScroll={e => {
        const el = e.currentTarget
        const positioning = el.ariaBusy === 'true'
        const moved = !positioning && Math.abs(top.current - el.scrollTop) * viewOf(el).devicePixelRatio > .5
        if (moved) releasePrompt()
        const passing = moved && pass(el)
        if (!historical && !positioning && (!selected || moved) && atEnd(el)) setReading(false)
        // A zoom rescales the scroll offset to the nearest device pixel
        // before ResizeObserver can pin the new bottom. Ignore that fraction
        // while still honoring a real one-pixel scroll away from the end.
        else if (passing || (top.current - el.scrollTop) * viewOf(el).devicePixelRatio > .5) setReading(true)
        if (!positioning) rememberTop(el)
        if (el.scrollTop < 240) history.older()
        if (historical && el.scrollHeight - el.clientHeight - el.scrollTop < 240) history.newer()
      }}
      onWheel={e => {
        if (e.defaultPrevented || !e.deltaY || e.ctrlKey) return
        for (let node = e.target as Element; node !== e.currentTarget; node = node.parentElement!) {
          if (node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) return
        }
        releasePrompt()
        if (e.deltaY < 0 || beginning(e.currentTarget) !== undefined) leave(e.currentTarget)
        else if (!historical && atEnd(e.currentTarget)) setReading(false)
      }}
      onKeyDown={e => {
        if (e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) releasePrompt()
        if (e.key === 'End') {
          e.preventDefault()
          latest()
        } else if (e.key === 'Home') {
          // Measuring unseen rows can interrupt Chromium's animated Home scroll.
          e.preventDefault()
          leave(e.currentTarget)
          e.currentTarget.scrollTop = 0
        } else if (['ArrowUp', 'PageUp'].includes(e.key) ||
          ['ArrowDown', 'PageDown', ' '].includes(e.key) && beginning(e.currentTarget) !== undefined) leave(e.currentTarget)
      }}
      onClickCapture={e => {
        if ((e.target as Element).closest('button[aria-expanded=false], .output-gap')) {
          v.cancelScroll()
          setReading(true)
          // Give the virtualizer a measurement cycle before resuming follow.
          // Inspecting an entry that already fits is not a scroll away.
          const el = e.currentTarget
          requestAnimationFrame(() => {
            if (box.current === el && !historical && el.scrollHeight <= el.clientHeight) setReading(false)
          })
        }
      }}
      onPointerDownCapture={e => {
        // The enclosing pane takes focus in the capture phase. Stop following
        // in the same commit, before it can scroll the pressed control away.
        v.cancelScroll()
        history.cancelUserJump()
        const el = e.currentTarget
        // The start of a request doesn't move while it's being answered.
        if (!atEnd(el) && beginning(el) === undefined) setReading(true)
      }}>
      <div className="timeline" style={{ height: v.getTotalSize() }}>
        {visible.map(item => {
          const row = rows[item.index]
          // The buttons of a request stick to the edge of the view, which takes
          // no notice of transforms.
          const place = row.kind === 'request' ? { top: item.start } : { transform: 'translateY(' + item.start + 'px)' }
          return <div className="record" key={item.key} data-id={row.id} data-record={row.kind}
            data-prompt-target={selected === row.id || undefined} data-index={item.index} ref={v.measureElement} style={place}>
            <RecordKey value={row.id}>
              <RecordView row={row} ctx={ctx}
                previous={row.kind === 'turn' ? rows[item.index - 1] : undefined}
                hasFooter={row.kind === 'text' && rows[item.index + 1]?.kind === 'turn'}
                toolSeq={position.id === row.id ? position.toolSeq : undefined}
                reveal={position.id === row.id ? position.terms : undefined}
                partial={'streaming' in row && row.streaming !== undefined ? streams.get(row.streaming) : undefined} />
            </RecordKey>
          </div>
        })}
      </div>
    </div>
    <div className="transcript-nav">
      {(historical || away) && <button className="latest" onClick={latest}>
        <ArrowDown size={14} />回到最新
      </button>}
      {canStep && <PromptSteps stops={stops} earlier={data.first > 1} later={data.laterPrompts}
        scrolled={y > .5} jump={history.jumpUser} cancelScroll={v.cancelScroll} />}
    </div>
  </div>
}

export function Pane({ host, threadId, store, focused, target, autoFocus, close, anchor, remember, compact, bar }: Props) {
  const index = useSyncExternalStore(store.subscribe, () => store.getSnapshot().find(m => m.host === host)!)
  const thread = index.threads.get(threadId)
  const saved = useRef(anchor)
  const history = useMemo(() => threadStore(store.bridge, host, threadId, fail, () => saved.current,
    store.getSnapshot().find(m => m.host === host)?.threads), [store, host, threadId])
  const data = useSyncExternalStore(history.subscribe, history.getSnapshot)
  const [revision, setRevision] = useState<{ target: ThreadRef, seq: number }>()
  const [outcomes, setOutcomes] = useState(new Map<string, string>())
  const ctx = useMemo((): Context => ({
    index, thread: thread!, store, outcomes, locate: history.locate,
    revise(seq) { if (thread) setRevision({ target: threadRef(index, thread), seq }) },
    async resolve(request, resolution, outcome) {
      try {
        await store.bridge.command(host, 'request.resolve', { request, resolution })
        setOutcomes(prev => new Map(prev).set(request, outcome))
      } catch (e) { fail(e as Error) }
    },
  }), [index, thread, store, host, outcomes, history])
  const [found, setFound] = useState<Target>()
  useEffect(() => setFound(undefined), [target])
  const goal = found ?? target
  useEffect(() => {
    if (data.ready && !data.restoring && goal) void history.navigate(goal)
  }, [goal, data.ready, data.restoring, history])
  if (!thread) return null
  return <>
    {bar ?? <Header {...ctx} close={close} usage={data.usage} />}
    <div className="find-anchor"><FindBar bridge={store.bridge} host={host} thread={threadId} focused={focused} go={setFound} /></div>
    {data.restoring ? <div className="conversation" /> :
      <Conversation key={data.epoch} focused={focused} compact={compact} data={data} history={history} ctx={ctx} terms={goal?.terms} remember={value => {
        saved.current = value
        remember(value)
      }} />}
    {revision !== undefined && <EditDialog cancel={() => setRevision(undefined)} confirm={() => {
      setRevision(undefined)
      void store.fork(revision.target, revision.seq, 'edit')
    }} />}
    {!thread.nativeAgent && <ChildApprovals thread={threadId} index={index} store={store} resolve={ctx.resolve} />}
    {thread.nativeAgent
      ? <div className="native-footer">原生子代理 · 只读
        {thread.parent && <button onClick={() => openThread(host, thread.parent!)}>回到父会话<ArrowUpRight size={13} /></button>}
      </div>
      : <Composer store={store} host={host} thread={thread} autoFocus={autoFocus} />}
  </>
}
