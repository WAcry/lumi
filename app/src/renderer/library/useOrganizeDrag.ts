import { useEffect, useState, type DragEvent } from 'react'
import type { Catalog, Entry, Row } from '../../shared/catalog'
import { arrange, before, identity, type Group, type Library } from '../../shared/library'
import { color, mainThread, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { dragThread, dropped, source, threadMime } from '../strip/drag'
import { canFinish, eligible } from './selection'
import type { Panel } from './Organization'

const groupMime = 'application/x-lumi-group'
type Drop = 'archive' | 'pin' | 'before' | 'after' | 'join' | 'create' | 'out'
const outTarget: Row = { key: 'out', label: '移出', kind: 'more', level: 1 }
// Below the last row there is room to let go as well.
const space: Row = { key: 'space', label: '移出', kind: 'more', level: 1 }
const pinTarget: Row = { key: 'pin', label: '置顶', kind: 'pinned', level: 1 }
const doneTarget: Row = { key: 'done', label: '已搞定', kind: 'more', level: 1 }
const movable = ({ thread }: Entry) => mainThread(thread) && !thread.snoozedUntil

export function useOrganizeDrag(store: IndexStore, library: Library, machines: MachineIndex[], data: Catalog,
  show: (panel: Panel) => void) {
  const [drag, setDrag] = useState('')
  const [hint, setHint] = useState<{ key: string, drop: Drop }>()
  const entry = (key: string) => data.items.get(key)
  const groupOf = (item?: Entry) => item && library.groups.find(g => g.id === item.family)
  useEffect(() => {
    function clear() { setDrag(''); setHint(undefined) }
    // The target can be there for this drag alone. Let it take the drop.
    const drop = () => void setTimeout(clear)
    // A conversation can come from anywhere in the window.
    const start = () => { if (source) setDrag(source.machine + '/' + source.thread) }
    document.addEventListener('dragstart', start)
    document.addEventListener('dragend', clear, true)
    document.addEventListener('drop', drop, true)
    return () => {
      document.removeEventListener('dragstart', start)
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
    const from = source && entry(source.machine + '/' + source.thread)
    if (row === doneTarget) return from && canFinish(from) ? 'archive' : undefined
    if (row.parent === 'pinned') return from?.thread.pinned ? side() : 'pin'
    if (!from || row.key === from.key) return
    const placed = from.thread.pinned || movable(from) && !!groupOf(from)
    if (row === outTarget || row === space) return placed ? 'out' : undefined
    const group = row.group ?? library.groups.find(g => g.id === row.parent)
    if (group) return movable(from) && (from.thread.pinned || group.id !== from.family) ? 'join' : undefined
    // Anywhere among the projects takes it out of the pins and its group. It
    // can only go back to its own project.
    if (placed) return row.kind === 'project' || row.kind === 'recent' || row.kind === 'thread' && row.parent !== 'snoozed' ? 'out' : undefined
    return row.kind === 'thread' && row.item && movable(from) && eligible(row.item) ? 'create' : undefined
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
    const item = index && entry(identity(index, ref.thread))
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
    if (action === 'create' && row.item) {
      return show({ page: 'create', entries: [row.item, item], point: { x: event.clientX, y: event.clientY } })
    }
    // A side chat can be pinned, but has no place of its own.
    const now = movable(item) ? groupOf(item) : undefined
    // The target above the list takes one step at a time: a pinned one goes
    // back to its group.
    const group = action === 'join' ? row.group ?? library.groups.find(g => g.id === row.parent)
      : row === outTarget && item.thread.pinned ? now : undefined
    if (group === now) return store.pin(ref, false)
    const label = group ? '已移到 ' + group.name : '已移出 ' + now!.name
    // The group may be gone before the machine has answered.
    const change = (prev: Library) => arrange(prev, store.getSnapshot(), new Set([item.key]), prev.groups.find(g => g.id === group?.id))
    if (item.thread.pinned) store.regroup(ref, label, change)
    else store.organize(label, change)
  }
  // Show where it goes back to, wherever the pointer is.
  function home(row: Row) {
    const from = entry(drag), above = hint?.key === outTarget.key
    const group = from?.thread.pinned && movable(from) && groupOf(from)
    if (row === outTarget) return above || !group
    if (!from || !movable(from)) return false
    return group && above ? row.group?.id === group.id : row.kind === 'recent' || row.kind === 'project' && row.key === from.project
  }
  function handlers(row: Row) {
    return {
      'data-drop': (hint?.drop === 'out' ? home(row) : hint?.key === row.key) ? hint!.drop : undefined,
      onDragStart(e: DragEvent) {
        if (row.group) e.dataTransfer.setData(groupMime, row.group.id)
        else if (row.item) {
          const { thread, index } = row.item
          return dragThread(e.dataTransfer, store, index.host, thread.id, thread.name, color(thread, index.status))
        } else return
        setDrag(row.key)
      },
      onDragOver(e: DragEvent) {
        const drop = accept(row, e)
        if (!drop) return setHint(undefined)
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
  const { onDragOver, onDragLeave, onDrop: release } = handlers(space)
  const empty = (run: (e: DragEvent) => void) => (e: DragEvent) => { if (!(e.target as Element).closest('.row')) run(e) }
  const dragged = entry(drag), group = groupOf(dragged)
  return { drag, handlers, pin: handlers(pinTarget), archive: handlers(doneTarget), done: !!dragged && canFinish(dragged),
    pinned: !!dragged?.thread.pinned, out: handlers(outTarget),
    space: { onDragOver: empty(onDragOver), onDragLeave: empty(onDragLeave), onDrop: empty(release) },
    leave: dragged?.thread.pinned ? '取消置顶' : dragged && movable(dragged) && group ? '移出 ' + group.name : undefined }
}
