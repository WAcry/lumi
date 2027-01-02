import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { Plus, X } from 'lucide-react'
import { identity, isUnread } from '../../shared/library'
import { color, status, threadRef, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { glance } from '../preview/hover'
import { StatusIcon } from '../StatusIcon'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { dragThread } from './drag'
import { key, same, tabs, type Address, type Pane } from './layout'
import { Lift } from './lift'
import './tabs.css'

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  column: Pane
  // Where a dragged conversation would go.
  slot?: number
  show(item: Address): void
  close(items: Address[]): void
  add(): void
}

// The conversations that share a column. They are above it, in the title bar
// of the window, where they take no space from the text.
export function Tabs({ store, machines, column, slot, show, close, add }: Props) {
  const library = useSyncExternalStore(store.library.subscribe, store.library.getSnapshot)
  const lift = useContext(Lift)
  const list = tabs(column)
  const bar = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<MenuState>()
  // Keep the one in view among them in sight, without moving the strip itself
  // as scrollIntoView would.
  useLayoutEffect(() => {
    const box = bar.current!
    const watch = new ResizeObserver(() => {
      const tab = box.querySelector<HTMLElement>('[aria-selected=true]')!
      const from = tab.offsetLeft - box.offsetLeft
      box.scrollLeft = Math.min(Math.max(box.scrollLeft, from + tab.offsetWidth - box.clientWidth), from)
    })
    watch.observe(box)
    return () => watch.disconnect()
  }, [key(column), list.length])
  return <div className="tab-bar">
    <div className="tabs" ref={bar} role="tablist" aria-label="标签页"
      onWheel={e => { if (!e.ctrlKey && !e.deltaX && !e.shiftKey) e.currentTarget.scrollLeft += e.deltaY }}>
      {list.map((item, i) => {
        const index = machines.find(m => m.host === item.host)
        const thread = item.thread && index ? index.threads.get(item.thread) : undefined
        const current = same(item, column)
        const name = thread?.name || item.thread || '新建会话'
        const state = thread && index!.connection.state === 'online'
          ? status(thread, Date.now(), !current && isUnread(library, identity(index!, thread.id), thread)) : { icon: '', text: '' }
        return <div key={key(item)} className="tab" role="tab" aria-selected={current} tabIndex={current ? 0 : -1}
          aria-label={name} aria-description={state.text || undefined} title={current ? name : undefined}
          data-host={item.host} data-thread={item.thread ?? undefined} style={thread && { '--accent': color(thread, index!.status) } as CSSProperties}
          data-drop={slot === i ? 'before' : slot === list.length && i === slot - 1 ? 'after' : undefined}
          draggable={!!thread} onDragStart={e => dragThread(e.dataTransfer, store, item.host, thread!.id, name, color(thread, index!.status))}
          {...!current && thread && glance.on({ host: item.host, machine: item.machine, thread: thread.id }, 'top')}
          onClick={() => show(item)}
          onMouseDown={e => { if (e.button === 1) e.preventDefault() }}
          onAuxClick={e => { if (e.button === 1) close([item]) }}
          onContextMenu={e => {
            e.preventDefault()
            if (thread) setMenu({ index: index!, thread, x: e.clientX, y: e.clientY, place: {
              float: () => lift(threadRef(index!, thread)),
              others: list.length > 1 ? () => close(list.filter(t => t !== item)) : undefined,
            } })
          }}
          onKeyDown={e => {
            if (e.target !== e.currentTarget) return
            const to = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : -1
            if (e.key === 'Delete') close([item])
            else if (e.key === 'Enter' || e.key === ' ') show(item)
            else if (list[to]) (e.currentTarget.parentElement!.children[to] as HTMLElement).focus()
            else return
            e.preventDefault()
          }}>
          <StatusIcon icon={state.icon} size={12} />
          <bdi>{name}</bdi>
          {(list.length > 1 || thread) && <button className="tab-close" tabIndex={-1} aria-label={'关闭标签页 ' + name} title="关闭"
            onClick={e => { e.stopPropagation(); close([item]) }}><X size={12} /></button>}
        </div>
      })}
    </div>
    <button className="tab-add" title="新标签页" aria-label="新标签页" onClick={add}><Plus size={15} /></button>
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </div>
}
