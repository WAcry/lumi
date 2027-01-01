import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import type { IndexStore } from '../indexStore'
import type { Anchor } from '../threadStore'
import { anchorKey, bindLayout, editLayout, everything, initial, key, type Float, type Layout, type Pane, type Stowed } from './layout'

export const sidebarWidth = { min: 200, initial: 260, max: 400 }
export function fitSidebar(width: number) {
  return Math.min(sidebarWidth.max, Math.max(sidebarWidth.min, Math.round(width)))
}

interface Saved extends Layout {
  panes: (Pane & { anchor?: Anchor })[]
  stowed?: (Stowed & { anchor?: Anchor })[]
  floats?: (Float & { anchor?: Anchor })[]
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
  return { hosts, identities, connecting: machines.some(m => m.host && m.connection.state !== 'online') }
}

export function useLayout(store: IndexStore, online: boolean) {
  const [empty] = useState(initial)
  const [previous, setSaved] = useState(empty)
  const bindings = routes(store)
  const signature = JSON.stringify([bindings.hosts, [...bindings.identities], bindings.connecting])
  const { visible: layout, retained } = useMemo(() => bindLayout(previous, bindings), [previous, signature])
  if (retained !== previous) setSaved(retained)
  // Users can invoke New or select a search result before the preferences
  // reply arrives. Replay those actions against the actual saved workspace.
  const early = useRef<SetStateAction<Layout>[] | undefined>([])
  const setLayout = useCallback((change: SetStateAction<Layout>) => {
    if (early.current) {
      early.current.push(change)
      return
    }
    const bindings = routes(store)
    setSaved(prev => editLayout(prev, bindings, change))
  }, [store])
  const [width, setWidth] = useState(sidebarWidth.initial)
  const [collapsed, setCollapsed] = useState(false)
  const sidebar = useRef({ width, collapsed })
  const [loading, setLoading] = useState(true)
  const anchors = useRef(new Map<string, Anchor>())
  const scroll = useRef<number | null>(0)
  const pending = useRef<number>(undefined)
  const current = useRef(layout)

  useEffect(() => {
    if (!loading || !online) return
    let active = true
    function ready(value?: Saved | null) {
      if (!active) return
      let next = empty
      const actions = early.current ?? []
      early.current = undefined
      if (value?.panes?.length) {
        for (const pane of everything(value) as (Pane & { anchor?: Anchor })[]) {
          if (pane?.anchor) anchors.current.set(anchorKey(pane), pane.anchor)
        }
        const activePane = value.panes[value.focused]
        if (activePane?.anchor) anchors.current.set(anchorKey(activePane), activePane.anchor)
        scroll.current = actions.length ? null : value.scroll
        if (value.sidebar) {
          setWidth(prev => prev === sidebarWidth.initial ? fitSidebar(value.sidebar.width) : prev)
          setCollapsed(prev => prev || value.sidebar.collapsed)
        }
        next = { panes: value.panes, focused: value.focused, stowed: value.stowed, floats: value.floats, active: value.active }
      }
      const bindings = routes(store)
      for (const action of actions) next = editLayout(next, bindings, action)
      setSaved(next)
      setLoading(false)
    }
    store.bridge.command<Saved | null>('', 'prefs.get', { key: 'layout' }).then(ready, () => {
      if (!active) return
      ready()
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: '读取布局失败' }))
    })
    return () => { active = false }
  }, [store, loading, online, empty])

  function flush() {
    if (pending.current === undefined || !online || loading) return
    clearTimeout(pending.current)
    pending.current = undefined
    const { panes, focused, stowed, floats, active } = current.current
    const withAnchor = <P extends Pane>(p: P) => ({ ...p, anchor: anchors.current.get(anchorKey(p)) })
    const value: Saved = {
      panes: panes.map(withAnchor), stowed: stowed?.map(withAnchor), floats: floats?.map(withAnchor), focused, active, scroll: scroll.current ?? 0, sidebar: sidebar.current,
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
    for (const pane of everything(retained)) {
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
    layout, setLayout, width, setWidth, collapsed, setCollapsed, loading, anchors: anchors.current, scroll: scroll.current,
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
