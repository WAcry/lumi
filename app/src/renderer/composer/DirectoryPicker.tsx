import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowUp, ChevronRight, Eye, EyeOff, Folder, HardDrive, History, House } from 'lucide-react'
import type { Target } from './parts'

interface Listing {
  path: string
  parent?: string
  prefix?: string
  names: string[]
  roots?: string[]
  separator: string
  more?: boolean
}

interface Props {
  target: Target
  recent: string[]
  choose(path: string): void
}

function inside(dir: string, separator: string) {
  return dir.endsWith(separator) ? dir : dir + separator
}

export function DirectoryPicker({ target: { store, host, machine, cwd }, recent, choose }: Props) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [path, setPath] = useState(cwd)
  const [hidden, setHidden] = useState(false)
  const [data, setData] = useState<Listing>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [history, setHistory] = useState(false)
  const [index, setIndex] = useState(-1)
  const [offset, setOffset] = useState(0)
  const pending = useRef<'Enter' | 'Tab' | undefined>(undefined)
  const latest = useRef(choose)
  latest.current = choose

  function navigate(next: string) {
    setHistory(false)
    setIndex(-1)
    pending.current = undefined
    if (next !== path) {
      setPath(next)
      setData(undefined)
      setError('')
      setOffset(0)
    }
    requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.setSelectionRange(next.length, next.length)
    })
  }

  function accept(dirs: Listing, action: 'Enter' | 'Tab', selected: number) {
    const name = dirs.names[selected < 0 && (dirs.prefix || action === 'Tab') ? 0 : selected]
    if (!name && dirs.prefix) return
    const next = name ? inside(dirs.path, dirs.separator) + name : dirs.path
    if (action === 'Enter') latest.current(next)
    else navigate(inside(next, dirs.separator))
  }

  useEffect(() => {
    let active = true
    setLoading(true)
    const timer = setTimeout(() => {
      store.bridge.command<Listing>(host, 'fs.directories', { cwd: path, hidden, offset }, { machine }).then(dirs => {
        if (!active) return
        setLoading(false)
        setError('')
        setData(prev => offset && prev ? { ...dirs, names: prev.names.concat(dirs.names) } : dirs)
        if (!offset && list.current) list.current.scrollTop = 0
        if (pending.current) {
          const action = pending.current
          pending.current = undefined
          accept(dirs, action, -1)
        }
      }, (err: Error) => {
        if (!active) return
        pending.current = undefined
        setError(err.message)
        setLoading(false)
      })
    }, offset || !path || /[\\/]$/.test(path) || path === cwd ? 0 : 85)
    return () => { active = false; clearTimeout(timer) }
  }, [store, host, machine, path, hidden, offset])

  const entries = history ? recent : data?.names ?? []
  const selected = index >= 0 ? index : !history && data?.prefix && entries.length ? 0 : -1
  useEffect(() => {
    if (selected >= 0) list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  function key(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return
    if (e.altKey && e.key === 'ArrowUp') {
      e.preventDefault()
      if (up && data) navigate(inside(up, data.separator))
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const n = entries.length
      if (n) setIndex(e.key === 'ArrowDown' ? (selected + 1) % n : selected <= 0 ? n - 1 : selected - 1)
    } else if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
      e.preventDefault()
      if (history) {
        if (entries[selected]) navigate(entries[selected])
      } else if (data) accept(data, e.key, selected)
      else if (!error) pending.current = e.key
    }
  }

  const up = data?.prefix ? data.path : data?.parent
  return <div className="directory-picker">
    <div className="directory-bar">
      <button aria-label="主目录" title="主目录" onClick={() => navigate('~' + (data?.separator ?? '/'))}><House /></button>
      <button aria-label="上一级" title="上一级 · Alt ↑" disabled={!up} onClick={() => navigate(inside(up!, data!.separator))}><ArrowUp /></button>
      <input ref={input} aria-label="工作目录" role="combobox" aria-expanded aria-autocomplete="list" aria-controls={id}
        aria-activedescendant={selected >= 0 ? id + '-' + selected : undefined}
        autoFocus autoComplete="off" spellCheck={false} placeholder="输入路径或文件夹名" value={path}
        onFocus={e => e.target.select()} onKeyDown={key} onChange={e => {
          pending.current = undefined
          setHistory(false)
          setPath(e.target.value)
          setData(undefined)
          setOffset(0)
          setIndex(-1)
          setError('')
        }} />
      <button title={hidden ? '隐藏点开头的目录' : '显示隐藏目录'} aria-label="显示隐藏目录" aria-pressed={hidden}
        onClick={() => { setHidden(!hidden); setOffset(0); setIndex(-1); setData(undefined) }}>
        {hidden ? <Eye /> : <EyeOff />}
      </button>
      {recent.length > 0 && <button title="最近使用" aria-label="最近使用" aria-pressed={history}
        onClick={() => { setHistory(!history); setIndex(-1); input.current?.focus() }}><History /></button>}
    </div>
    <div ref={list} className="directory-list" id={id} role="listbox" aria-label={history ? '最近目录' : '子目录'}>
      {entries.map((name, i) => {
        const value = history ? name : inside(data!.path, data!.separator) + name
        return <button role="option" tabIndex={-1} aria-selected={i === selected} key={name} id={id + '-' + i} title={value}
          onClick={() => navigate(data ? inside(value, data.separator) : value)}>
          <Folder /><span><bdi>{name}</bdi></span><ChevronRight />
        </button>
      })}
      {!history && error && <div className="composer-hint" role="status">{error}</div>}
      {!history && !error && !loading && !entries.length && <div className="composer-hint">{data?.prefix ? '没有匹配的目录' : '没有子目录'}</div>}
      {!history && loading && <div className="composer-hint">正在读取…</div>}
      {!history && !loading && data?.more && <button className="more-dirs" onClick={() => setOffset(data.names.length)}>显示更多目录</button>}
    </div>
    <div className="directory-footer">
      <div>{data?.roots?.map(root => <button key={root} title={root} onClick={() => navigate(root)}>
        <HardDrive />{root.replace(/\\$/, '')}
      </button>)}</div>
      <small>Tab 补全</small>
      <button className="choose-dir" disabled={!data || !!data.prefix || history} title={data?.path}
        onClick={() => choose(data!.path)}>选择此目录</button>
    </div>
  </div>
}
