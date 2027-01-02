import { Bell, Check, CircleAlert, CircleDashed, CirclePause, CornerDownRight, LoaderCircle, PencilLine } from 'lucide-react'
import { age, color, instanceName, attentionText, status } from '../../shared/sidebar'
import type { Project, Row } from '../../shared/catalog'
import type { IndexStore } from '../indexStore'
import { threadModelLabel } from '../models'

const icons = {
  attention: Bell, error: CircleAlert, running: LoaderCircle,
  interrupted: CirclePause, starting: CircleDashed,
}

interface Props {
  row: Row
  project?: Project
  store: IndexStore
  now: number
}

export function ThreadRow({ row, now, store, project }: Props) {
  const { label, attention, lead, gone } = row
  const { index, thread: t } = row.item!
  const { host, connection } = index
  const q = attention?.request
  const approval = q?.kind === 'permission'
  const { text, icon } = connection.state === 'online' ? status(t, now, row.item!.unread) : { text: '状态未知', icon: '' }
  const Icon = icons[icon as keyof typeof icons]
  const draft = store.library.getSnapshot().threadDrafts.has(row.item!.key)
  const title = attention && [label, host || '本机', t.cwd, threadModelLabel(t), text,
    lead && '来自 ' + lead, q?.title || attention?.title || t.status, q?.detail].filter(Boolean).join('\n')
  const dot = <span className="dot" style={{ backgroundColor: color(t, index.status) }} title={instanceName(t.instance, index.status)} />
  const remote = host && <small className="remote-label" title={host}>{host}</small>
  if (attention) {
    // Only offer inline approval when the complete request fits in the preview.
    return <>
      {dot}
      <span className="name" title={title}>{label}</span>
      {gone ? <span className="age"><Check size={13} aria-label={gone} /></span>
        : !approval && <span className="age">{age({ activity: q?.at ?? t.activity }, now)}</span>}
      <span className="what" title={title} data-tone={attention.title.startsWith('failed:') ? 'error' : undefined}>{remote}<span>{approval ? q.title : !t.inbox?.length ? attention.title : attentionText(attention)}</span>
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
  if (gone) return <>{dot}<span className="name">{label}</span><span className="status"><Check size={13} />{gone}</span></>
  const quiet = !icon || icon === 'unread'
  const { running = 0, waiting = 0 } = row.item!.children ?? {}
  const children = [waiting && waiting + ' 个子会话等你处理', running && running + ' 个子会话运行中'].filter(Boolean).join('，')
  const location = project && quiet && t.status === 'idle' ? project.detail || project.name : ''
  return <>
    {dot}
    <span className="name">{label}</span>
    {remote}
    {!!row.count && <span className="branch-count" title={row.count + ' 个分叉'}>{row.count}</span>}
    {children && <span className="children" title={children} aria-label={children}>
      {waiting > 0 && <span data-icon="attention"><Bell size={12} />{waiting}</span>}
      {running > 0 && <span><LoaderCircle size={12} className="spin" />{running}</span>}
    </span>}
    {row.parent !== 'snoozed' && !(children && !icon && !draft) && <span className="status" title={quiet ? undefined : text} data-icon={icon}>
      {Icon ? <Icon size={13} aria-label={quiet ? undefined : text} /> : draft && <PencilLine size={12} aria-label="有未发送的草稿" />}
      {quiet && !children && <span className={location ? 'project-label' : undefined}>{location || text}</span>}
    </span>}
  </>
}
