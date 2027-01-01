import { memo, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, Bell, Bot, Columns2, GitFork, LoaderCircle, MessageCircle, Minus, PencilLine, PictureInPicture2, type LucideIcon } from 'lucide-react'
import type { Attention, Summary } from '../../shared/messages'
import { color, harnessName, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { threadModelLabel } from '../models'
import { RequestCard } from '../pane/RequestCard'
import { Digest } from '../preview/Digest'
import { glance } from '../preview/hover'
import { StatusIcon } from '../StatusIcon'
import type { Prompt, Resolution } from '../threadStore'
import { role } from './layout'

// A delegated task is the usual case and needs no mark.
const marks: Partial<Record<ReturnType<typeof role>, LucideIcon>> = {
  原生子代理: Bot, 分支: GitFork, 侧聊: MessageCircle, 修订版本: PencilLine,
}

// A request is answered here only next to its whole text. The card opens the
// conversation for a longer one, or one that goes to another agent.
function Ask({ store, index, item }: { store: IndexStore, index: MachineIndex, item: Attention }) {
  const prompt = item.request as Prompt
  const box = useRef<HTMLDivElement>(null)
  const [fits, setFits] = useState(!item.truncated && !prompt.truncated && !prompt.responders?.length)
  useLayoutEffect(() => {
    const el = box.current!
    if (el.scrollHeight > el.clientHeight) setFits(false)
  }, [])
  async function resolve(resolution: Resolution) {
    box.current?.closest<HTMLElement>('[role=treeitem]')?.focus({ preventScroll: true })
    try {
      await store.bridge.command(index.host, 'request.resolve', { request: prompt.id, resolution },
        { machine: index.connection.machine!.id })
      // Keep the buttons disabled until the index drops the request.
      await new Promise(() => {})
    } catch (e) {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: (e as Error).message }))
    }
  }
  return <div className="map-ask" ref={box}>
    {fits ? <RequestCard prompt={prompt} resolve={resolve} /> : <div className="decision">
      {prompt.questions?.length ? prompt.questions.map(q => <p key={q.id}>{q.text}</p>)
        : <><strong>{prompt.title}</strong><div className="detail">{prompt.detail}</div></>}
    </div>}
  </div>
}

interface Props {
  store: IndexStore
  index: MachineIndex
  thread: Summary
  x: number
  y: number
  level: number
  icon: string
  state: string
  current: boolean
  selected: boolean
  compact: boolean
  // The number of conversations folded into this one, and the most urgent
  // state among them. Undefined without any children.
  folded?: number
  // Some of its children are on show.
  open: boolean
  urgent?: 'waiting' | 'running'
  beside: string
}

export const Card = memo(function Card({ store, index, thread: t, x, y, level, icon, state, current, selected, compact, folded, open, urgent, beside }: Props) {
  const name = t.name || t.id
  const kind = role(t), Mark = marks[kind]
  const item = index.connection.state === 'online' ? t.inbox?.find(item => item.request) : undefined
  return <div className="map-card" role="treeitem" aria-label={name} aria-description={[kind, state].filter(Boolean).join(' · ')}
    aria-level={level} aria-expanded={folded === undefined ? undefined : open} aria-selected={selected} aria-current={current || undefined} tabIndex={selected ? 0 : -1}
    data-thread={t.id} data-icon={icon} data-waiting={!!item || undefined} data-archived={t.archived || undefined}
    style={{ left: x, top: y, '--accent': color(t, index.status) } as React.CSSProperties}
    {...compact && glance.on({ host: index.host, machine: index.connection.machine?.id, thread: t.id })}>
    <div className="map-title" title={[kind, threadModelLabel(t, harnessName(t.harness)), state].filter(Boolean).join(' · ')}>
      <StatusIcon icon={icon} /><bdi>{name}</bdi>
      {Mark && <Mark className="map-mark" size={12} />}
      {state && <small>{state}</small>}
    </div>
    {!compact && <>
      <div className="map-body">
        {item ? <Ask key={item.request!.id} store={store} index={index} item={item} /> : <Digest store={store} index={index} thread={t} />}
      </div>
      <div className="map-actions">
        <button tabIndex={-1} data-act="float" aria-label={'画中画 ' + name} title="画中画 · Shift + 点击"><PictureInPicture2 size={14} /></button>
        <button tabIndex={-1} data-act="beside" aria-label={beside + ' ' + name} title={beside}><Columns2 size={14} /></button>
        <button tabIndex={-1} data-act="open" aria-label={'打开 ' + name} title="打开"><ArrowUpRight size={15} /></button>
      </div>
    </>}
    {folded !== undefined && <button className="map-fold" tabIndex={-1} data-act="fold" data-urgent={urgent}
      aria-label={(folded ? '展开 ' + folded + ' 个会话 ' : '折叠 ') + name} title={folded ? '展开 ' + folded + ' 个会话 · 空格' : '折叠 · 空格'}>
      {folded ? <span>{urgent === 'waiting' ? <Bell size={11} /> : urgent && <LoaderCircle size={11} className="spin" />}{folded}</span> : <span><Minus size={12} /></span>}
    </button>}
  </div>
}, (a, b) => {
  // The index is a new object for every change on the machine. Only this
  // conversation and the connection matter to its card.
  for (const key of Object.keys(b) as (keyof Props)[]) {
    if (key === 'index' ? a.index.host !== b.index.host || a.index.connection !== b.index.connection || a.index.status !== b.index.status
      : a[key] !== b[key]) return false
  }
  return true
})
