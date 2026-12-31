import { threadRef, type ThreadRef } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'

export const threadMime = 'application/x-lumi-thread'

// The drag store is protected until drop. Keep the source machine in this
// window so id-only drags still have the right colour and host.
export let source: ThreadRef | undefined
export function dragThread(data: DataTransfer, store: IndexStore, host: string, thread: string, name?: string, color?: string) {
  const index = store.getSnapshot().find(m => m.host === host)
  const item = index?.threads.get(thread)
  if (!index || !item) return
  data.setData(threadMime, thread)
  source = threadRef(index, item)
  document.documentElement.dataset.draggingThread = ''
  if (!name) return
  // A full-width header dragged over another column can hide the drop target.
  const ghost = document.createElement('div')
  ghost.className = 'thread-ghost'
  ghost.style.setProperty('--marker', color || 'currentColor')
  ghost.appendChild(document.createElement('span')).textContent = name
  document.body.append(ghost)
  data.setDragImage(ghost, 18, 16)
  requestAnimationFrame(() => ghost.remove())
}

function clear() {
  source = undefined
  delete document.documentElement.dataset.draggingThread
}
document.addEventListener('dragend', clear, true)
document.addEventListener('drop', () => setTimeout(clear), true)

export function dropped(data: DataTransfer, store: IndexStore) {
  const thread = data.getData(threadMime)
  if (thread === source?.thread) return source
  const machine = store.getSnapshot().find(m => m.threads.has(thread))
  if (machine) return threadRef(machine, machine.threads.get(thread)!)
}
