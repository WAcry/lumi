import { useMemo } from 'react'
import { Bell, LoaderCircle } from 'lucide-react'
import MarkdownIt from 'markdown-it'
import type { Summary } from '../../shared/messages'
import { attentionText, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { usePreview } from './usePreview'
import './preview.css'

// Render only the bounded excerpt, without media, navigation or the
// transcript's highlighter and interactive controls.
const md = new MarkdownIt({ html: false }).disable(['image', 'link', 'autolink'])

// The latest exchange, enough to recognise a conversation or judge where it
// stands. The sidebar, the map and search all show this same digest.
export function Digest({ store, index, thread }: { store: IndexStore, index: MachineIndex, thread: Summary }) {
  const { user, assistant, activity, error, loading } = usePreview(store, index, thread)
  const body = useMemo(() => assistant && md.render(assistant), [assistant])
  const pending = thread.inbox?.find(item => item.request) ?? thread.inbox?.[0]
  const running = thread.state === 'running' && !pending
  return <div className="digest" aria-busy={!!loading}>
    {user && <div className="digest-user">{user}</div>}
    {body && <div className="digest-reply" dangerouslySetInnerHTML={{ __html: body }} />}
    {pending ? <div className="digest-step" data-tone="attention"><Bell size={13} />
      <span>{attentionText(pending)}{pending.request && ' · ' + pending.request.title}</span></div>
      : (running || activity) && <div className="digest-step">
        {running && <LoaderCircle size={13} className="spin" />}<span>{activity || '正在思考'}</span></div>}
    {!user && !body && !activity && !pending && !running && <div className="digest-empty">
      {error || (loading ? '' : thread.forkedFrom ? '分叉后还没有新消息' : '还没有消息')}</div>}
  </div>
}
