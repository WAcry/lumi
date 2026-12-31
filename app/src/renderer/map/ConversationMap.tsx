import { useSplitLabel } from '../strip/useSplitLabel'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { ArrowUpRight, ChevronDown, ChevronUp, Columns2, CornerUpLeft, LocateFixed, Map as MapIcon, Minus, PictureInPicture2, Plus, Search, X } from 'lucide-react'
import { color, harnessName, instanceName, related, status, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { match } from '../commands/search'
import { plainSnippet } from '../commands/snippet'
import { threadModelLabel } from '../models'
import { usePreview } from '../preview'
import { layout, role, type Graph, type MapNode } from './layout'
import { MapCanvas } from './MapCanvas'
import './map.css'

interface Target { host: string, machine?: string, thread: string }

export function ConversationMap({ store }: { store: IndexStore }) {
  const [target, setTarget] = useState<Target>()
  useEffect(() => {
    function show(event: Event) {
      const { host, machine, thread } = (event as CustomEvent<Target>).detail
      const index = store.getSnapshot().find(m => m.host === host)
      if (!index?.threads.has(thread) || machine && machine !== index.connection.machine?.id) return
      setTarget({ host, machine: index.connection.machine?.id, thread })
    }
    window.addEventListener('lumi-map', show)
    return () => window.removeEventListener('lumi-map', show)
  }, [store])
  return target && <Chart key={JSON.stringify(target)} store={store} target={target} dismiss={() => setTarget(undefined)} />
}

function Chart({ store, target, dismiss }: { store: IndexStore, target: Target, dismiss(): void }) {
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const index = machines.find(m => m.host === target.host && m.connection.machine?.id === target.machine)
  const graph = useMemo(() => index && layout(index, target.thread, related), [index, target.thread])
  useLayoutEffect(() => { if (!graph) dismiss() }, [graph])
  return index && graph && <MapDialog store={store} index={index} graph={graph} dismiss={dismiss} />
}

function searchEntries(index: MachineIndex, graph: Graph) {
  return graph.nodes.map(node => {
    const { thread } = node
    const name = thread.name || thread.id
    const kind = role(thread)
    const fields = [name, thread.id, thread.cwd, kind, thread.sideOf && '侧聊', thread.parent && !thread.nativeAgent && '委派 子线程',
      kind === '分支' && '分叉', thread.archived && '已归档 已搞定', thread.model, threadModelLabel(thread),
      instanceName(thread.instance, index.status), harnessName(thread.harness)]
    return { node, thread, index, name, machine: index.host, rank: 0, fields: fields.map(s => s ? s.toLowerCase() : '') }
  })
}

interface Props {
  store: IndexStore
  index: MachineIndex
  graph: Graph
  dismiss(): void
}

function MapDialog({ store, index, graph, dismiss }: Props) {
  const split = useSplitLabel()
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const composing = useRef(false)
  const [zoom, setZoom] = useState(100)
  const [locate, setLocate] = useState(0)
  const [query, setQuery] = useState('')
  const [preedit, setPreedit] = useState<string>()
  const [id, setId] = useState('')
  const q = query.trim().toLowerCase()
  const searching = !!q
  const entries = useMemo(() => searching ? searchEntries(index, graph) : undefined, [index, graph, searching])
  const hits = useMemo(() => entries && match(entries, q).map(e => e.node), [entries, q])
  const matches = useMemo(() => hits && new Set(hits), [hits])
  const chosen = graph.byId.get(id)
  const selected = chosen && (!matches || matches.has(chosen)) ? chosen : hits?.[0] ?? graph.origin
  const at = hits?.indexOf(selected) ?? -1
  const empty = hits?.length === 0
  // Pin even the first implicit hit. Branches with new children may
  // change position while the user is reading a result.
  if (searching && !empty && id !== selected.thread.id) setId(selected.thread.id)
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    input.current!.focus()
    return () => el.close()
  }, [])
  function filter(value: string) {
    setQuery(value)
    setId('')
  }
  function select(n: MapNode) {
    setId(n.thread.id)
    if (matches && !matches.has(n)) setQuery('')
  }
  function jump(delta: number) {
    if (hits?.length) select(hits[(at + delta + hits.length) % hits.length])
  }
  function home() {
    filter('')
    setLocate(n => n + 1)
    viewport.current?.focus({ preventScroll: true })
  }
  function navigate(node: MapNode, newPane: boolean, picture = false) {
    const { host, connection } = index
    const detail: Target & { newPane?: boolean } = { host, machine: connection.machine?.id, thread: node.thread.id }
    if (!picture) detail.newPane = newPane
    dialog.current!.close()
    dismiss()
    window.dispatchEvent(new CustomEvent(picture ? 'lumi-preview' : 'lumi-open', { detail: picture ? { ...detail, force: true } : detail }))
  }
  function key(e: KeyboardEvent) {
    e.stopPropagation()
    if (e.nativeEvent.isComposing || composing.current || e.keyCode === 229) return
    const primary = e.ctrlKey || e.metaKey
    const editing = e.target === input.current
    const nodes = graph.nodes
    if (e.key === 'Escape') {
      if (!query) dismiss()
      else { filter(''); input.current?.focus() }
    } else if (primary && e.key.toLowerCase() === 'f') {
      input.current?.select()
    } else if (!editing && e.target !== viewport.current) return
    else if (e.key === 'Enter') {
      if (!empty && !e.repeat) navigate(selected, primary, e.shiftKey)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const delta = e.key === 'ArrowDown' ? 1 : -1
      if (hits) jump(delta)
      else select(nodes[selected.order + delta] ?? selected)
    } else if (editing && q) return
    else if (e.key === 'ArrowRight' && selected.children.length) select(selected.children[0])
    else if (e.key === 'ArrowLeft' && selected.parent) select(selected.parent)
    else if (e.key === 'Home') select(nodes[0])
    else if (e.key === 'End') select(nodes[nodes.length - 1])
    else return
    e.preventDefault()
  }

  return <dialog className="conversation-map" aria-label="Agent 地图" ref={dialog} onKeyDown={key}
    onCancel={e => { e.preventDefault(); if (!composing.current) dismiss() }}
    onPointerDown={e => { if (e.target === dialog.current) dismiss() }}>
    <div className="map-head">
      <h2><MapIcon size={18} />Agent 地图<span>{graph.nodes.length}</span></h2>
      <div className="map-search">
        <Search size={15} />
        <input ref={input} type="search" aria-label="搜索地图" placeholder="搜索会话、模型或 ID…"
          autoComplete="off" value={preedit ?? query}
          onChange={e => composing.current ? setPreedit(e.target.value) : filter(e.target.value)}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={e => { composing.current = false; setPreedit(undefined); filter(e.currentTarget.value) }} />
        {hits && <small role="status">{empty ? '无匹配' : (at + 1) + ' / ' + hits.length}</small>}
        {hits && hits.length > 1 && <>
          <button aria-label="上一个匹配" title="上一个匹配 · ↑" onClick={() => jump(-1)}><ChevronUp /></button>
          <button aria-label="下一个匹配" title="下一个匹配 · ↓" onClick={() => jump(1)}><ChevronDown /></button>
        </>}
      </div>
      <div className="map-zoom">
        <button aria-label="缩小地图" title="缩小地图" disabled={zoom <= 60} onClick={() => setZoom(zoom - 20)}><Minus /></button>
        <button aria-label="重置地图缩放" title="重置地图缩放" onClick={() => setZoom(100)}>{zoom}%</button>
        <button aria-label="放大地图" title="放大地图" disabled={zoom >= 160} onClick={() => setZoom(zoom + 20)}><Plus /></button>
      </div>
      <button aria-label="定位当前会话" title="定位当前会话" onClick={home}><LocateFixed /></button>
      <button aria-label="关闭地图" title="关闭地图 · Esc" onClick={dismiss}><X size={18} /></button>
    </div>
    <div className="map-body">
      <MapCanvas graph={graph} index={index} selected={selected} matches={matches} scale={zoom / 100}
        locate={locate} viewport={viewport} select={select} open={navigate} />
      <div className="map-preview" role="region" aria-label="会话预览">
        {empty ? <div className="map-empty">没有匹配的会话</div> : <>
          <Preview store={store} index={index} node={selected} jump={n => {
            select(n)
            viewport.current?.focus({ preventScroll: true })
          }} />
          <div className="map-actions" key={selected.thread.id}>
            <button aria-label="浮窗预览" title="浮窗预览 · Shift+Enter" onClick={() => navigate(selected, false, true)}>
              <PictureInPicture2 />
            </button>
            <button aria-label={split.title} title={split.title} onClick={() => navigate(selected, true)}>
              <Columns2 /><span>{split.title}</span>
            </button>
            <button aria-label="打开会话" title="打开会话 · Enter" onClick={() => navigate(selected, false)}>
              <ArrowUpRight /><span>打开</span>
            </button>
          </div>
        </>}
      </div>
    </div>
  </dialog>
}

function Preview({ store, index, node, jump }: {
  store: IndexStore, index: MachineIndex, node: MapNode, jump(n: MapNode): void
}) {
  const t = node.thread
  const preview = usePreview(store, index, t)
  const state = t.archived ? '已搞定' : index.connection.state === 'online' ? status(t, Date.now()).text : '状态未知'
  const parents = node.parent ? [node.parent, ...node.others] : node.others
  const model = threadModelLabel(t, harnessName(t.harness))
  return <div className="map-detail" key={t.id}>
    <h3>{t.name || t.id}</h3>
    <div className="map-summary">
      <span className="dot" style={{ background: color(t, index.status) }} />
      {[role(t), model, state].filter(Boolean).join(' · ')}
    </div>
    {parents.map(parent => {
      const p = parent.thread
      const link = p.id === t.sideOf ? '主会话' : p.id === t.parent ? '父会话'
        : t.forkMode === 'edit' ? '编辑前' : '来源'
      const label = p.name || p.id
      return <button className="map-parent" key={p.id} title={label} onClick={() => jump(parent)}>
        <CornerUpLeft size={13} />{link}<bdi>{label}</bdi>
      </button>
    })}
    <div className="map-messages">
      {preview.user && <><small>最近任务</small><p>{preview.user}</p></>}
      {preview.assistant && <><small>最近回复</small><p>{plainSnippet(preview.assistant) || preview.assistant}</p></>}
      {preview.activity && <><small>最近活动</small><p>{preview.activity}</p></>}
      {!preview.user && !preview.assistant && !preview.activity && <small>
        {preview.error || (preview.loading ? '正在读取…' : t.forkedFrom ? '分叉后还没有新消息' : '暂无消息')}
      </small>}
    </div>
  </div>
}
