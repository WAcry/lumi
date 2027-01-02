import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowUp, ChevronRight, Eye, EyeOff, Folder, FolderOpen, HardDrive, House } from 'lucide-react'
import { score } from '../fuzzy'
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
  // Where conversations already work, most recent first.
  projects: { path: string, name: string }[]
  choose(path: string): void
}

function inside(dir: string, separator: string) {
  return dir.endsWith(separator) ? dir : dir + separator
}

export function DirectoryPicker({ target: { store, host, machine, cwd }, projects, choose }: Props) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const hiddenToggle = useRef<HTMLButtonElement>(null)
  const [path, setPath] = useState(cwd)
  const [composing, setComposing] = useState(false)
  const typed = useRef(false)
  const [hidden, setHidden] = useState(false)
  const [data, setData] = useState<Listing>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [index, setIndex] = useState(-1)
  const [offset, setOffset] = useState(0)
  const pending = useRef<'Enter' | 'Tab' | undefined>(undefined)
  const latest = useRef(choose)
  latest.current = choose

  function navigate(next: string) {
    typed.current = false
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
    const name = dirs.names[selected < 0 && dirs.prefix ? 0 : selected]
    if (!name && dirs.prefix) return
    const next = name ? inside(dirs.path, dirs.separator) + name : dirs.path
    if (action === 'Enter') latest.current(next)
    else navigate(inside(next, dirs.separator))
  }

  useEffect(() => {
    if (composing) return
    let active = true
    setLoading(true)
    const timer = setTimeout(() => {
      typed.current = false
      store.bridge.command<Listing>(host, 'fs.directories', { cwd: path, hidden, offset }, { machine }).then(dirs => {
        if (!active) return
        setLoading(false)
        setError('')
        setData(prev => offset && prev ? { ...dirs, names: prev.names.concat(dirs.names) } : dirs)
        if (!offset && list.current) list.current.scrollTop = 0
        if (pending.current) {
          const action = pending.current
          pending.current = undefined
          if (action === 'Tab' && (!dirs.prefix || !dirs.names.length)) hiddenToggle.current?.focus()
          else accept(dirs, action, -1)
        }
      }, (err: Error) => {
        if (!active) return
        pending.current = undefined
        setError(err.message)
        setLoading(false)
      })
    }, typed.current ? 100 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [store, host, machine, path, hidden, offset, composing])

  // A bare name is more likely a project than a directory next to this one.
  const q = path.trim().toLowerCase()
  const known = path === cwd ? projects.filter(p => p.path !== cwd).slice(0, 5)
    : !q || /[\\/:~]/.test(q) ? [] : projects.filter(p => score(p.name, q) > 1).slice(0, 5)
  const names = data?.names ?? []
  const count = known.length + names.length
  const selected = index >= 0 ? index : path !== cwd && known.length || data?.prefix && names.length ? 0 : -1
  useEffect(() => {
    if (selected >= 0) list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  function key(e: KeyboardEvent<HTMLInputElement>) {
    if (composing || e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.altKey && e.key === 'ArrowUp') {
      e.preventDefault()
      if (up && data) navigate(inside(up, data.separator))
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const n = count
      if (n) setIndex(e.key === 'ArrowDown' ? (selected + 1) % n : selected <= 0 ? n - 1 : selected - 1)
    } else if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
      // Tab completes a typed prefix or an arrow selection. In a directory
      // already open, leave it free to reach the other picker controls.
      const typing = !data && !error && path && path !== cwd && !/[\\/]$/.test(path)
      if (e.key === 'Tab' && selected < 0 && !typing) return
      e.preventDefault()
      const project = known[selected]
      if (project) {
        if (e.key === 'Enter') choose(project.path)
        else navigate(project.path)
      } else if (data) accept(data, e.key, selected < 0 ? selected : selected - known.length)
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
        onCompositionStart={() => { setComposing(true); pending.current = undefined }}
        onCompositionEnd={() => setComposing(false)}
        onFocus={e => e.target.select()} onBlur={() => { setComposing(false); pending.current = undefined }} onKeyDown={key} onChange={e => {
          typed.current = true
          pending.current = undefined
          setPath(e.target.value)
          setData(undefined)
          setOffset(0)
          setIndex(-1)
          setError('')
        }} />
      <button ref={hiddenToggle} title={hidden ? '隐藏点开头的目录' : '显示隐藏目录'} aria-label="显示隐藏目录" aria-pressed={hidden}
        onClick={() => { setHidden(!hidden); setOffset(0); setIndex(-1); setData(undefined) }}>
        {hidden ? <Eye /> : <EyeOff />}
      </button>
    </div>
    <div ref={list} className="directory-list" id={id} role="listbox" aria-label="项目和子目录">
      {known.map(({ path, name }, i) => <button role="option" tabIndex={-1} aria-selected={i === selected} key={'project ' + path} id={id + '-' + i}
        data-project title={path} onClick={() => choose(path)}>
        <FolderOpen /><span><bdi>{name}</bdi></span><small><bdi>{path}</bdi></small>
      </button>)}
      {known.length > 0 && names.length > 0 && <hr />}
      {names.map((name, j) => {
        const value = inside(data!.path, data!.separator) + name, i = known.length + j
        return <button role="option" tabIndex={-1} aria-selected={i === selected} key={name} id={id + '-' + i} title={value}
          onClick={() => navigate(inside(value, data!.separator))}>
          <Folder /><span><bdi>{name}</bdi></span><ChevronRight />
        </button>
      })}
      {error && <div className="composer-hint" role="status">{error}</div>}
      {data && !error && !loading && !count && <div className="composer-hint">{data.prefix ? '没有匹配的目录' : '没有子目录'}</div>}
      {!composing && loading && !known.length && <div className="composer-hint">正在读取…</div>}
      {!loading && data?.more && <button className="more-dirs" onClick={() => setOffset(data.names.length)}>显示更多目录</button>}
    </div>
    <div className="directory-footer">
      <div>{data?.roots?.map(root => <button key={root} title={root} onClick={() => navigate(root)}>
        <HardDrive />{root.replace(/\\$/, '')}
      </button>)}</div>
      <small>Tab 补全</small>
      <button className="choose-dir" disabled={!data || !!data.prefix} title={data?.path}
        onClick={() => choose(data!.path)}>选择此目录</button>
    </div>
  </div>
}
