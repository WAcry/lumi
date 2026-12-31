import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowUpRight, Columns2, GripVertical, Maximize2, Minimize2, X } from 'lucide-react'
import MarkdownIt from 'markdown-it'
import type { Summary } from '../../shared/messages'
import { color, status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { usePreview } from '../preview'
import { useSplitLabel } from './useSplitLabel'

interface Props {
  store: IndexStore
  index: MachineIndex
  thread: Summary
  draft: boolean
  close(): void
  open(beside: boolean): void
}

// Render only the bounded text excerpt, without media, navigation or the
// transcript's highlighter and interactive controls.
const md = new MarkdownIt({ html: false }).disable(['image', 'link', 'autolink'])

export function Progress({ store, index, thread, draft, close, open }: Props) {
  const { user, assistant, activity, error, loading } = usePreview(store, index, thread)
  const split = useSplitLabel()
  const body = useMemo(() => assistant && md.render(assistant), [assistant])
  const panel = useRef<HTMLDivElement>(null)
  const [large, setLarge] = useState(false)
  const drag = useRef({ x: 0, y: 0 })
  const origin = useRef(document.activeElement)
  const name = thread.name || thread.id
  const current = index.connection.state === 'online' ? status(thread, Date.now()) : { icon: '', text: '离线' }
  const request = thread.inbox?.find(item => item.request)?.request

  useLayoutEffect(() => {
    if (!panel.current?.contains(document.activeElement)) origin.current = document.activeElement
  }, [index.connection.machine?.id, thread.id])
  function dismiss() {
    if ((panel.current?.contains(document.activeElement) || document.activeElement === document.body) &&
        origin.current instanceof HTMLElement && origin.current.isConnected) {
      origin.current.focus({ preventScroll: true })
    }
    close()
  }
  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        document.querySelector('dialog[open], :popover-open')) return
      dismiss()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [close])

  function move(left: number, top: number) {
    const box = panel.current!
    const bounds = box.parentElement!.getBoundingClientRect()
    box.style.setProperty('--x', left - bounds.left + 'px')
    box.style.setProperty('--y', top - bounds.top + 'px')
  }
  return <div className="progress-layer">
    <div className="progress" ref={panel} role="region" aria-label="浮窗预览"
      onFocusCapture={e => {
        // The user may have switched columns since opening the preview.
        if (e.relatedTarget instanceof HTMLElement && !e.currentTarget.contains(e.relatedTarget)) origin.current = e.relatedTarget
      }}
      data-thread={thread.id} data-large={large || undefined}
      style={{ '--accent': color(thread, index.status) } as CSSProperties}>
      <div className="progress-head">
        <div className="progress-grip" role="group" tabIndex={0} title="拖动或用方向键移动" aria-label="移动预览"
          onPointerDown={e => {
            if (e.button || !e.isPrimary) return
            const box = panel.current!.getBoundingClientRect()
            drag.current = { x: e.clientX - box.left, y: e.clientY - box.top }
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e.clientX - drag.current.x, e.clientY - drag.current.y)
          }}
          onKeyDown={e => {
            if (!e.key.startsWith('Arrow') || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return
            const box = panel.current!.getBoundingClientRect()
            const step = e.shiftKey ? 64 : 16
            e.preventDefault()
            move(box.left + (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0),
              box.top + (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0))
          }}>
          <GripVertical size={14} />
          <span className="dot" />
          <bdi title={name}>{name}</bdi>
        </div>
        <button className="progress-size" aria-label={large ? '缩小预览' : '放大预览'} title={large ? '缩小预览' : '放大预览'}
          onClick={() => setLarge(value => !value)}>{large ? <Minimize2 size={13} /> : <Maximize2 size={13} />}</button>
        <button title="关闭预览 (Esc)" aria-label="关闭预览" onClick={dismiss}><X size={15} /></button>
      </div>
      <div className="progress-body" key={index.host + '/' + thread.id} aria-busy={!!loading}>
        {request && <div className="progress-request" title={request.title}>{request.title}</div>}
        {activity && <div className="progress-activity" title={activity}>{activity}</div>}
        {user && <div className="progress-user" title={user}>{user}</div>}
        {body && <div className="progress-reply" dangerouslySetInnerHTML={{ __html: body }} />}
        {draft && <span className="draft-flag">有未发送的草稿</span>}
        {!body && !activity && !request && !draft && <span>{error || (loading ? '读取中…' : user ? '等待回复' : thread.forkedFrom ? '分叉后还没有新消息' : '暂无消息')}</span>}
      </div>
      <div className="progress-actions">
        <span data-icon={current.icon}>{[index.host, current.text].filter(Boolean).join(' · ')}</span>
        <button onClick={() => open(true)} title={split.title}><Columns2 size={13} />{split.short}</button>
        <button onClick={() => open(false)}>打开<ArrowUpRight size={13} /></button>
      </div>
    </div>
  </div>
}
