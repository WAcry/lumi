import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronLeft, ChevronRight } from 'lucide-react'
import { color, type MachineIndex } from '../../shared/sidebar'
import { key, type Layout } from './layout'

interface Props {
  layout: Layout
  current: number
  machines: MachineIndex[]
  choose(index: number): void
}

export function StripNavigation({ layout, current, machines, choose }: Props) {
  const { panes } = layout
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  // A shortcut can switch or close a pane while the picker is open.
  useLayoutEffect(() => {
    if (menu.current?.matches(':popover-open')) menu.current.hidePopover()
  }, [layout])
  const enter = () => menu.current?.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus()
  useLayoutEffect(() => { if (open) enter() }, [open])

  return <nav className="strip-nav" aria-label="窗格导航">
    <button aria-label="上一个窗格" title="上一个窗格" disabled={current === 0}
      onClick={() => choose(current - 1)}><ChevronLeft size={16} /></button>
    <button className="strip-counter" ref={trigger} title="切换窗格" aria-label="切换窗格"
      aria-description={'第 ' + (current + 1) + ' 个，共 ' + panes.length + ' 个'}
      popoverTarget={id} aria-controls={id} aria-haspopup="menu" aria-expanded={open}
      onKeyDown={e => {
        if (!menu.current?.matches(':popover-open') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          e.preventDefault()
          e.currentTarget.click()
        }
      }}>
      <b>{current + 1}</b> / {panes.length}
    </button>
    <button aria-label="下一个窗格" title="下一个窗格" disabled={current === panes.length - 1}
      onClick={() => choose(current + 1)}><ChevronRight size={16} /></button>
    <div className="strip-menu" id={id} ref={menu} popover="auto" role="menu" aria-label="已打开的窗格"
      onToggle={e => {
        // Closed and opened again at once is a single event.
        setOpen(e.newState === 'open')
        if (e.newState === 'open') enter()
      }}
      onKeyDown={e => {
        if (e.key === 'Escape' || e.key === 'Tab') {
          if (e.key === 'Escape') e.preventDefault()
          e.currentTarget.hidePopover()
          trigger.current?.focus()
          return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        const items = [...e.currentTarget.querySelectorAll('button')]
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const step = e.key === 'ArrowDown' ? 1 : -1
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length
        items[next]?.focus()
      }}>
      {open && panes.map((pane, i) => {
        const machine = machines.find(m => m.host === pane.host)!
        const thread = pane.thread ? machine.threads.get(pane.thread) : undefined
        const name = thread?.name || pane.thread || '新建会话'
        return <button key={key(pane)} role="menuitemradio" aria-checked={i === current} tabIndex={-1}
          title={name + (pane.host ? ' · ' + pane.host : '')} onClick={() => {
            menu.current?.hidePopover()
            choose(i)
          }}>
          <span>{i + 1}</span>
          <i className="dot" style={{ backgroundColor: color(thread, machine.status) }} />
          <bdi>{name}</bdi>
          {pane.host && <small>{pane.host}</small>}
          {i === current && <Check size={14} />}
        </button>
      })}
    </div>
  </nav>
}
