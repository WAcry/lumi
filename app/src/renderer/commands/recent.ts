import { useEffect, useLayoutEffect, useState } from 'react'
import type { IndexStore } from '../indexStore'
import { key, type Address } from '../strip/layout'

export function useRecent(store: IndexStore, online: boolean, selected: Address) {
  const [recent, setRecent] = useState<Address[]>([])
  const [ready, setReady] = useState(false)
  const { host, thread } = selected
  useLayoutEffect(() => {
    if (!thread) return
    setRecent(prev => prev[0]?.host === host && prev[0].thread === thread
      ? prev : [{ host, thread }, ...prev.filter(item => key(item) !== key(selected))].slice(0, 50))
  }, [host, thread])
  useEffect(() => {
    if (!online || ready) return
    let active = true
    store.bridge.command<Address[] | null>('', 'prefs.get', { key: 'recent' }).then(items => {
      if (!active) return
      if (Array.isArray(items)) setRecent(prev => {
        const seen = new Set(prev.map(key))
        return [...prev, ...items.filter(item => typeof item?.host === 'string' &&
          typeof item.thread === 'string' && !seen.has(key(item)))].slice(0, 50)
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
