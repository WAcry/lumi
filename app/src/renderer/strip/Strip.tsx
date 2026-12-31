import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { ArrowLeftRight, Columns2, Replace, X } from 'lucide-react'
import { color, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Target } from '../threadStore'
import { Composer } from '../composer/Composer'
import type { Destination } from '../composer/drafts'
import { BlockMemory } from '../pane/blockState'
import { Header, Pane } from '../pane/Pane'
import { source } from './drag'
import { close, focus, key, minWidth, replace, resetWidths, resize, type Address, type Pair } from './layout'
import type { useLayout } from './useLayout'
import { useDrop } from './useDrop'
import { ResizeHandle } from './ResizeHandle'
import { StripNavigation } from './StripNavigation'
import { useViewport } from './useViewport'
import './strip.css'

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  state: ReturnType<typeof useLayout>
  target?: Target & Address
  prefill?: { text: string, done(): void }
  onDestination(value: Destination): void
  newColor: string
  onNewColor(color: string): void
}

// Subscriptions and editor mounts follow the viewport. Native sessions
// follow open panes, including the ones outside the viewport. Each welcome
// supplies a new connection object, replaying this set after reconnect.
function OpenSessions({ store, index: { host, connection }, ids }: { store: IndexStore, index: MachineIndex, ids: string }) {
  useEffect(() => {
    if (connection.state === 'online' && connection.machine) {
      store.bridge.views(host, connection.machine.id, ids ? ids.split(' ') : [])
    }
  }, [store, host, connection, ids])
  return null
}

function measure(gap: HTMLElement): Pair {
  const left = gap.parentElement!
  return {
    left: left.getBoundingClientRect().width,
    right: left.nextElementSibling!.getBoundingClientRect().width,
    viewport: left.parentElement!.parentElement!.clientWidth,
  }
}

export function Strip({ store, machines, state, target, newColor, onNewColor, onDestination, prefill }: Props) {
  const { layout, setLayout, scroll, scrolled, anchors, remember } = state
  const { panes, focused } = layout
  const [created, setCreated] = useState<string>()
  useEffect(() => {
    if (created && key(panes[focused]) !== created) setCreated(undefined)
  }, [created, panes, focused])
  const { strip, indicator, mounted, current } = useViewport(layout, scroll)
  const navigating = useRef(false)
  useLayoutEffect(() => {
    if (!navigating.current) return
    navigating.current = false
    const pane = strip.current!.children[focused].querySelector<HTMLElement>('.pane')
    const target = pane?.querySelector<HTMLElement>('.cm-content') ?? pane
    target?.focus({ preventScroll: true })
  }, [layout])
  const { hint, handlers } = useDrop(strip, store, setLayout)
  const origin = machines.find(m => m.host === source?.host)
  const tint = source && origin ? color(origin.threads.get(source.thread), origin.status) : 'var(--accent)'

  return <div className="strip-wrap">
    {current !== undefined && current < panes.length && <StripNavigation layout={layout}
      current={current} machines={machines} choose={i => {
        navigating.current = true
        setLayout(state => focus(state, i))
      }} />}
    {machines.map(index => <OpenSessions key={index.host} store={store} index={index}
      ids={panes.flatMap(p => p.host === index.host && p.thread ? [p.thread] : []).sort().join(' ')} />)}
    <div className="strip" ref={strip} {...handlers} style={{ '--drop': tint } as CSSProperties}
      onScroll={e => scrolled(e.currentTarget.scrollLeft)}>
      {panes.map((pane, i) => {
        const id = key(pane)
        const index = machines.find(m => m.host === pane.host)!
        const thread = pane.thread ? index.threads.get(pane.thread) : undefined
        const active = focused === i
        const live = mounted.has(id) || active || thread?.state === 'running' || thread?.inbox?.some(a => a.request)
        const dismiss = () => setLayout(close(layout, i))
        const accent = pane.thread ? color(thread, index.status) : newColor
        const drop = hint?.card === i ? hint.side === 'center' ? hint.swap ? 'swap' : 'replace' : hint.side : undefined
        return <div className="tile" key={id} data-index={i} data-auto={pane.width === null || undefined}
          style={{ '--tile-width': pane.width === null ? undefined : pane.width + 'px', '--accent': accent } as CSSProperties}
          data-drop={drop}>
          <section className="card pane" data-host={pane.host} data-thread={pane.thread ?? undefined}
            data-new={pane.thread === null || undefined} data-focused={active} tabIndex={-1}
            onPointerDownCapture={() => { if (!active) setLayout(focus(layout, i)) }}
            onFocusCapture={() => { if (!active) setLayout(focus(layout, i)) }}>
            <BlockMemory>{pane.thread === null ? <>
              <div className="pane-header">
                <strong>新建线程</strong>
                {panes.length > 1 && <button title="关闭" aria-label="关闭窗格" onClick={dismiss}><X size={15} /></button>}
              </div>
              {live && <Composer store={store} host="" autoFocus={active} onColor={onNewColor}
                onDestination={onDestination} prefill={prefill}
                onCreated={(host, thread) => {
                  setCreated(key({ host, thread }))
                  setLayout(current => {
                    const slot = current.panes.findIndex(p => p.thread === null)
                    const next = replace(current, slot, { host, thread })
                    return { ...next, focused: current.focused }
                  })
                }} />}
            </> : !thread ? <div className="pane-header">
              <strong>等待线程信息…</strong>
              <button title="关闭" aria-label="关闭窗格" onClick={dismiss}><X size={15} /></button>
            </div> : live ? <Pane host={pane.host} threadId={pane.thread} store={store} close={dismiss}
              autoFocus={active && (created === id || !!thread.forkMode && thread.turn === 0)}
              target={target && key(target) === id ? target : undefined}
              anchor={anchors.get(id)} remember={value => remember(id, value)} />
              : <Header thread={thread} index={index} store={store} close={dismiss} />}</BlockMemory>
          </section>
          {drop && <div className="drop-preview" aria-hidden="true"><span>
            {drop === 'replace' ? <><Replace size={14} />替换</> : drop === 'swap' ? <><ArrowLeftRight size={14} />交换</>
              : <><Columns2 size={14} />并排</>}
          </span></div>}
          {i < panes.length - 1 && <ResizeHandle className="gap" label="调整窗格宽度"
            min={minWidth} width={pane.width ?? undefined}
            measure={gap => {
              const pair = measure(gap)
              const right = key(panes[i + 1])
              return delta => setLayout(current => {
                const next = current.panes[i + 1]
                if (!next || key(current.panes[i]) !== id || key(next) !== right) return current
                return resize(current, i, pair, delta)
              })
            }}
            reset={() => setLayout(resetWidths(layout, i))}
          />}
        </div>
      })}
    </div>
    <div className="strip-indicator" ref={indicator} hidden />
  </div>
}
