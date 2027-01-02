import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent } from 'react'
import { PanelBottomClose, PencilLine, PictureInPicture2, X } from 'lucide-react'
import { identity } from '../../shared/library'
import { color, status, type MachineIndex, type ThreadRef } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { glance } from '../preview/hover'
import { StatusIcon } from '../StatusIcon'
import { dragThread, dropped, source } from './drag'
import { anchorKey, key, same, type Layout, type Stowed } from './layout'
import './shelf.css'

// Take a conversation out of its column, to a small window or to the shelf.
export const Lift = createContext<(item: ThreadRef, to: 'float' | 'shelf') => void>(() => {})

export function LiftButton({ item }: { item: ThreadRef }) {
  const lift = useContext(Lift)
  return <button className="pane-lift" title="画中画 · Shift + 点击收纳到底部" aria-label="画中画"
    onMouseDown={e => e.preventDefault()} onClick={e => lift(item, e.shiftKey ? 'shelf' : 'float')}><PictureInPicture2 size={15} /></button>
}

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  layout: Layout
  dismiss(item: Stowed): void
  restore(item: Stowed): void
  activate(item: Stowed, newPane: boolean): void
  move(item: ThreadRef, at: number): void
}

export function Shelf({ store, machines, layout, dismiss, restore, activate, move }: Props) {
  const lift = useContext(Lift)
  const library = useSyncExternalStore(store.library.subscribe, store.library.getSnapshot)
  const shelf = useRef<HTMLDivElement>(null)
  const [over, setOver] = useState<'float' | 'shelf'>()
  const items = layout.stowed
  const previous = useRef(items)
  useLayoutEffect(() => {
    const known = new Set(previous.current?.map(anchorKey))
    const added = items?.findIndex(p => !known.has(anchorKey(p))) ?? -1
    previous.current = items
    if (added >= 0) shelf.current?.children[added]?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [items])

  // One of its own items is on the move. Leave the shelf in view to put it
  // back or somewhere else in the row.
  const [moving, setMoving] = useState('')
  const [slot, setSlot] = useState<number>()
  useEffect(() => {
    function clear() {
      setMoving('')
      setSlot(undefined)
    }
    document.addEventListener('dragend', clear, true)
    document.addEventListener('drop', clear, true)
    return () => {
      document.removeEventListener('dragend', clear, true)
      document.removeEventListener('drop', clear, true)
    }
  }, [])
  // The gap under the pointer, unless the item would stay where it is.
  function aim(e: DragEvent) {
    const from = source ? items!.findIndex(p => same(p, source!)) : -1
    if (from < 0) return
    const next = Array.from(shelf.current!.children).findIndex(el => {
      const { left, width } = el.getBoundingClientRect()
      return e.clientX < left + width / 2
    })
    const at = next < 0 ? items!.length : next
    return at === from || at === from + 1 ? undefined : at
  }

  return <>
    {!moving && <div className="lift-targets" aria-hidden="true">
      {(['float', 'shelf'] as const).map(to => <div key={to} data-to={to} data-over={over === to || undefined} onDragOver={e => {
        e.preventDefault()
        setOver(to)
      }} onDragLeave={() => setOver(undefined)} onDrop={e => {
        e.preventDefault()
        setOver(undefined)
        const item = dropped(e.dataTransfer, store)
        if (item) lift(item, to)
      }}>{to === 'float' ? <><PictureInPicture2 size={15} />画中画</> : <><PanelBottomClose size={15} />收纳到底部</>}</div>)}
    </div>}
    {!!items?.length && <div className="shelf" ref={shelf} role="group" aria-label="已收纳的会话"
      onWheel={e => {
        if (!e.ctrlKey && !e.deltaX && !e.shiftKey) e.currentTarget.scrollLeft += e.deltaY
      }} onDragOver={e => {
        if (!moving) return
        e.preventDefault()
        setSlot(aim(e))
      }} onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSlot(undefined)
      }} onDrop={e => {
        const at = aim(e), item = dropped(e.dataTransfer, store)
        if (item) e.preventDefault()
        if (item && at !== undefined) move(item, at)
      }}>
      {items.map((item, i) => {
        const { host, thread: id } = item
        const owner = machines.find(m => m.host === host)!
        const summary = owner.threads.get(id)
        const accent = color(summary, owner.status)
        const name = summary?.name || id
        const threadKey = identity(owner, id)
        const draft = library.threadDrafts.has(threadKey)
        const unread = !!summary?.replyAt && library.read.get(threadKey) !== summary.replyAt
        const current = summary && owner.connection.state === 'online'
          ? status(summary, Date.now(), unread) : { icon: '', text: '状态未知' }
        return <div key={key(item)} className="shelf-item" data-host={host} data-thread={id}
          data-icon={current.icon} style={{ '--accent': accent } as CSSProperties} data-moving={moving === key(item) || undefined}
          data-drop={slot === i ? 'before' : slot === items.length && i === slot - 1 ? 'after' : undefined}
          {...summary && glance.on({ host, machine: owner.connection.machine?.id, thread: id }, 'shelf')}>
          <button className="shelf-restore" aria-label={'还原 ' + name}
            aria-description={[current.text, draft && '有未发送的草稿', item.float && '还原为画中画'].filter(Boolean).join(' · ')}
            draggable={!!summary} onDragStart={e => {
              dragThread(e.dataTransfer, store, host, id, name, accent)
              setMoving(key(item))
            }}
            onClick={e => {
              if (e.shiftKey && summary) window.dispatchEvent(new CustomEvent('lumi-float', { detail: item }))
              else if (e.ctrlKey || e.metaKey) activate(item, true)
              else restore(item)
            }}>
            <StatusIcon icon={current.icon} />
            <bdi>{name}</bdi>
            {draft && <PencilLine className="draft-flag" aria-label="有未发送的草稿" size={13} />}
            {current.icon === 'attention' && <small>{current.text}</small>}
          </button>
          <button className="shelf-float" aria-label={'画中画 ' + name} disabled={!summary}
            onClick={() => window.dispatchEvent(new CustomEvent('lumi-float', { detail: item }))}>
            <PictureInPicture2 size={14} />
          </button>
          <button className="shelf-close" aria-label={'关闭 ' + name} onClick={() => { glance.hide(); dismiss(item) }}><X size={13} /></button>
        </div>
      })}
    </div>}
  </>
}
