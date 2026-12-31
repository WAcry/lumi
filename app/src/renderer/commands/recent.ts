import { useEffect, useLayoutEffect, useState } from 'react'
import type { IndexStore } from '../indexStore'
import { same, type Address } from '../strip/layout'

export function useRecent(store: IndexStore, online: boolean, selected: Address) {
  const [recent, setRecent] = useState<Address[]>([])
  const [ready, setReady] = useState(false)
  const { host, thread, machine } = selected
  useLayoutEffect(() => {
    if (!thread) return
    setRecent(prev => prev[0]?.host === host && prev[0].machine === machine && prev[0].thread === thread
      ? prev : [{ host, thread, machine }, ...prev.filter(item => !same(item, selected))].slice(0, 50))
  }, [host, thread, machine])
  useEffect(() => {
    if (!online || ready) return
    let active = true
    store.bridge.command<Address[] | null>('', 'prefs.get', { key: 'recent' }).then(items => {
      if (!active) return
      if (Array.isArray(items)) setRecent(prev => {
        const combined = prev.slice()
        for (const item of items) {
          if (combined.length >= 50) break
          if (typeof item?.host === 'string' && typeof item.thread === 'string' &&
              !combined.some(p => same(item, p))) combined.push(item)
        }
        return combined
      })
      setReady(true)
    }, () => window.dispatchEvent(new CustomEvent('lumi-error', { detail: '读取最近线程失败' })))
    return () => { active = false }
  }, [store, online, ready])
  useEffect(() => {
    if (!online || !ready || !recent.length) return
    function save() {
      clearTimeout(timer)
      store.bridge.command('', 'prefs.put', { key: 'recent', value: recent }).catch(() =>
        window.dispatchEvent(new CustomEvent('lumi-error', { detail: '保存最近线程失败' })))
    }
    const timer = window.setTimeout(save, 500)
    window.addEventListener('pagehide', save)
    window.addEventListener('lumi-flush', save)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pagehide', save)
      window.removeEventListener('lumi-flush', save)
    }
  }, [store, online, ready, recent])
  return recent
}
