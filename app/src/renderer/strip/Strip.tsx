import { useRef, type CSSProperties } from 'react'
import { X } from 'lucide-react'
import { color, hasTerminal, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Target } from '../threadStore'
import { Composer, type Destination } from '../composer/Composer'
import { Header, Pane } from '../pane/Pane'
import { source } from './drag'
import { close, equalize, focus, key, minWidth, replace, resize, type Address } from './layout'
import type { useLayout } from './useLayout'
import { useDrop } from './useDrop'
import { useViewport } from './useViewport'
import './strip.css'

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  state: ReturnType<typeof useLayout>
  target?: Target & Address & { command?: { text: string } }
  prefill?: { text: string, done(): void }
  onDestination(value: Destination): void
  newColor: string
  onNewColor(color: string): void
}

export function Strip({ store, machines, state, target, newColor, onNewColor, onDestination, prefill }: Props) {
  const { layout, setLayout, scroll, scrolled, anchors, remember } = state
  const { panes, focused } = layout
  const { strip, indicator, mounted } = useViewport(layout, scroll)
  const { hint, handlers } = useDrop(strip, store, setLayout)
  const start = useRef(0)
  const origin = machines.find(m => m.host === source?.host)
  const tint = source && origin ? color(origin.threads.get(source.thread), origin.status) : 'var(--accent)'

  return <div className="strip-wrap">
    <div className="strip" ref={strip} {...handlers} style={{ '--drop': tint } as CSSProperties}
      onScroll={e => scrolled(e.currentTarget.scrollLeft)}>
      {panes.map((pane, i) => {
        const id = key(pane)
        const index = machines.find(m => m.host === pane.host)!
        const thread = pane.thread ? index.threads.get(pane.thread) : undefined
        const active = focused === i
        const terminal = pane.view === 'terminal' && !!thread && hasTerminal(thread, index.status)
        const live = mounted.has(id) || active || thread?.state === 'running' || thread?.inbox?.some(a => a.request)
        const dismiss = () => setLayout(close(layout, i))
        const accent = pane.thread ? color(thread, index.status) : newColor
        return <div className="tile" key={id} data-index={i}
          style={{ width: pane.width ?? undefined, '--accent': accent } as CSSProperties}
          data-drop={hint?.card === i ? 'replace' : hint?.gap === i ? 'before'
            : i === panes.length - 1 && hint?.gap === panes.length ? 'after' : undefined}>
          <section className="card pane" data-host={pane.host} data-thread={pane.thread ?? undefined}
            data-new={pane.thread === null || undefined} data-focused={active} tabIndex={-1}
            onPointerDownCapture={() => setLayout(focus(layout, i))}
            onFocusCapture={() => { if (!active) setLayout(focus(layout, i)) }}>
            {pane.thread === null ? <>
              <div className="pane-header">
                <strong>新建线程</strong>
                {panes.length > 1 && <button title="关闭" aria-label="关闭窗格" onClick={dismiss}><X size={15} /></button>}
              </div>
              <div className="conversation" />
              {live && <Composer store={store} host="" autoFocus={active} onColor={onNewColor}
                onDestination={onDestination} prefill={prefill}
                onCreated={(host, thread) => setLayout(current => {
                  const slot = current.panes.findIndex(p => p.thread === null)
                  const next = replace(current, slot, { host, thread })
                  return { ...next, focused: current.focused }
                })} />}
            </> : !thread ? <div className="pane-header">
              <strong>等待线程信息…</strong>
              <button title="关闭" aria-label="关闭窗格" onClick={dismiss}><X size={15} /></button>
            </div> : live ? <Pane host={pane.host} threadId={pane.thread} store={store} close={dismiss}
              terminal={terminal} command={target && key(target) === id ? target.command : undefined}
              target={target && key(target) === id ? target : undefined}
              anchor={anchors.get(id)} remember={value => remember(id, value)} />
              : <Header terminal={terminal} thread={thread} index={index} store={store} close={dismiss} />}
          </section>
          {i < panes.length - 1 && <div className="gap" role="separator" aria-label="调整窗格宽度"
            aria-orientation="vertical" aria-valuemin={minWidth} aria-valuenow={pane.width ?? undefined}
            onPointerDown={e => {
              if (e.button !== 0) return
              e.currentTarget.setPointerCapture(e.pointerId)
              start.current = e.currentTarget.parentElement!.getBoundingClientRect().width - e.clientX
            }}
            onPointerMove={e => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) setLayout(resize(layout, i, start.current + e.clientX))
            }}
            onDoubleClick={e => {
              const tile = e.currentTarget.parentElement!
              const combined = tile.getBoundingClientRect().width + tile.nextElementSibling!.getBoundingClientRect().width
              setLayout(equalize(layout, i, combined))
            }}
          />}
        </div>
      })}
    </div>
    <div className="strip-indicator" ref={indicator} hidden />
  </div>
}
