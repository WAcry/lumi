import { useEffect, type RefObject } from 'react'
import { identity, type Origin } from '../../shared/library'
import type { Summary } from '../../shared/messages'
import type { LibraryStore } from './store'
import { viewOf } from '../windows'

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
    const pane = el.closest<HTMLElement>('.pane'), view = viewOf(el), page = view.document
    // A window on the desktop can be watched while another app has the keyboard.
    const looking = () => !page.hidden && (page.hasFocus() && active ||
      (page.hasFocus() || view !== window) && !!pane?.matches(':hover:not([data-folded])'))
    let timer: number | undefined
    let paneVisible = false, replyVisible = false
    // React may unmount a modal without a native close event. Only watch
    // its removal while an otherwise visible unread reply is behind it.
    const blocker = new MutationObserver(schedule)
    function schedule() {
      clearTimeout(timer)
      blocker.disconnect()
      if (!paneVisible || !replyVisible || !looking()) return
      const dialog = page.querySelector('dialog[open]')
      if (dialog) {
        blocker.observe(dialog, { attributes: true, attributeFilter: ['open'] })
        for (let node = dialog.parentElement; node; node = node.parentElement) {
          blocker.observe(node, { childList: true })
        }
        return
      }
      timer = window.setTimeout(() => {
        if (page.querySelector('dialog[open]')) return schedule()
        if (reply?.isConnected && looking()) library.markRead([[key, at!]])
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
    view.addEventListener('focus', schedule)
    view.addEventListener('blur', schedule)
    page.addEventListener('visibilitychange', schedule)
    return () => {
      observer.disconnect()
      blocker.disconnect()
      clearTimeout(timer)
      for (const type of ['pointerover', 'pointerleave']) pane?.removeEventListener(type, schedule)
      view.removeEventListener('focus', schedule)
      view.removeEventListener('blur', schedule)
      page.removeEventListener('visibilitychange', schedule)
    }
  }, [record, box, at, key, library, active])
}
