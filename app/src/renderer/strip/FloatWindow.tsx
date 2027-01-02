import { useRef, useState, type CSSProperties } from 'react'
import { Maximize2, Minimize2, PictureInPicture2, Pin, SquareArrowOutUpRight, X } from 'lucide-react'
import { color, threadRef, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { BlockMemory } from '../pane/blockState'
import { NameField, Pane, useRename } from '../pane/Pane'
import type { Target } from '../threadStore'
import { StatusIcon } from '../StatusIcon'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import { surface } from '../windows'
import type { Area, Rect } from './floating'
import { anchorKey, dismissFloat, dock, raise, toApp, type Float, type Layout } from './layout'
import { style, useDragged } from './useDragged'
import type { useLayout } from './useLayout'

const handles = ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw']

export interface Shown { text: string, icon: string }

// A live pane in a small frame, over the columns or on the desktop.
export function FloatWindow({ store, state, travel, item, index, rect, area, now, pin, enter, leave, over, out, depth, focused, target, ...drags }: {
  store: IndexStore, state: ReturnType<typeof useLayout>, item: Float, index: MachineIndex, rect: Rect, area: Area, now: Shown
  travel(change: (layout: Layout) => Layout): void, pin(on: boolean): void, enter(): void, leave(): void, over?(): void, out?(): void
  depth?: number, focused: boolean, target?: Target
} & Parameters<typeof useDragged>[3]) {
  const { setLayout } = state
  const box = useRef<HTMLElement>(null)
  const [menu, setMenu] = useState<MenuState>()
  const { bar, editing, setEditing } = useRename()
  const drag = useDragged(box, rect, area, drags)
  const thread = index.threads.get(item.thread)!
  const name = thread.name || thread.id
  const online = index.connection.state === 'online'
  const close = () => setLayout(layout => dismissFloat(layout, item))
  const desk = !!item.desk
  function expand() {
    surface()
    const change = (layout: Layout) => dock(layout, item)
    if (desk) travel(change)
    else setLayout(change)
  }
  // Between Lumi and the desktop.
  function swap() {
    if (!desk) return window.dispatchEvent(new CustomEvent('lumi-desk', { detail: threadRef(index, thread) }))
    surface()
    travel(layout => toApp(layout, item))
  }
  const raised = () => setLayout(layout => raise(layout, item))
  // A folded one that is only open under the pointer. Deciding takes a single
  // press, and leaves the keyboard in whatever box the user is writing in.
  // So does its title, which can be dragged.
  const passing = !!item.folded && !focused
  // The second of two clicks on a tag means the same as the first.
  const [born] = useState(() => performance.now())
  const again = () => !!item.folded && performance.now() - born < 600
  const light = (target: Element) => again() || passing && !!target.closest('.float-bar, .float-edge, .decision :is(button, [type=radio], [type=checkbox]), .approval-bar')
  return <section className="card pane float" ref={box} tabIndex={-1} aria-label={'画中画 · ' + name}
    data-host={item.host} data-thread={item.thread} data-focused={focused} data-folded={!!item.folded || undefined}
    data-right={rect.x + rect.width / 2 > area.width / 2 || undefined}
    onPointerEnter={over} onPointerLeave={out}
    style={{ ...!desk && { ...style(rect), zIndex: depth }, '--accent': color(thread, index.status) } as CSSProperties}
    onPointerDownCapture={e => { if (!light(e.target as Element) && !(e.target as Element).closest('.float-actions')) raised() }}
    onMouseDown={e => { if (light(e.target as Element)) e.preventDefault() }}
    onFocusCapture={e => { if (!e.target.closest('.float-actions')) raised() }}
    onKeyDown={e => {
      if (e.key !== 'Escape' || !item.folded || e.defaultPrevented || e.nativeEvent.isComposing) return
      e.preventDefault()
      leave()
    }}>
    <BlockMemory><Pane compact host={item.host} threadId={item.thread} store={store} focused={focused} target={target} close={close}
      anchor={state.anchors.get(anchorKey(item))} remember={value => state.remember(anchorKey(item), value)}
      bar={<div className="float-bar" ref={bar} tabIndex={0} role="group" aria-label={'移动画中画 ' + name}
        title={[name, now.text, desk ? '拖动可移动，双击放回窗格' : '拖动可移动，拖出 Lumi 可留在桌面，双击放回窗格'].filter(Boolean).join('\n')} {...drag.on}
        onClick={e => { if (passing && !drag.moved() && !(e.target as Element).closest('button, input')) enter() }}
        onDoubleClick={e => { if (!(e.target as Element).closest('button, input') && !again()) expand() }}
        onContextMenu={e => {
          if (editing) return
          e.preventDefault()
          setMenu({ index, thread, x: e.clientX, y: e.clientY, place: { dock: expand, ...desk && { back: swap }, ...item.folded ? { pin: () => pin(true) } : { fold: () => pin(false) }, close } })
        }}
        onKeyDown={e => {
          if (e.target !== e.currentTarget || !e.key.startsWith('Arrow') || e.ctrlKey || e.metaKey || e.altKey) return
          e.preventDefault()
          const step = e.shiftKey ? 64 : 16
          const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0
          const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0
          drags.drop({ ...rect, x: rect.x + dx, y: rect.y + dy })
        }}>
        <StatusIcon icon={now.icon} />
        {editing ? <NameField host={item.host} thread={thread} store={store} close={() => setEditing(false)} /> : <bdi>{name}</bdi>}
        {(item.host || !online) && <span className="pane-status">{[item.host, !online && '离线'].filter(Boolean).join(' · ')}</span>}
        <div className="float-actions">
          <button title={desk ? '收回 Lumi' : '移到桌面，留在其他窗口上方'} aria-label={(desk ? '收回 Lumi ' : '移到桌面 ') + name} onClick={swap}>
            {desk ? <PictureInPicture2 size={13} /> : <SquareArrowOutUpRight size={13} />}
          </button>
          {item.folded
            ? <button title="固定张开" aria-label={'固定 ' + name} onClick={() => pin(true)}><Pin size={13} /></button>
            : <button title="缩在原地，指向时张开" aria-label={'缩起 ' + name} onClick={() => pin(false)}><Minimize2 size={13} /></button>}
          <button title="放回窗格" aria-label={'放回窗格 ' + name} onClick={expand}><Maximize2 size={13} /></button>
          <button title="关闭" aria-label={'关闭画中画 ' + name} onClick={close}><X size={15} /></button>
        </div>
      </div>} /></BlockMemory>
    {!desk && handles.map(handle => <div key={handle} className="float-edge" data-edge={handle}
      {...drag.edge(handle)} />)}
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </section>
}
