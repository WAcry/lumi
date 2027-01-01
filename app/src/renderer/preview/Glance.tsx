import { useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import { ArrowUpRight, Columns2, PictureInPicture2 } from 'lucide-react'
import { folderName, color, status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { threadModelLabel } from '../models'
import { StatusIcon } from '../StatusIcon'
import { useSplitLabel } from '../strip/useSplitLabel'
import { Digest } from './Digest'
import { glance } from './hover'

export function Glance({ store, machines }: { store: IndexStore, machines: MachineIndex[] }) {
  const state = useSyncExternalStore(glance.subscribe, glance.getSnapshot)
  const card = useRef<HTMLDivElement>(null)
  const split = useSplitLabel()
  const index = state && machines.find(m => m.host === state.spot.host &&
    (!state.spot.machine || m.connection.machine?.id === state.spot.machine))
  const thread = index?.threads.get(state!.spot.thread)
  useLayoutEffect(() => {
    const el = card.current
    if (!el || !state) return
    // Content arrives and grows after the card is up. Keep it on screen
    // and next to its row.
    function fit() {
      const row = state!.anchor.getBoundingClientRect()
      if (!state!.anchor.isConnected) return glance.hide()
      const top = (document.querySelector('.drag-region')?.clientHeight ?? 0) + 6
      const above = state!.side === 'top'
      const before = row.left - 10 - el!.offsetWidth, beyond = row.right + 18 + el!.offsetWidth > innerWidth
      const left = above ? row.left : beyond && before > 8 ? before : row.right + 10
      el!.style.left = Math.max(8, Math.min(left, innerWidth - el!.offsetWidth - 8)) + 'px'
      // Above a row, grow upward. Growing down first would slide under the
      // pointer and count as leaving the row.
      el!.style.bottom = above ? innerHeight - row.top + 10 + 'px' : ''
      el!.style.top = above ? '' : Math.max(top, Math.min(row.top - 8, innerHeight - el!.offsetHeight - 8)) + 'px'
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    return () => observer.disconnect()
  }, [state, !!thread])
  useLayoutEffect(() => {
    if (!state) return
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      e.stopPropagation()
      glance.hide()
    }
    const press = (e: PointerEvent) => { if (!card.current?.contains(e.target as Node)) glance.hide() }
    window.addEventListener('keydown', key, true)
    window.addEventListener('pointerdown', press, true)
    return () => {
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('pointerdown', press, true)
    }
  }, [state])
  if (!state || !index || !thread) return null

  const now = Date.now()
  const current = index.connection.state === 'online' ? status(thread, now) : { icon: '', text: '离线' }
  const detail = [index.host, folderName(thread.cwd), threadModelLabel(thread), thread.archived ? '已搞定' : current.text].filter(Boolean)
  function go(event: 'lumi-open' | 'lumi-float', newPane = false) {
    glance.hide()
    window.dispatchEvent(new CustomEvent(event, { detail: { ...state!.spot, newPane } }))
  }
  return <div className="glance" ref={card} role="region" aria-label={'预览 ' + (thread.name || thread.id)} data-thread={thread.id}
    style={{ '--accent': color(thread, index.status) } as CSSProperties}
    onPointerEnter={glance.stay} onPointerLeave={glance.leave}>
    <div className="glance-head">
      <StatusIcon icon={current.icon} /><strong>{thread.name || thread.id}</strong>
    </div>
    <div className="glance-detail" title={thread.cwd}>{detail.join(' · ')}</div>
    <div className="glance-body"><Digest store={store} index={index} thread={thread} /></div>
    <div className="glance-actions">
      <button onClick={() => go('lumi-float')}><PictureInPicture2 size={14} />画中画</button>
      <button title={split.title} onClick={() => go('lumi-open', true)}><Columns2 size={14} />{split.short}</button>
      <button onClick={() => go('lumi-open')}>打开<ArrowUpRight size={14} /></button>
    </div>
  </div>
}
