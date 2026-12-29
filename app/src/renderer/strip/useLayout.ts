import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { IndexStore } from '../indexStore'
import type { Anchor } from '../threadStore'
import { initial, key, restore, type Layout, type Pane } from './layout'

interface Saved extends Layout {
  panes: (Pane & { anchor?: Anchor })[]
  scroll: number
}

export function useLayout(store: IndexStore, online: boolean) {
  const [empty] = useState(initial)
  const [layout, setLayout] = useState(empty)
  const [loading, setLoading] = useState(true)
  const anchors = useRef(new Map<string, Anchor>())
  const scroll = useRef(0)
  const pending = useRef<number>(undefined)
  const current = useRef(layout)

  useEffect(() => {
    if (!loading || !online) return
    let active = true
    store.bridge.command<Saved | null>('', 'prefs.get', { key: 'layout' }).then(value => {
      if (!active) return
      if (value?.panes?.length && current.current === empty) {
        const saved = restore(value, store.getSnapshot().map(m => m.host))
        for (const pane of value.panes) if (pane.anchor) anchors.current.set(key(pane), pane.anchor)
        scroll.current = value.scroll
        setLayout(saved)
      }
      setLoading(false)
    }, () => {
      if (!active) return
      setLoading(false)
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: '读取布局失败' }))
    })
    return () => { active = false }
  }, [store, loading, online, empty])

  function flush() {
    if (pending.current === undefined || !online || loading) return
    clearTimeout(pending.current)
    pending.current = undefined
    const { panes, focused } = current.current
    const value: Saved = {
      panes: panes.map(p => ({ ...p, anchor: anchors.current.get(key(p)) })), focused, scroll: scroll.current,
    }
    store.bridge.command('', 'prefs.put', { key: 'layout', value }).catch(() => {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: '保存布局失败' }))
    })
  }
  function schedule() {
    clearTimeout(pending.current)
    pending.current = window.setTimeout(flush, 500)
  }
  useLayoutEffect(() => {
    current.current = layout
    if (loading || layout === empty) return
    const open = new Set(layout.panes.map(key))
    for (const id of anchors.current.keys()) if (!open.has(id)) anchors.current.delete(id)
    schedule()
  }, [layout, loading, online, empty])
  useEffect(() => {
    window.addEventListener('pagehide', flush)
    return () => window.removeEventListener('pagehide', flush)
  }, [online, loading])

  return {
    layout, setLayout, loading: loading && layout === empty, anchors: anchors.current, scroll: scroll.current,
    scrolled(left: number) {
      scroll.current = left
      schedule()
    },
    remember(id: string, anchor?: Anchor) {
      if (!anchor && !anchors.current.has(id)) return
      if (anchor) anchors.current.set(id, anchor)
      else anchors.current.delete(id)
      schedule()
    },
  }
}
