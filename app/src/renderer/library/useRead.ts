import { useEffect, type RefObject } from 'react'
import { identity, type Origin } from '../../shared/library'
import type { Summary } from '../../shared/messages'
import type { LibraryStore } from './store'

// The summary may run ahead of the transcript after reconnect. A glance at
// the map, an offscreen column or an old search result must not clear dots.
export function useRead(library: LibraryStore, origin: Origin, thread: Summary,
  box: RefObject<HTMLElement | null>, record?: string) {
  const key = identity(origin, thread.id)
  const at = thread.replyAt
  useEffect(() => {
    const el = box.current
    if (!el || !at || !record || library.getSnapshot().read.get(key) === at) return
    const reply = el.querySelector<HTMLElement>('.record[data-id="' + CSS.escape(record) + '"]')
    if (!reply) return
    let timer: number | undefined
    let paneVisible = false, replyVisible = false
    function schedule() {
      clearTimeout(timer)
      if (!paneVisible || !replyVisible || !document.hasFocus() || document.querySelector('dialog[open]')) return
      timer = window.setTimeout(() => {
        if (reply?.isConnected && document.hasFocus() && !document.querySelector('dialog[open]')) library.markRead(key, at!)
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
    window.addEventListener('focus', schedule)
    window.addEventListener('blur', schedule)
    document.addEventListener('close', schedule, true)
    return () => {
      observer.disconnect()
      clearTimeout(timer)
      window.removeEventListener('focus', schedule)
      window.removeEventListener('blur', schedule)
      document.removeEventListener('close', schedule, true)
    }
  }, [record, box, at, key, library])
}
