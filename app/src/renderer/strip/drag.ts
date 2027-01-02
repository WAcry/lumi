import { threadRef, type ThreadRef } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { inUse } from '../windows'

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
  const page = inUse().document, ghost = page.createElement('div')
  ghost.className = 'thread-ghost'
  ghost.style.setProperty('--marker', color || 'currentColor')
  ghost.appendChild(page.createElement('span')).textContent = name
  page.body.append(ghost)
  data.setDragImage(ghost, 18, 16)
  requestAnimationFrame(() => ghost.remove())
}

function clear() {
  source = undefined
  delete document.documentElement.dataset.draggingThread
}
export function watchDrags(page: Document) {
  page.addEventListener('dragend', clear, true)
  page.addEventListener('drop', () => setTimeout(clear), true)
}

export function dropped(data: DataTransfer, store: IndexStore) {
  const thread = data.getData(threadMime)
  if (!thread) return
  if (source) {
    const current = store.getSnapshot().find(m => m.host === source?.host)
    if (thread === source.thread && current?.connection.machine?.id === source.machine && current?.threads.has(thread)) return source
    return
  }
  const matches = store.getSnapshot().filter(m => m.threads.has(thread))
  if (matches.length === 1) return threadRef(matches[0], matches[0].threads.get(thread)!)
}
