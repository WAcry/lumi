import { useEffect, useState, type DragEvent } from 'react'
import type { Catalog, Row } from '../../shared/catalog'
import { arrange, before, identity, type Group, type Library } from '../../shared/library'
import { color, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { dragThread, dropped, source, threadMime } from '../strip/drag'
import { canFinish, eligible } from './selection'
import type { Panel } from './Organization'

const groupMime = 'application/x-lumi-group'
type Drop = 'archive' | 'pin' | 'before' | 'after' | 'join' | 'create' | 'detach'
const pinTarget: Row = { key: 'pin', label: '置顶', kind: 'pinned', level: 1 }
const doneTarget: Row = { key: 'done', label: '已搞定', kind: 'more', level: 1 }

export function useOrganizeDrag(store: IndexStore, library: Library, machines: MachineIndex[], data: Catalog,
  show: (panel: Panel) => void) {
  const [drag, setDrag] = useState('')
  const [hint, setHint] = useState<{ key: string, drop: Drop }>()
  useEffect(() => {
    function clear() { setDrag(''); setHint(undefined) }
    // The target can be there for this drag alone. Let it take the drop.
    const drop = () => void setTimeout(clear)
    document.addEventListener('dragend', clear, true)
    document.addEventListener('drop', drop, true)
    return () => {
      document.removeEventListener('dragend', clear, true)
      document.removeEventListener('drop', drop, true)
    }
  }, [])
  function accept(row: Row, event: DragEvent): Drop | undefined {
    const { types } = event.dataTransfer
    const side = () => {
      const box = event.currentTarget.getBoundingClientRect()
      return event.clientY < box.top + box.height / 2 ? 'before' : 'after'
    }
    if (types.includes(groupMime)) return row.group && row.group.id !== drag ? side() : undefined
    if (!types.includes(threadMime)) return
    if (row.kind === 'pinned') return 'pin'
    const from = source && data.items.get(source.machine + '/' + source.thread)
    if (row === doneTarget) return from && canFinish(from) ? 'archive' : undefined
    if (row.parent === 'pinned') return from?.thread.pinned ? side() : 'pin'
    if (from && (!eligible(from) || row.key === from.key)) return
    if (row.group) return row.group.id === from?.family ? undefined : 'join'
    if (row.kind === 'recent' || row.kind === 'project' && from?.project === row.project?.id) return 'detach'
    if (row.kind !== 'thread' || !row.item || !eligible(row.item)) return
    return row.parent?.startsWith('group:') ? 'join' : 'create'
  }
  function reorder(groupId: string, target: Group, after: boolean) {
    store.organize('已调整分组顺序', prev => {
      const groups = prev.groups.filter(g => g.id !== groupId)
      const moving = prev.groups.find(g => g.id === groupId)
      if (!moving || !groups.includes(target)) return prev
      groups.splice(groups.indexOf(target) + Number(after), 0, moving)
      return { ...prev, groups }
    }, true)
  }
  function onDrop(row: Row, event: DragEvent) {
    const action = accept(row, event)
    if (!action) return
    event.preventDefault()
    const groupId = event.dataTransfer.getData(groupMime)
    if (groupId && row.group) return reorder(groupId, row.group, action === 'after')
    const ref = dropped(event.dataTransfer, store)
    if (!ref) return
    if (action === 'pin') return store.pin(ref)
    const index = machines.find(m => m.host === ref.host && m.connection.machine?.id === ref.machine)
    const item = index && data.items.get(identity(index, ref.thread))
    if (!item || (item.thread.triageVersion ?? 0) !== ref.expected) {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: '会话状态已更新，请重新选择' }))
      return
    }
    if (action === 'archive') return store.archive(ref, true)
    if (action === 'before' || action === 'after') {
      if (!item.thread.pinned || row.item?.key === item.key) return
      const order = data.pinned.map(t => t.key).filter(k => k !== item.key)
      const at = order.indexOf(row.key) + Number(action === 'after')
      store.organize('已调整置顶顺序', prev => ({ ...prev, pins: before(order, item.key, order[at]) }), true)
      return
    }
    if (!eligible(item) || item.key === row.item?.key) return
    if (action === 'create' && row.item) {
      return show({ page: 'create', entries: [row.item, item], point: { x: event.clientX, y: event.clientY } })
    }
    const group = row.group ?? library.groups.find(g => g.id === row.parent)
    store.organize(group ? '已移到 ' + group.name : '已移出分组', prev => arrange(prev, machines, new Set([item.key]), group))
  }
  function handlers(row: Row) {
    return {
      'data-drop': hint?.key === row.key ? hint.drop : undefined,
      onDragStart(e: DragEvent) {
        if (row.group) e.dataTransfer.setData(groupMime, row.group.id)
        else if (row.item) {
          const { thread, index } = row.item
          dragThread(e.dataTransfer, store, index.host, thread.id, thread.name, color(thread, index.status))
        } else return
        setDrag(row.key)
      },
      onDragOver(e: DragEvent) {
        const drop = accept(row, e)
        if (!drop) return
        e.preventDefault()
        if (hint?.key !== row.key || hint.drop !== drop) setHint({ key: row.key, drop })
      },
      onDragLeave(e: DragEvent) {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) {
          setHint(prev => prev?.key === row.key ? undefined : prev)
        }
      },
      onDrop(e: DragEvent) { onDrop(row, e) },
    }
  }
  const dragged = drag && data.items.get(drag)
  return { drag, handlers, pin: handlers(pinTarget), archive: handlers(doneTarget), done: !!dragged && canFinish(dragged) }
}
