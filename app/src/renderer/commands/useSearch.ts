import { useEffect, useMemo, useState } from 'react'
import { distinctMachines } from '../../shared/library'
import type { MachineIndex } from '../../shared/sidebar'
import type { Bridge } from '../bridge'
import { machineName } from './search'
import { searchable } from './terms'

export interface Hit {
  thread: string
  seq: number
  message?: string
  role: 'user' | 'assistant' | 'agent' | 'file' | 'command'
  sender?: string
  at: string
  snippet: string
}
// Each machine may read the query differently, so its hits carry their terms.
export interface Found { host: string, machine?: string, terms: string[], score: number, count: number, hit: Hit }
interface Page { query?: string, conversations: Pick<Found, 'score' | 'count' | 'hit'>[], more?: boolean }
interface Results { key: object, query: string, found: Found[], failed: string[], pending: boolean, more: boolean }

// Ask every machine at once. Show what arrived after a moment, and keep the
// previous results until then so that typing doesn't blink.
export function useSearch(bridge: Bridge, machines: MachineIndex[], query: string) {
  const sources = distinctMachines(machines)
  const online = sources.filter(m => m.connection.state === 'online')
  // Index traffic changes the summaries, but must not restart the search.
  const hosts = JSON.stringify(online.map(m => [m.host, m.connection.machine?.id]))
  const key = useMemo(() => ({ query, hosts }), [query, hosts])
  const [results, setResults] = useState<Results>()
  const enabled = searchable(query)

  useEffect(() => {
    if (!enabled) return setResults(undefined)
    let active = true, slow = false
    let pending = online.length, more = false
    const found: Found[] = [], failed: string[] = []
    function publish() {
      if (active && (slow || !pending)) setResults({ key, query, found: [...found], failed: [...failed], pending: !!pending, more })
    }
    const timer = window.setTimeout(() => {
      if (!pending) publish()
      for (const { host, connection } of online) {
        const machine = connection.machine?.id
        bridge.command<Page>(host, 'search', { query }, machine ? { machine } : undefined).then(page => {
          const terms = (page.query ?? query).split(/\s+/)
          found.push(...page.conversations.map(item => ({ ...item, host, machine, terms })))
          more ||= !!page.more
        }, () => { failed.push(host) }).finally(() => { pending--; publish() })
      }
    }, 100)
    const late = window.setTimeout(() => { slow = true; publish() }, 400)
    return () => { active = false; clearTimeout(timer); clearTimeout(late) }
  }, [bridge, key])

  const current = results?.key === key
  const notices: string[] = []
  if (enabled && current) {
    if (results.pending) notices.push('正在搜索…')
    for (const m of sources) {
      if (m.connection.state !== 'online') notices.push(machineName(m) + ' 离线，未搜索')
      else if (results.failed.includes(m.host)) notices.push(machineName(m) + ' 搜索失败')
    }
    if (results.more) notices.push('结果很多，只列出最相关的')
  }
  return { found: enabled && results ? results.found : [], query: results?.query ?? '', notices,
    pending: enabled && (!current || results.pending), stale: enabled && !current }
}
