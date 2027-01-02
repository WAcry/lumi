import type { CSSProperties } from 'react'
import { Bell, Check, ChevronRight, CircleAlert, CirclePause, CornerDownRight, GitFork, LoaderCircle, MessageCircleQuestion, PencilLine, ShieldQuestion } from 'lucide-react'
import { age, attentionText, color, status } from '../../shared/sidebar'
import type { Row } from '../../shared/catalog'
import type { Attention } from '../../shared/messages'
import type { IndexStore } from '../indexStore'
import { threadModelLabel } from '../models'
import { StatusIcon } from '../StatusIcon'

interface Props {
  row: Row
  store: IndexStore
  now: number
  // Fold or unfold its forks.
  family(): void
}

// What kind of answer it takes.
function Ask({ item: { request, title } }: { item: Attention }) {
  if (request) return request.kind === 'question' ? <MessageCircleQuestion size={14} /> : <ShieldQuestion size={14} />
  return title.startsWith('failed:') ? <CircleAlert size={14} /> : title.startsWith('paused:') ? <CirclePause size={14} /> : <Bell size={14} />
}

// State on the left, time on the right. Each has a column of its own, so one
// look down the edge tells what is new, at work or waiting.
export function ThreadRow({ row, now, store, family }: Props) {
  const { label, attention, lead, gone } = row
  const { index, thread: t, children: { running = 0, waiting = 0 } = {} } = row.item!
  const { host, connection } = index
  const q = attention?.request
  const approval = q?.kind === 'permission'
  const { text, icon } = connection.state === 'online' ? status(t, now, row.item!.unread || row.unread) : { text: '状态未知', icon: '' }
  const title = attention && [label, host || '本机', t.cwd, threadModelLabel(t), text,
    lead && '来自 ' + lead, q?.title || attention?.title || t.status, q?.detail].filter(Boolean).join('\n')
  const remote = host && <small className="remote-label" title={host}>{host}</small>
  if (attention) {
    const failed = attention.title.startsWith('failed:')
    // Only offer inline approval when the complete request fits in the preview.
    return <>
      <span className="mark" data-icon={failed ? 'error' : 'attention'}>{gone ? <Check size={14} /> : <Ask item={attention} />}</span>
      <span className="name" title={title}>{label}</span>
      {gone ? <span className="age">{gone}</span>
        : !approval && <span className="age">{age({ activity: q?.at ?? t.activity }, now)}</span>}
      <span className="what" title={title} data-tone={failed ? 'error' : undefined}>{remote}<span>{approval ? q.title : !t.inbox?.length ? attention.title : attentionText(attention)}</span>
        {lead && <small><CornerDownRight size={10} /><span>{lead}</span></small>}</span>
      {/* Approving doesn't take the keyboard from the box the user is writing in. */}
      {approval && !gone && <span className="actions" onMouseDown={e => e.preventDefault()}>
        {attention.truncated ? <span>查看详情</span> : [false, true].map(allow =>
          <button key={String(allow)} className={allow ? 'allow' : ''}
            onClick={e => {
              e.stopPropagation()
              store.send({ host, machine: connection.machine?.id, op: 'request.resolve', request: q.id, allow })
            }}>{allow ? '允许' : '拒绝'}</button>)}
      </span>}
    </>
  }
  if (gone) return <><span className="mark"><Check size={13} /></span><span className="name">{label}</span><span className="status">{gone}</span></>
  const quiet = !icon || icon === 'unread'
  const draft = store.library.getSnapshot().threadDrafts.has(row.item!.key)
  const children = [waiting && waiting + ' 个子会话等你处理', running && running + ' 个子会话运行中'].filter(Boolean).join('，')
  return <>
    {row.expanded !== undefined && <button className="family-toggle" tabIndex={-1} title={row.count + ' 个分叉'}
      aria-label={(row.expanded ? '折叠' : '展开') + '分叉'} onClick={e => {
        e.stopPropagation()
        family()
      }}><ChevronRight size={10} strokeWidth={2.4} /></button>}
    <span className="mark" data-icon={icon} title={quiet ? undefined : text} aria-label={quiet ? undefined : text}
      style={{ '--accent': color(t, index.status) } as CSSProperties}>
      <StatusIcon icon={icon} rest={row.level === 3 && <GitFork className="fork-mark" size={12} />} />
    </span>
    <span className="name">{label}</span>
    {remote}
    {children && <span className="children" title={children} aria-label={children}>
      {waiting > 0 && <span data-icon="attention"><Bell size={12} />{waiting}</span>}
      {running > 0 && <span><LoaderCircle size={12} className="spin" />{running}</span>}
    </span>}
    {row.parent !== 'snoozed' && <span className="status">
      {draft && <PencilLine size={12} aria-label="有未发送的草稿" />}
      {/* Since the turn ended, or for as long as it has been going. */}
      <span>{quiet ? text : age({ activity: t.turnAt ?? t.activity }, now)}</span>
    </span>}
  </>
}
