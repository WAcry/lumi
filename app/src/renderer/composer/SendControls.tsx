import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Check, ChevronDown, ListPlus, Square } from 'lucide-react'
import { place } from '../position'

interface Props {
  disabled?: boolean
  empty: boolean
  steer: boolean
  online: boolean
  choose(steer: boolean): void
  send(): void
  stop?: () => void
}

export function SendControls({ disabled, empty, steer, online, choose, send, stop }: Props) {
  const label = !stop ? '发送' : steer ? '立即插话' : '加入队列'
  const Icon = !stop || steer ? ArrowUp : ListPlus
  return <>
    {(!stop || !empty) && <div className="send-group" data-empty={disabled || undefined}>
      <button className="composer-send" aria-label={label} title={label + '（Enter）'} disabled={disabled}
        onMouseDown={e => e.preventDefault()} onClick={send}>
        {stop && <span>{steer ? '插话' : '排队'}</span>}<Icon size={17} strokeWidth={2} />
      </button>
      {stop && <DeliveryMenu steer={steer} choose={choose} />}
    </div>}
    {stop && <button className="composer-stop" aria-label="停止" title="停止当前回合" disabled={!online}
      onClick={stop}><Square fill="currentColor" size={12} /></button>}
  </>
}

function DeliveryMenu({ steer, choose }: Pick<Props, 'steer' | 'choose'>) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    const panel = popup.current!
    const binding = place(panel, trigger.current!, { align: 'right' })
    panel.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus({ preventScroll: true })
    return binding.dispose
  }, [open])
  return <>
    <button ref={trigger} className="delivery-toggle" aria-expanded={open} aria-label="发送方式"
      title={'发送方式 · ' + (steer ? '插话' : '排队')} aria-haspopup="menu"
      onClick={() => setOpen(true)}><ChevronDown size={13} /></button>
    {open && <div className="composer-pop delivery-menu" popover="auto" ref={popup} role="menu" aria-label="发送方式"
      onToggle={e => { if (e.newState === 'closed') setOpen(false) }}
      onKeyDown={e => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          const [a, b] = popup.current!.querySelectorAll('button')
          const next = a === a.ownerDocument.activeElement ? b : a
          next.focus()
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          setOpen(false)
          trigger.current?.focus()
        }
      }}>
      {[true, false].map(value => {
        const Icon = value ? ArrowUp : ListPlus
        return <button key={String(value)} role="menuitemradio" aria-checked={steer === value}
          onClick={() => {
            setOpen(false)
            choose(value)
          }}>
          <Icon size={16} />
          <span>{value ? '插话' : '排队'}<small>{value ? '在当前回合送出' : '等这一轮结束再发送'}</small></span>
          {steer === value && <Check size={15} />}
        </button>
      })}
    </div>}
  </>
}
