import { useEffect, useReducer, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import { ArrowUpRight, Columns2, PictureInPicture2 } from 'lucide-react'
import { formatKey } from '../../shared/shortcuts'
import { age, color, folderName, status } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { threadModelLabel } from '../models'
import { Digest } from '../preview/Digest'
import { StatusIcon } from '../StatusIcon'
import type { Opening } from './listbox'
import type { Entry } from './search'
import { Marked, Snippet } from './Marks'
import type { Found, Hit } from './useSearch'

// Below this the list would be too narrow to tell titles apart.
const space = window.matchMedia('(min-width: 800px)')
function subscribe(change: () => void) {
  space.addEventListener('change', change)
  return () => space.removeEventListener('change', change)
}
export const usePreviewSpace = () => useSyncExternalStore(subscribe, () => space.matches)

interface Props {
  store: IndexStore
  mac: boolean
  entry?: Entry
  found?: Found
  terms: string[]
  now: number
  open(entry: Entry, how: Opening, hit?: Hit, terms?: string[]): void
}

// The best match is already here. Read the others once the selection rests,
// and remember them while the user goes back and forth.
function useHits(store: IndexStore, found?: Found) {
  const cache = useRef(new Map<string, Hit[]>())
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const { host = '', machine, terms = [], count = 0, hit } = found ?? {}
  const query = terms.join(' ')
  const thread = hit?.thread
  const key = JSON.stringify([host, machine, thread, query, count, hit?.at])
  useEffect(() => {
    if (!thread || count < 2 || cache.current.has(key)) return
    let active = true
    const timer = window.setTimeout(() => store.bridge.command<{ hits: Hit[] }>(host, 'thread.search',
      { thread, query }, machine ? { machine } : undefined).then(({ hits }) => {
      // A branch also finds what it inherited, which is listed at its source.
      cache.current.set(key, hits.filter(hit => hit.thread === thread))
      if (active) redraw()
    }, () => {}), 60)
    return () => { active = false; clearTimeout(timer) }
  }, [store, key])
  return cache.current.get(key) ?? (hit ? [hit] : [])
}

export function Preview({ store, mac, entry, found, terms, now, open }: Props) {
  const hits = useHits(store, found)
  const body = useRef<HTMLDivElement>(null)
  const index = entry && store.getSnapshot().find(m => m.host === entry.index.host)
  const thread = entry && index?.threads.get(entry.thread.id)
  useEffect(() => { body.current?.scrollTo(0, 0) }, [thread?.id])
  if (!entry || !index || !thread) return <div className="command-preview" />
  const current = index.connection.state === 'online' ? status(thread, now) : { icon: '', text: '离线' }
  const where = entry.group || entry.project || folderName(thread.cwd)
  const detail = [where, index.host && entry.machine, threadModelLabel(thread), thread.archived ? '已搞定' : current.text]
  const more = (found?.count ?? 0) - hits.length
  return <section className="command-preview" aria-label={'预览 ' + entry.name} data-thread={thread.id}
    style={{ '--accent': color(thread, index.status) } as CSSProperties}>
    <div className="glance-head"><StatusIcon icon={current.icon} /><strong><Marked text={entry.name} terms={terms} /></strong></div>
    <div className="glance-detail" title={thread.cwd}>{detail.filter(Boolean).join(' · ')}</div>
    <div className="glance-body" ref={body}>
      {hits.map(hit => <button key={hit.seq + (hit.message ?? '')} className="command-hit" data-role={hit.role} data-seq={hit.seq}
        onMouseDown={e => e.preventDefault()}
        onClick={e => open(entry, e.shiftKey ? 'float' : (mac ? e.metaKey : e.ctrlKey) ? 'beside' : 'here', hit, found?.terms)}>
        <span><Snippet hit={hit} terms={found!.terms} /></span><small>{age({ activity: hit.at }, now)}</small>
      </button>)}
      {hits.length > 1 && more > 0 && <div className="command-rest">另有 {more} 条</div>}
      <Digest store={store} index={index} thread={thread} />
    </div>
    <div className="glance-actions">
      <button onMouseDown={e => e.preventDefault()} onClick={() => open(entry, 'float')}><PictureInPicture2 size={14} />画中画<kbd>Shift+Enter</kbd></button>
      <button onMouseDown={e => e.preventDefault()} onClick={() => open(entry, 'beside')}><Columns2 size={14} />并排<kbd>{formatKey('Mod+Enter', mac)}</kbd></button>
      <button onMouseDown={e => e.preventDefault()} onClick={() => open(entry, 'here')}>打开<ArrowUpRight size={14} /></button>
    </div>
  </section>
}
