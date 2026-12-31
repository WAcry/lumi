import { distinctMachines } from '../../shared/library'
import { useEffect, useMemo, useState } from 'react'
import { age, instanceName, type MachineIndex } from '../../shared/sidebar'
import type { Bridge } from '../bridge'
import type { Address } from '../strip/layout'
import { machineName } from './search'
import { searchable } from './terms'

interface Hit {
  thread: string
  seq: number
  message?: string
  role: 'user' | 'assistant' | 'agent' | 'file' | 'command'
  sender?: string
  at: string
  snippet: string
}
interface Page { hits: Hit[], cursor?: string }
type Result = Hit & { host: string, machine?: string, time: bigint }
interface Results {
  key: object
  hits: Result[]
  failed: string[]
  pending: boolean
  slow: boolean
  more?: () => void
}

// Date.parse handles the UTC offset but truncates sub-millisecond digits.
function timestamp(at: string) {
  const fraction = at.match(/\.(\d+)/)?.[1] ?? ''
  return BigInt(Date.parse(at)) * 1_000_000n + BigInt(fraction.padEnd(9, '0').slice(3))
}

export function metadata(hit: Hit, index: MachineIndex) {
  const t = index.threads.get(hit.thread)
  const who = hit.role === 'command' ? '命令' : hit.role === 'file' ? '文件' : hit.role === 'user' ? '你' : hit.role === 'agent'
    ? '来自 ' + (index.threads.get(hit.sender!)?.name || hit.sender)
    : t && instanceName(t.instance || t.harness, index.status)
  return [t?.name || hit.thread, hit.role === 'assistant' && who === t?.name ? '' : who, age({ activity: hit.at }, Date.now()),
    t?.archived && '已搞定', index.host && machineName(index)].filter(Boolean).join(' · ')
}

export function useMessages(bridge: Bridge, machines: MachineIndex[], query: string, scope?: Address) {
  const sources = scope ? machines.filter(m => m.host === scope.host) : distinctMachines(machines)
  const online = sources.filter(m => m.connection.state === 'online')
  // Index traffic changes the summaries, but must not restart the debounce.
  const hosts = JSON.stringify(online.map(m => [m.host, m.connection.machine?.id]))
  const thread = scope?.thread
  const key = useMemo(() => ({ query, hosts, thread }), [query, hosts, thread])
  const [results, setResults] = useState<Results>()
  const enabled = searchable(query)

  useEffect(() => {
    if (!enabled) {
      setResults(undefined)
      return
    }
    let active = true, pending = 0, slow = false
    let timer: number
    const targets = new Map(online.map(m => [m.host, m.connection.machine && { machine: m.connection.machine.id }]))
    const hits: Result[] = [], failed: string[] = []
    const next = new Map<string, { cursor: string, time: bigint }>()
    function publish() {
      // Only expose the sorted prefix that cannot be displaced by the next
      // page of a busier machine. Keep the older hits buffered locally.
      let boundary: bigint | undefined
      for (const { time } of next.values()) if (boundary === undefined || time > boundary) boundary = time
      const more = [...next.keys()].filter(host => next.get(host)!.time === boundary)
      setResults({ key, hits: hits.filter(hit => boundary === undefined || hit.time >= boundary), failed: [...failed],
        pending: !!pending, slow: !!pending && slow,
        more: !pending && more.length ? () => load(more) : undefined })
    }
    function load(hosts: string[]) {
      if (!active || pending) return
      pending = hosts.length
      slow = false
      if (!pending) return publish()
      timer = window.setTimeout(() => { slow = true; publish() }, 300)
      for (const host of hosts) {
        const cursor = next.get(host)?.cursor
        bridge.command<Page>(host, 'search', { query, thread, cursor }, targets.get(host)).then(page => {
          if (!active) return
          const batch = page.hits.map(hit => ({ ...hit, host, machine: targets.get(host)?.machine, time: timestamp(hit.at) }))
          hits.push(...batch)
          hits.sort((a, b) => Number(b.time - a.time))
          if (page.cursor) next.set(host, { cursor: page.cursor, time: batch.at(-1)!.time })
          else next.delete(host)
        }, () => {
          next.delete(host)
          failed.push(host)
        }).finally(() => {
          if (!active) return
          pending--
          if (!pending) clearTimeout(timer)
          publish()
        })
      }
    }
    timer = window.setTimeout(() => load([...targets.keys()]), 150)
    return () => { active = false; clearTimeout(timer) }
  }, [bridge, key])

  const current = results?.key === key ? results : undefined
  const notices: string[] = []
  if (query && !enabled) notices.push('再输入一个字符即可搜索消息')
  if (enabled) {
    // Reserve the status line during debounce so an empty search doesn't
    // move the create buttons between pointer down and pointer up.
    if (current?.slow) notices.push('正在搜索…')
    else if (!current?.hits.length) notices.push(current && !current.pending ? '没有找到消息' : '')
    for (const m of sources) {
      if (m.connection.state !== 'online') notices.push(machineName(m) + ' 离线，未搜索')
      else if (current?.failed.includes(m.host)) notices.push(machineName(m) + ' 搜索失败')
    }
  }
  return { hits: current?.hits ?? [], notices, more: current?.more, pending: enabled && (!current || current.pending) }
}
