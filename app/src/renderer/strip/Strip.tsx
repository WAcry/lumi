import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent, type ReactNode } from 'react'
import { AppWindow, ArrowLeftRight, Columns2, PictureInPicture2, Replace, X } from 'lucide-react'
import { color, type MachineIndex, type ThreadRef } from '../../shared/sidebar'
import type { ProjectRef } from '../../shared/library'
import type { IndexStore } from '../indexStore'
import type { Target } from '../threadStore'
import { Composer } from '../composer/Composer'
import type { Destination, Prefill } from '../composer/drafts'
import { BlockMemory } from '../pane/blockState'
import { Header, Pane } from '../pane/Pane'
import { dropped, source } from './drag'
import { activeFloat, anchorKey, blank, close, dismiss, everything, float, focus, fold, key, minWidth, open, replace, resetWidths, resize, same, tab, tabs, type Address, type Layout, type Pair } from './layout'
import type { useLayout } from './useLayout'
import { useDrop } from './useDrop'
import { ResizeHandle } from './ResizeHandle'
import { StripNavigation } from './StripNavigation'
import { Floats } from './Floats'
import { Lift } from './lift'
import { Tabs } from './Tabs'
import { useViewport } from './useViewport'
import './strip.css'

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  state: ReturnType<typeof useLayout>
  target?: Target & Address
  prefill?: Prefill
  project?: ProjectRef
  onDestination(value: Destination): void
  newColor: string
  onNewColor(color: string): void
  // The map, over the columns and under the floats.
  children?: ReactNode
}

// Subscriptions and editor mounts follow the viewport. Native sessions
// follow open panes, including tabs in the background. Each welcome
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

export function Strip({ store, machines, state, target, newColor, onNewColor, onDestination, project, prefill, children }: Props) {
  const { layout, setLayout, scroll, scrolled, anchors, remember } = state
  const { panes, focused } = layout
  const several = useSyncExternalStore(store.subscribe, () => store.getPreferences().tabs)
  const [created, setCreated] = useState<string>()
  const [over, setOver] = useState(false)
  const lifted = activeFloat(layout)
  useEffect(() => {
    if (created && (lifted || key(panes[focused]) !== created)) setCreated(undefined)
  }, [created, panes, focused, lifted])
  const { strip, indicator, mounted, current } = useViewport(layout, scroll)
  // The windows look at the columns once those have scrolled into place.
  const survey = useRef<() => void>(undefined)
  useLayoutEffect(() => survey.current?.(), [layout])
  const navigating = useRef(false)
  const beforePress = useRef<string>(undefined)
  const beforeDrag = useRef<string>(undefined)
  useLayoutEffect(() => {
    if (!navigating.current) return
    navigating.current = false
    const pane = strip.current!.parentElement!.querySelector<HTMLElement>('.pane[data-focused=true]')
    const target = pane?.querySelector<HTMLElement>('.cm-content') ?? pane
    target?.focus({ preventScroll: true })
  }, [layout])
  useEffect(() => {
    // The sidebar renames the row it is on. The map hides the columns.
    function key(e: KeyboardEvent) {
      if (e.key !== 'F2' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.defaultPrevented || e.isComposing) return
      if ((e.target as Element).closest?.('.tree, dialog') || document.querySelector('.map') && !document.querySelector('.float[data-focused=true]')) return
      e.preventDefault()
      window.dispatchEvent(new Event('lumi-rename'))
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  const { hint, handlers } = useDrop(strip, store, setLayout)
  const origin = machines.find(m => m.host === source?.host)
  const tint = source && origin ? color(origin.threads.get(source.thread), origin.status) : 'var(--accent)'

  function travel(change: (layout: Layout) => Layout) {
    navigating.current = true
    setLayout(change)
  }
  function lift(item: ThreadRef, folded = false) {
    const match = (p: Address) => same(p, item)
    // Pressing a different title temporarily focuses it. If that press
    // turned into this drag, keep the original keyboard target.
    const old = beforeDrag.current
    beforeDrag.current = undefined
    if (match(panes[focused]) || document.activeElement?.matches('.pane-lift')) navigating.current = true
    setLayout(current => {
      const next = folded ? fold(float(current, item), item) : float(current, item)
      const prior = old ? next.panes.findIndex(p => key(p) === old) : -1
      return prior < 0 ? next : focus(next, prior)
    })
  }

  function aim(e: DragEvent) {
    e.preventDefault()
    setOver(true)
  }

  const sessions = everything(layout)
  return <Lift value={lift}><div className="strip-wrap">
    {current !== undefined && current < panes.length && <StripNavigation layout={layout}
      current={current} machines={machines} choose={i => travel(state => focus(state, i))} />}
    {machines.map(index => <OpenSessions key={index.host} store={store} index={index}
      ids={sessions.flatMap(p => p.host === index.host && p.thread ? [p.thread] : []).sort().join(' ')} />)}
    <div className="strip" ref={strip} {...handlers} onDragStart={() => { beforeDrag.current = beforePress.current }}
      onDragEnd={() => { beforeDrag.current = undefined }} style={{ '--drop': tint } as CSSProperties}
      onScroll={e => scrolled(e.currentTarget.scrollLeft)} onScrollEnd={() => survey.current?.()}>
      {panes.map((pane, i) => {
        const id = key(pane)
        const index = machines.find(m => m.host === pane.host)!
        const thread = pane.thread ? index.threads.get(pane.thread) : undefined
        const active = focused === i && !lifted
        const live = mounted.has(id) || active || thread?.state === 'running' || thread?.inbox?.some(a => a.request)
        const leave = () => setLayout(close(layout, i))
        const accent = pane.thread ? color(thread, index.status) : newColor
        const drop = hint?.at !== undefined ? undefined : hint?.card === i ? hint.side === 'center' ? hint.swap ? 'swap' : 'replace' : hint.side : undefined
        return <div className="tile" key={id} data-index={i} data-auto={pane.width === null || undefined}
          style={{ '--tile-width': pane.width === null ? undefined : pane.width + 'px', '--accent': accent } as CSSProperties}
          data-drop={drop}>
          <section className="card pane" data-host={pane.host} data-thread={pane.thread ?? undefined}
            data-new={pane.thread === null || undefined} data-focused={active} tabIndex={-1}
            onPointerDownCapture={e => {
              beforePress.current = key(panes[focused])
              if (!active && !(e.target as Element).closest('.pane-lift')) setLayout(focus(layout, i))
            }}
            onFocusCapture={e => { if (!active && !e.target.closest('.pane-lift')) setLayout(focus(layout, i)) }}>
            <BlockMemory>{pane.thread === null ? <>
              <div className="pane-header">
                <strong>新建会话</strong>
                {(panes.length > 1 || tabs(pane).length > 1) && <button title="关闭" aria-label="关闭窗格" onClick={leave}><X size={15} /></button>}
              </div>
              {live && <Composer store={store} host="" autoFocus={active} onColor={onNewColor}
                onDestination={onDestination} project={project} prefill={prefill}
                onCreated={(host, thread, machine) => {
                  // Follow the message only if the keyboard is still here.
                  if (document.activeElement?.closest('.pane[data-new]')) setCreated(key({ host, thread }))
                  setLayout(current => {
                    const slot = current.panes.findIndex(p => p.thread === null)
                    const created = { host, thread, machine }
                    // The index can arrive before the create receipt. If the
                    // user has already given this thread a place, leave
                    // their layout (including the blank pane) alone.
                    if (slot < 0 || everything(current).some(p => same(p, created))) return current
                    const { focused, active } = current
                    return { ...replace(current, slot, created), focused, active }
                  })
                }} />}
            </> : !thread ? <div className="pane-header">
              <strong>等待会话信息…</strong>
              <button title="关闭" aria-label="关闭窗格" onClick={leave}><X size={15} /></button>
            </div> : live ? <Pane focused={active} host={pane.host} threadId={pane.thread} store={store} close={leave}
              autoFocus={active && (created === id || !!thread.forkMode && thread.turn === 0)}
              target={target && same(target, pane) ? target : undefined}
              anchor={anchors.get(anchorKey(pane)) ?? anchors.get(id)} remember={value => remember(anchorKey(pane), value)} />
              : <Header thread={thread} index={index} store={store} close={leave} />}</BlockMemory>
          </section>
          {(several || tabs(pane).length > 1) && <Tabs store={store} machines={machines} column={pane}
            slot={hint?.card === i && hint.side === 'tab' ? hint.at : undefined} show={item => travel(current => open(current, item))}
            close={items => travel(current => items.reduce(dismiss, current))} add={() => travel(current => tab(current, i, blank))} />}
          {drop && <div className="drop-preview" aria-hidden="true"><span>
            {drop === 'tab' ? <><AppWindow size={14} />加为标签页</> : drop === 'replace' ? <><Replace size={14} />替换</> : drop === 'swap' ? <><ArrowLeftRight size={14} />交换</>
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
    {children}
    <Floats store={store} machines={machines} state={state} target={target} survey={survey} travel={travel} />
    <div className="lift-target" aria-hidden="true" data-over={over || undefined} onDragEnter={aim} onDragOver={aim} onDragLeave={() => setOver(false)} onDrop={e => {
      e.preventDefault()
      setOver(false)
      const item = dropped(e.dataTransfer, store)
      if (item) lift(item)
    }}><PictureInPicture2 size={15} />画中画</div>
  </div></Lift>
}
