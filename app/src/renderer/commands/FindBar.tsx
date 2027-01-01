import { useEffect, useEffectEvent, useRef, useState, type ComponentProps } from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import type { Bridge } from '../bridge'
import type { Target } from '../threadStore'
import { searchable } from './terms'
import type { Hit } from './useSearch'
import './find.css'

interface Page { hits: Hit[], count?: number, cursor?: string }
interface Results extends Page { query: string, at: number } // from the newest

interface Props {
  bridge: Bridge
  host: string
  thread: string
  focused: boolean
  // Undefined once the bar closes.
  go(target?: Target): void
}

// Find in this conversation and the history it inherited. It starts from
// the newest message, where the reader usually is, and Enter goes back.
export function FindBar({ bridge, host, thread, focused, go }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  // What was typed, once an input method has committed it.
  const [wanted, setWanted] = useState('')
  const [results, setResults] = useState<Results>()
  const input = useRef<HTMLInputElement>(null)
  // The request whose answer is still wanted.
  const asked = useRef<object>(undefined)
  const q = query.trim()
  const { hits = [], count = 0, at = 0, cursor } = results ?? {}

  function show(next: Results) {
    setResults(next)
    const hit = next.hits[next.at]
    if (hit) go({ source: hit.thread, seq: hit.seq, message: hit.message, terms: next.query.split(/\s+/) })
  }
  async function search(q: string, previous?: Results) {
    const request = asked.current = {}
    try {
      const page = await bridge.command<Page>(host, 'thread.search', { thread, query: q, cursor: previous?.cursor, limit: 100 })
      if (asked.current !== request) return
      asked.current = undefined
      show(previous ? { ...previous, hits: [...previous.hits, ...page.hits], cursor: page.cursor, at: previous.hits.length } : { ...page, query: q, at: 0 })
    } catch (e) {
      if (asked.current !== request) return
      asked.current = undefined
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: (e as Error).message }))
    }
  }
  function change(text: string, composing: boolean) {
    setQuery(text)
    if (!composing) setWanted(searchable(text) ? text.trim() : '')
  }
  useEffect(() => {
    if (!wanted) return setResults(undefined)
    const timer = window.setTimeout(() => void search(wanted), 100)
    return () => { clearTimeout(timer); asked.current = undefined }
  }, [wanted, bridge, host, thread])

  function step(back: boolean) {
    if (!results || results.query !== wanted || !hits.length) return
    const next = at + (back ? 1 : -1)
    if (next === hits.length && cursor) return asked.current ? undefined : void search(results.query, results)
    asked.current = undefined
    show({ ...results, at: (next + hits.length) % hits.length })
  }
  function close() {
    setOpen(false)
    setQuery('')
    setWanted('')
    go()
    input.current?.closest('.pane')?.querySelector<HTMLElement>('.transcript')?.focus({ preventScroll: true })
  }
  const begin = useEffectEvent(() => {
    if (!focused) return
    // Take the very next key as well.
    flushSync(() => setOpen(true))
    input.current?.focus({ preventScroll: true })
    input.current?.select()
  })
  useEffect(() => {
    window.addEventListener('lumi-find', begin)
    return () => window.removeEventListener('lumi-find', begin)
  }, [])
  if (!open) return null

  const button = (label: string, key: string, props: ComponentProps<'button'>) =>
    <button aria-label={label} title={label + ' · ' + key} onMouseDown={e => e.preventDefault()} {...props} />
  return <div className="find" role="search" onKeyDown={e => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const back = e.key === 'ArrowUp' || e.key === 'Enter' && !e.shiftKey
    if (e.key === 'Escape') close()
    else if (e.target === input.current && (back || e.key === 'ArrowDown' || e.key === 'Enter')) step(back)
    else return
    e.preventDefault()
    e.stopPropagation()
  }}>
    <Search size={14} />
    <input ref={input} aria-label="在当前会话中搜索" placeholder="搜索这个会话" autoComplete="off" value={query}
      onChange={e => change(e.target.value, (e.nativeEvent as InputEvent).isComposing)}
      onCompositionEnd={e => change(e.currentTarget.value, false)} />
    <span role="status">{q && results && (count ? count - at + '/' + count : '无结果')}</span>
    {button('上一处', 'Enter', { disabled: !count, onClick: () => step(true), children: <ChevronUp size={15} /> })}
    {button('下一处', 'Shift+Enter', { disabled: !count, onClick: () => step(false), children: <ChevronDown size={15} /> })}
    {button('关闭', 'Esc', { onClick: close, children: <X size={15} /> })}
  </div>
}
