import { useState } from 'react'
import { ArchiveRestore } from 'lucide-react'
import { age, color, folderName, threadRef, type MachineIndex, type ThreadRef } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { WindowedOptions } from './MessageList'
import type { ArchivedEntry, Entry } from './search'

interface Props {
  entries: ArchivedEntry[]
  machines: MachineIndex[]
  store: IndexStore
  now: number
  query: string
  mac: boolean
  active: number
  move(i: number): void
  scroll(): void
  open(entry: Pick<Entry, 'index' | 'thread'>, right: boolean): void
}

export function ArchiveResults({ entries, machines, store, now, query, mac, active, move, scroll, open }: Props) {
  const [restored, setRestored] = useState<ThreadRef>()
  const source = restored && machines.find(m => m.host === restored.host && m.connection.machine?.id === restored.machine)
  const thread = restored && source?.threads.get(restored.thread)
  const ready = source && thread && !thread.archived
  return <>
    <div className="command-results" id="commands" role="listbox" aria-label="已搞定"
      onWheel={scroll} onPointerDown={scroll}>
      <WindowedOptions count={entries.length} cursor={active} extraHeight={20}>
        {i => {
          const entry = entries[i]
          const { index, thread, name, machine, role, source, instance, when } = entry
          const detail = [entry.group, role, source, folderName(thread.cwd), instance].filter(Boolean).join(' · ')
          const target = threadRef(index, thread)
          const title = [name, detail, thread.cwd, thread.id].filter(Boolean).join('\n')
          // An incoming archive can reuse this virtual slot between
          // pointerdown and pointerup. Never reuse another thread's button.
          return <div key={JSON.stringify([target.machine, index.host, thread.id, target.expected])}
            role="option" className="archive-entry" id={'command-' + i} data-thread={thread.id}
            aria-selected={active === i} onPointerMove={e => { if (e.movementX || e.movementY) move(i) }}
            onMouseDown={e => e.preventDefault()} onClick={e => open(entry, mac ? e.metaKey : e.ctrlKey)}>
            <span className="dot" style={{ background: color(thread, index.status) }} />
            <div title={title}><bdi>{name}</bdi><small>{detail}</small></div>
            <small title={machine + ' · ' + new Date(when).toLocaleString()}>{machine} · {age({ activity: when }, now)}</small>
            <button className="restore" tabIndex={active === i ? 0 : -1} title="恢复" aria-label={'恢复 ' + name}
              disabled={index.connection.state !== 'online'} onClick={e => {
                e.stopPropagation()
                if (e.detail === 0) e.currentTarget.closest('dialog')?.querySelector('input')?.focus({ preventScroll: true })
                store.archive(target, false, () => setRestored(target))
              }}><ArchiveRestore size={15} /></button>
          </div>
        }}
      </WindowedOptions>
      {!entries.length && !ready && <div className="command-notice">{query ? '没有匹配的会话' : '这里还没有会话'}</div>}
    </div>
    {ready && <div className="command-create restored" role="status">
      <span>已恢复 {thread.name || thread.id}</span>
      <button onClick={e => open({ index: source, thread }, mac ? e.metaKey : e.ctrlKey)}>打开</button>
    </div>}
  </>
}
