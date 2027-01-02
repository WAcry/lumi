import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CopyButton } from '../pane/Content'
import type { Capability, Chip, Target } from './parts'
import { place } from '../position'
import { viewOf } from '../windows'

type Mention = Extract<Chip, { kind: 'skill' | 'tool' }>
type Props = {
  part: Mention
  target: Target
  children: ReactNode
  describe: () => Promise<Capability | undefined>
}

export function CapabilityChip({ part, target, children, describe }: Props) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const timer = useRef<number>(undefined)
  const [open, setOpen] = useState(false)
  const [info, setInfo] = useState<Capability | null>()
  const { host, machine, instance, cwd, thread } = target
  const pane = open && trigger.current?.closest('.pane')

  function show(value: boolean, delay = 0) {
    clearTimeout(timer.current)
    if (delay) timer.current = window.setTimeout(() => setOpen(value), delay)
    else setOpen(value)
  }

  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    if (!open) return
    let live = true
    setInfo(undefined)
    describe().then(item => { if (live) setInfo(item ?? null) }, () => { if (live) setInfo(null) })
    return () => { live = false }
  }, [open, host, machine, instance, cwd, thread?.id, thread?.loaded, part])

  useLayoutEffect(() => {
    if (!pane) return
    const page = pane.ownerDocument, view = viewOf(pane)
    const release = place(panel.current!, trigger.current!, { limit: 340 })
    function outside(e: Event) {
      const node = e.target as Node
      if (!trigger.current?.contains(node) && !panel.current?.contains(node)) show(false)
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (panel.current?.contains(page.activeElement)) trigger.current?.focus({ preventScroll: true })
        show(false)
      }
    }
    view.addEventListener('keydown', key, true)
    page.addEventListener('pointerdown', outside, true)
    page.addEventListener('scroll', outside, true)
    return () => {
      view.removeEventListener('keydown', key, true)
      page.removeEventListener('pointerdown', outside, true)
      page.removeEventListener('scroll', outside, true)
      release.dispose()
    }
  }, [pane])

  const kind = part.kind === 'skill' ? '技能' : 'MCP 工具'
  const address = part.kind === 'tool' ? part.server + '.' + part.name : part.path
  const leave = () => show(false, 170)
  return <>
    <button type="button" className="capability-chip" ref={trigger} aria-expanded={open} aria-controls={open ? id : undefined}
      onPointerEnter={e => { if (!e.buttons) show(true, 250) }} onPointerLeave={leave}
      onMouseDown={e => e.preventDefault()} onClick={() => show(true)}
      onFocus={() => show(true)} onBlur={leave}>{children}</button>
    {pane && createPortal(<div className="capability-pop" ref={panel} popover="manual"
      id={id} role="dialog" aria-label={kind + '说明'} onPointerEnter={() => show(true)}
      onPointerLeave={leave} onFocus={() => show(true)} onBlur={leave}>
      <div><strong>{part.name}</strong><small>{kind}</small></div>
      <p>{info === undefined ? '正在读取…' : info === null ? '当前会话暂时无法读取说明' : info.description || '未提供说明'}</p>
      {address && <div className="capability-address"><code>{address}</code>
        <CopyButton text={address} label={part.kind === 'tool' ? '复制工具名' : '复制路径'} /></div>}
    </div>, pane)}
  </>
}
