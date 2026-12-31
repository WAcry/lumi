import { useEffect, useState } from 'react'
import { ArrowUpRight, ChevronDown, ShieldQuestion } from 'lucide-react'
import { related, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Prompt, Resolution } from '../threadStore'
import { openThread } from './Relations'
import { RequestCard } from './RequestCard'

type Resolve = (request: string, answer: Resolution, outcome: string) => Promise<void>

// The inbox is a compact preview. Fetch the actual request before showing
// the user any action, including when a grandchild needs approval.
function Approval({ store, host, thread, request, resolve }: {
  store: IndexStore, host: string, thread: string, request: string, resolve: Resolve
}) {
  const [prompt, setPrompt] = useState<Prompt>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    type Page = { events: { kind: string, request?: Prompt }[] }
    store.bridge.command<Page>(host, 'thread.around', { thread, request, limit: 1 }).then(page => {
      if (!active) return
      const event = page.events[0]
      if (event?.kind !== 'request' || event.request?.kind !== 'permission' ||
        thread + '/' + event.request.id !== request) return setError('审批已结束')
      setPrompt(event.request)
    }, (e: Error) => { if (active) setError(e.message) })
    return () => { active = false }
  }, [store, host, thread, request])
  return prompt ? <RequestCard prompt={prompt} resolve={(answer, result) => resolve(request, answer, result)} />
    : <div className="notice">{error || '读取审批内容…'}</div>
}

export function ChildApprovals({ thread, index, store, resolve }: {
  thread: string, index: MachineIndex, store: IndexStore, resolve: Resolve
}) {
  const [expanded, setExpanded] = useState('')
  if (index.connection.state !== 'online') return null
  const approvals = []
  const parents = [thread]
  for (const parent of parents) {
    for (const child of related(index, parent)) {
      if (child.parent !== parent || child.nativeAgent) continue
      parents.push(child.id)
      for (const { request } of child.inbox ?? []) {
        if (request?.kind === 'permission') approvals.push({ child, request })
      }
    }
  }
  if (!approvals.length) return null
  return <div className="child-approvals" aria-label="子线程审批">
    {approvals.map(({ child, request }) => <div key={request.id}>
      <div className="approval-bar">
        <button aria-expanded={expanded === request.id} onClick={() => setExpanded(v => v === request.id ? '' : request.id)}>
          <ShieldQuestion size={15} /><b>{child.name || child.id}</b>
          <span>{request.title}</span><ChevronDown size={14} />
        </button>
        <button title="并排打开" aria-label={'并排打开 ' + child.name}
          onClick={() => openThread(index.host, child.id, true, { request: request.id })}><ArrowUpRight size={15} /></button>
      </div>
      {expanded === request.id && <Approval host={index.host} thread={child.id}
        request={request.id} store={store} resolve={resolve} />}
    </div>)}
  </div>
}
