import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import type { IndexStore } from '../indexStore'
import type { Anchor } from '../threadStore'
import { anchorKey, bindLayout, editLayout, initial, key, type Layout, type Pane, type Stowed } from './layout'

export const sidebarWidth = { min: 200, initial: 240, max: 400 }
export function fitSidebar(width: number) {
  return Math.min(sidebarWidth.max, Math.max(sidebarWidth.min, Math.round(width)))
}

interface Saved extends Layout {
  panes: (Pane & { anchor?: Anchor })[]
  stowed?: (Stowed & { anchor?: Anchor })[]
  scroll: number
  sidebar: { width: number, collapsed: boolean }
}

function routes(store: IndexStore) {
  const machines = store.getSnapshot()
  const hosts = machines.map(m => m.host)
  const identities = new Map<string, string>()
  for (const { host, connection } of machines) {
    if (connection.state === 'online' && connection.machine) identities.set(host, connection.machine.id)
  }
  return { hosts, identities, connecting: machines.some(m => m.host && !m.connection.machine) }
}

export function useLayout(store: IndexStore, online: boolean) {
  const [empty] = useState(initial)
  const [previous, setSaved] = useState(empty)
  const bindings = routes(store)
  const signature = JSON.stringify([bindings.hosts, [...bindings.identities], bindings.connecting])
  const { visible: layout, retained } = useMemo(() => bindLayout(previous, bindings), [previous, signature])
  if (retained !== previous) setSaved(retained)
  const setLayout = useCallback((change: SetStateAction<Layout>) => {
    const bindings = routes(store)
    setSaved(prev => editLayout(prev, bindings, change))
  }, [store])
  const [width, setWidth] = useState(sidebarWidth.initial)
  const [collapsed, setCollapsed] = useState(false)
  const sidebar = useRef({ width, collapsed })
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
        for (const pane of value.panes.concat(Array.isArray(value.stowed) ? value.stowed : [])) {
          if (pane?.anchor) anchors.current.set(anchorKey(pane), pane.anchor)
        }
        scroll.current = value.scroll
        if (value.sidebar) {
          setWidth(fitSidebar(value.sidebar.width))
          setCollapsed(value.sidebar.collapsed)
        }
        setSaved({ panes: value.panes, focused: value.focused, stowed: value.stowed })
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
    const { panes, focused, stowed } = current.current
    const withAnchor = <P extends Pane>(p: P) => ({ ...p, anchor: anchors.current.get(anchorKey(p)) })
    const value: Saved = {
      panes: panes.map(withAnchor), stowed: stowed?.map(withAnchor), focused, scroll: scroll.current, sidebar: sidebar.current,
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
    current.current = retained
    const changed = width !== sidebar.current.width || collapsed !== sidebar.current.collapsed
    sidebar.current = { width, collapsed }
    if (loading || layout === empty && !changed && pending.current === undefined) return
    const open = new Set<string>()
    for (const pane of retained.panes.concat(retained.stowed ?? [])) {
      const id = anchorKey(pane)
      open.add(id)
      const legacy = anchors.current.get(key(pane))
      if (legacy && !anchors.current.has(id)) anchors.current.set(id, legacy)
    }
    for (const id of anchors.current.keys()) if (!open.has(id)) anchors.current.delete(id)
    schedule()
  }, [layout, retained, loading, online, empty, width, collapsed])
  useEffect(() => {
    window.addEventListener('pagehide', flush)
    window.addEventListener('lumi-flush', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('lumi-flush', flush)
    }
  }, [online, loading])

  return {
    layout, setLayout, width, setWidth, collapsed, setCollapsed, loading: loading && layout === empty, anchors: anchors.current, scroll: scroll.current,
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
