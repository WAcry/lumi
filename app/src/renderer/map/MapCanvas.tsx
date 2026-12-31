import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from 'react'
import { Bot, GitFork, MessageCircle, MessagesSquare, PencilLine, Workflow } from 'lucide-react'
import { color, status, type MachineIndex } from '../../shared/sidebar'
import { alternate, ancestors, connector, extent, nodeHeight, nodeWidth, role, x, y, type Graph, type MapNode } from './layout'

const icons = {
  主会话: MessagesSquare, 原生子代理: Bot, 子线程: Workflow, 分支: GitFork, 侧聊: MessageCircle, 修订版本: PencilLine,
}

interface Props {
  index: MachineIndex
  graph: Graph
  selected: MapNode
  matches?: Set<MapNode>
  scale: number
  locate: number
  viewport: RefObject<HTMLDivElement | null>
  select(node: MapNode): void
  open(node: MapNode, beside: boolean, picture?: boolean): void
}

export function MapCanvas({ index, graph, selected, matches, scale, locate, viewport, select, open }: Props) {
  const [bounds, setBounds] = useState({ left: 0, right: 0, top: 0, bottom: 0 })
  const path = useMemo(() => ancestors(selected), [selected])
  const highlight = useMemo(() => [...path].map(connector).join(''), [path])
  const lines = useMemo(() => ({
    tree: graph.nodes.map(connector).join(''),
    other: graph.nodes.flatMap(n => n.others.map(p => alternate(n, p))).join(''),
  }), [graph])
  function measure() {
    const el = viewport.current!
    setBounds({
      left: el.scrollLeft / scale - nodeWidth, top: el.scrollTop / scale - 2 * nodeHeight,
      right: (el.scrollLeft + el.clientWidth) / scale + nodeWidth,
      bottom: (el.scrollTop + el.clientHeight) / scale + 2 * nodeHeight,
    })
  }
  useLayoutEffect(() => {
    const el = viewport.current!
    function reveal() {
      // Work in canvas coordinates. The dialog scales in on open, so using
      // screen rectangles can miss a distant node by several columns.
      const left = x(selected) * scale, top = y(selected) * scale
      const width = nodeWidth * scale, height = nodeHeight * scale
      if (left < el.scrollLeft + 6 || left + width > el.scrollLeft + el.clientWidth - 6) {
        el.scrollLeft = left + (width - el.clientWidth) / 2
      }
      if (top < el.scrollTop + 6 || top + height > el.scrollTop + el.clientHeight - 6) {
        el.scrollTop = top + (height - el.clientHeight) / 2
      }
      measure()
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(el)
    return () => observer.disconnect()
  }, [selected.thread.id, selected.row, selected.depth, scale, locate])

  const drag = useRef<{ x: number, y: number }>(undefined)
  function start(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || e.pointerType === 'touch') return
    const el = e.currentTarget
    el.focus({ preventScroll: true })
    if ((e.target as Element).closest('button')) return
    drag.current = { x: e.clientX + el.scrollLeft, y: e.clientY + el.scrollTop }
    el.setPointerCapture(e.pointerId)
  }
  function pan(e: PointerEvent<HTMLDivElement>) {
    if (drag.current && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.scrollTo(drag.current.x - e.clientX, drag.current.y - e.clientY)
    }
  }

  const visible = graph.nodes.filter(n => n === selected || x(n) + nodeWidth >= bounds.left &&
    x(n) <= bounds.right && y(n) + nodeHeight >= bounds.top && y(n) <= bounds.bottom)
  const now = Date.now()
  return <div className="map-viewport" ref={viewport} tabIndex={0} role="tree" aria-label="会话关系图"
    aria-activedescendant={'map-node-' + selected.order} onScroll={measure} onPointerDown={start} onPointerMove={pan}
    onLostPointerCapture={() => { drag.current = undefined }}>
    <div className="map-surface" style={{ ...extent(graph), zoom: scale }}>
      <svg className="map-lines" aria-hidden="true">
        <path d={lines.tree} />
        <path className="map-alternate" d={lines.other} />
        <path className="map-path" d={highlight} />
      </svg>
      {visible.map(n => {
        const t = n.thread, kind = role(t), Icon = icons[kind]
        const current = n === graph.origin, chosen = n === selected
        const label = t.name || t.id
        const state = t.archived ? { text: '已搞定', icon: 'archived' } : index.connection.state === 'online'
          ? status(t, now) : { text: '状态未知', icon: 'offline' }
        const tint = color(t, index.status)
        return <button key={t.id} className="map-node" role="treeitem" tabIndex={-1}
          aria-level={n.depth + 1} aria-selected={chosen} aria-current={current || undefined}
          id={'map-node-' + n.order}
          data-thread={t.id} data-ancestor={path.has(n) || undefined} data-icon={state.icon}
          data-match={matches?.has(n)} title={[label, kind, state.text].filter(Boolean).join(' · ') + '\nShift + 点击预览'}
          style={{ left: x(n), top: y(n), width: nodeWidth, height: nodeHeight }}
          onMouseDown={e => e.preventDefault()}
          onClick={e => {
            if (e.shiftKey) open(n, false, true)
            else if (e.ctrlKey || e.metaKey) open(n, true)
            else select(n)
          }}
          onDoubleClick={() => open(n, false)}
          onAuxClick={e => { if (e.button === 1) open(n, true) }}>
          <span className="map-icon" style={{ color: 'color-mix(in srgb, ' + tint + ' 78%, var(--ink))' }}><Icon /></span>
          <span className="map-label">
            <bdi>{label}</bdi>
            <small>{kind}{current && <strong>当前</strong>}{state.icon && <span>{state.text}</span>}</small>
          </span>
          {n.children.length > 0 && <span className="map-count">{n.children.length}</span>}
        </button>
      })}
    </div>
  </div>
}
