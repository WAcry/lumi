import { useEffect, type RefObject } from 'react'
import { identity, type Origin } from '../../shared/library'
import type { Summary } from '../../shared/messages'
import type { LibraryStore } from './store'

// The summary may run ahead of the transcript after reconnect. A glance at
// the map, an offscreen column or an old search result must not clear dots.
// In view isn't read yet when several are. It takes the keyboard or the
// pointer, except in a window that only opens under the pointer.
export function useRead(library: LibraryStore, origin: Origin, thread: Summary,
  box: RefObject<HTMLElement | null>, active: boolean, record?: string) {
  const key = identity(origin, thread.id)
  const at = thread.replyAt
  useEffect(() => {
    const el = box.current
    if (!el || !at || !record || library.getSnapshot().read.get(key) === at) return
    const reply = el.querySelector<HTMLElement>('.record[data-id="' + CSS.escape(record) + '"]')
    if (!reply) return
    const pane = el.closest<HTMLElement>('.pane')
    let timer: number | undefined
    let paneVisible = false, replyVisible = false
    // React may unmount a modal without a native close event. Only watch
    // its removal while an otherwise visible unread reply is behind it.
    const blocker = new MutationObserver(schedule)
    function schedule() {
      clearTimeout(timer)
      blocker.disconnect()
      if (!paneVisible || !replyVisible || !document.hasFocus() || document.hidden || !active && !pane?.matches(':hover:not([data-folded])')) return
      const dialog = document.querySelector('dialog[open]')
      if (dialog) {
        blocker.observe(dialog, { attributes: true, attributeFilter: ['open'] })
        for (let node = dialog.parentElement; node; node = node.parentElement) {
          blocker.observe(node, { childList: true })
        }
        return
      }
      timer = window.setTimeout(() => {
        if (document.querySelector('dialog[open]')) return schedule()
        if (reply?.isConnected && document.hasFocus() && !document.hidden) library.markRead([[key, at!]])
      }, 450)
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target === el) paneVisible = entry.intersectionRatio >= .5
        else replyVisible = entry.isIntersecting && entry.intersectionRatio > 0
      }
      schedule()
    }, { threshold: [0, .00001, .5] })
    // Long replies can extend far past the viewport. Only the pane needs
    // to be at least half visible. The actual reply must be on screen.
    observer.observe(el)
    observer.observe(reply)
    // Also while it moves about: a folded window may have been pinned open.
    for (const type of ['pointerover', 'pointerleave']) pane?.addEventListener(type, schedule)
    window.addEventListener('focus', schedule)
    window.addEventListener('blur', schedule)
    document.addEventListener('visibilitychange', schedule)
    return () => {
      observer.disconnect()
      blocker.disconnect()
      clearTimeout(timer)
      for (const type of ['pointerover', 'pointerleave']) pane?.removeEventListener(type, schedule)
      window.removeEventListener('focus', schedule)
      window.removeEventListener('blur', schedule)
      document.removeEventListener('visibilitychange', schedule)
    }
  }, [record, box, at, key, library, active])
}
