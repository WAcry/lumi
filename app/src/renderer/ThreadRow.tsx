import { Bell, CircleAlert, CircleDashed, CirclePause, CircleSmall, LoaderCircle } from 'lucide-react'
import { attentionText, status, type Row } from '../shared/sidebar'
import type { Appearance } from '../shared/messages'
import type { IndexStore } from './indexStore'

const icons = {
  attention: Bell, error: CircleAlert, running: LoaderCircle,
  interrupted: CirclePause, starting: CircleDashed, unread: CircleSmall,
}

interface Props {
  row: Row
  appearance: Appearance
  store: IndexStore
  now: number
}

export function ThreadRow({ row, appearance, now, store }: Props) {
  const { label, attention } = row
  const { host, connection } = row.index!
  const t = row.thread!
  const q = attention?.request
  const approval = q && (q.kind === 'permission' || q.kind === 'trust')
  const color = t.color || (!host && t.instance && appearance.colors[t.instance])
    || appearance.colors[t.harness] || appearance.accent
  const { text, icon } = connection.state === 'online' ? status(t, now) : { text: '状态未知', icon: '' }
  const Icon = icons[icon as keyof typeof icons]
  const model = t.settings?.model || t.effective?.model || t.model
  const effort = t.settings?.effort || t.effective?.effort
  const title = [label, host || '本机', [model, effort].filter(Boolean).join(' · '),
    q?.title || attention?.title || t.status, q?.detail]
    .filter(Boolean).join('\n')
  return <>
    <span className="dot" style={{ backgroundColor: color }} title={t.instance || t.harness} />
    <span className="name" title={title}>{label}</span>
    {!!row.count && <span className="badge">{row.count}</span>}
    <span className="status" title={title} data-icon={icon}>
      {!attention && Icon && <Icon size={13} />}
      <span>{attention ? (approval ? q.title : attentionText(attention)) : text}</span>
    </span>
    {approval && <span className="actions" title={title}>
      {[false, true].map(allow =>
        <button key={String(allow)} className={allow ? 'allow' : ''} title={title}
          onClick={e => {
            e.stopPropagation()
            store.send({ host, op: 'request.resolve', request: q.id, allow })
          }}>{allow ? '允许' : '拒绝'}</button>)}
    </span>}
  </>
}
