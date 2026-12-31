import { useState } from 'react'
import { ArrowUpRight, ChevronDown, ShieldQuestion } from 'lucide-react'
import { related, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Resolution } from '../threadStore'
import { openThread } from './Relations'
import { PendingRequest } from './RequestCard'

type Resolve = (request: string, answer: Resolution, outcome: string) => Promise<void>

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
      {expanded === request.id && <PendingRequest bridge={store.bridge} host={index.host}
        request={request.id} kind="permission" resolve={(answer, result) => resolve(request.id, answer, result)} />}
    </div>)}
  </div>
}
