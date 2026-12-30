import { useLayoutEffect, useRef } from 'react'
import { ChevronRight, File, Folder, Plug, Server, Sparkle, SquareSlash } from 'lucide-react'
import type { EditorView } from '@codemirror/view'
import { fuzzy } from '../fuzzy'
import { color, hasTerminal, instanceName } from '../../shared/sidebar'
import { flags, label, list, replace, type Chip, type Target } from './parts'

function query(view: EditorView) {
  const { from, to } = view.state.selection.main
  if (from !== to) return
  const offset = Math.max(0, from - 67)
  const prefix = view.state.sliceDoc(offset, from)
  const match = /(?:^|\s)([@$])([\p{L}\p{M}\p{N}_.:/\\-]{0,64})$/u.exec(prefix)
    ?? (offset === 0 && /^(\/)([\w:-]{0,64})$/.exec(prefix))
  if (!match) return
  const [, trigger, q] = match
  return { trigger, q, from: from - q.length - 1, to }
}

const icons = { file: File, directory: Folder, server: Server, tool: Plug, skill: Sparkle, command: SquareSlash }
type Item = {
  kind: keyof typeof icons | 'thread'
  name: string
  detail?: string
  color?: string
  chip?: Chip
  terminal?: boolean
}

function references(t: Target, q: string): Item[] {
  const items: Item[] = []
  for (const thread of t.threads.values()) {
    if (thread.id === t.thread?.id || !fuzzy(thread.name + ' ' + thread.id, q)) continue
    items.push({ kind: 'thread', name: thread.name || thread.id, detail: instanceName(thread.instance, t.status),
      color: color(thread, t.status), chip: { kind: 'thread', id: thread.id } })
    if (items.length === 12) break
  }
  return items
}

async function files(t: Target, q: string): Promise<Item[]> {
  if (!t.cwd) return []
  const results = await t.store.bridge.command<{ path: string, type: 'file' | 'directory' }[]>(
    t.host, 'fs.search', { cwd: t.cwd, query: q, limit: 24 })
  const sep = t.cwd.includes('\\') ? '\\' : '/'
  return (results ?? []).map(({ path, type }) => ({
    kind: type, name: path, detail: type === 'file' ? '文件' : '目录',
    chip: { kind: 'file', path: t.cwd.replace(/[\\/]$/, '') + sep + path.replaceAll('/', sep) },
  }))
}

async function capabilities(t: Target, active: NonNullable<ReturnType<typeof query>>, server?: string) {
  const { q, trigger } = active
  const kinds = server ? ['tool'] : trigger === '/' ? ['command'] : ['skill', 'server', 'tool']
  const { items, partial } = await list(t, kinds, server)
  const rows: Item[] = []
  for (const item of items ?? []) {
    const { kind, name, description } = item
    if (kind === 'server' && partial && fuzzy(name, q)) {
      rows.push({ kind, name, detail: 'MCP 服务器' })
      continue
    }
    if (kind === 'command' && item.terminal) {
      if (t.thread && t.thread.state !== 'stopped' && hasTerminal(t.thread, t.status) &&
        /^[\w:-]+$/.test(name) && fuzzy(name, q)) {
        rows.push({ kind, name: '/' + name, terminal: true, detail: '在终端打开' })
      }
      continue
    }
    let chip: Chip
    if (kind === 'skill') chip = { kind, name, path: item.path! }
    else if (kind === 'tool') chip = { kind, name, server: item.server! }
    else if (kind === 'command') chip = { kind, name }
    else continue
    const text = label(chip, t)
    if (server || fuzzy(text, q)) rows.push({ kind, name: text, chip,
      detail: description || (kind === 'tool' ? 'MCP 工具' : kind === 'skill' ? '技能' : '命令') })
  }
  return { rows, partial }
}

export interface Menu {
  id: string
  view: EditorView
  rows: Item[]
  index: number
  hint: string
  choose(index: number): void
}

export function suggestions(view: EditorView, target: () => Target, set: (m?: Menu) => void, blocked: () => boolean) {
  const id = 'choices-' + crypto.randomUUID()
  view.contentDOM.setAttribute('aria-controls', id)
  let active: ReturnType<typeof query>
  let rows: Item[] = [], index = 0, hint = ''

  function close() {
    active = undefined
    rows = []
    index = 0
    set()
    view.contentDOM.removeAttribute('aria-activedescendant')
  }

  function show(items: Item[], message = '') {
    rows = items
    hint = message
    if (index >= rows.length) index = 0
    if (rows.length) view.contentDOM.setAttribute('aria-activedescendant', id + '-' + index)
    else view.contentDOM.removeAttribute('aria-activedescendant')
    set({ id, view, rows, hint, index, choose })
  }

  function choose(i: number) {
    if (!active || !rows[i] || blocked()) return
    const { from, to } = active, { chip, name } = rows[i]
    if (rows[i].terminal) {
      const { host, thread } = target()
      close()
      replace(view, target, from, to, [])
      window.dispatchEvent(new CustomEvent('lumi-open', {
        detail: { host, thread: thread!.id, view: 'terminal', command: { text: name } },
      }))
      return
    }
    if (!chip) return void update(name)
    close()
    replace(view, target, from, to, [chip])
  }

  async function update(server?: string) {
    close()
    if (blocked() || !view.hasFocus) return
    const current = query(view)
    if (!current) return
    const t = target(), { trigger, q, from } = current
    const invocation = trigger !== '@' && (flags(view.state).invocation || !!view.state.sliceDoc(0, from).trim())
    if (invocation && trigger === '/') return
    active = current
    const threads = trigger === '@' ? references(t, q) : []
    show(threads, '正在查找…')
    try {
      if (trigger === '@') {
        const matches = await files(t, q)
        if (current === active) show([...threads, ...matches], t.cwd ? '' : '选择目录后可搜索文件')
      } else {
        if (!t.thread && (!t.cwd || !t.instance)) return show([], '请先选择目录和实例')
        const { rows, partial } = await capabilities(t, current, server)
        if (current === active) show(invocation ? rows.filter(row => row.kind !== 'skill') : rows,
          server && partial ? '会话加载后才能列出工具' : '')
      }
    } catch {
      if (current === active) show(threads, '暂时无法加载候选项')
    }
  }

  return {
    close, update,
    key(key: string) {
      if (!active) return false
      if (key === 'Escape') close()
      else if (key === 'Enter' || key === 'Tab') choose(index)
      else if (rows.length && (key === 'ArrowUp' || key === 'ArrowDown')) {
        index = (index + (key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length
        show(rows, hint)
      } else return false
      return true
    },
  }
}

export function Choices({ menu }: { menu: Menu }) {
  const ref = useRef<HTMLDivElement>(null)
  const { id, view, rows, index, hint, choose } = menu
  useLayoutEffect(() => {
    const node = ref.current!
    function position() {
      const rect = view.coordsAtPos(view.state.selection.main.head)
      if (!rect) return
      node.style.left = Math.max(8, Math.min(rect.left, innerWidth - node.offsetWidth - 8)) + 'px'
      node.style.bottom = innerHeight - rect.top + 8 + 'px'
      node.style.maxHeight = Math.min(264, rect.top - 16) + 'px'
    }
    position()
    node.children[index]?.scrollIntoView({ block: 'nearest' })
    window.addEventListener('resize', position)
    view.scrollDOM.addEventListener('scroll', position)
    return () => {
      window.removeEventListener('resize', position)
      view.scrollDOM.removeEventListener('scroll', position)
    }
  }, [menu])
  return <div className="composer-pop choices" ref={ref} role="listbox" id={id} aria-label="候选项"
    onMouseDown={e => e.preventDefault()}>
    {rows.map(({ kind, name, detail, color }, i) => {
      const Icon = kind === 'thread' ? null : icons[kind]
      return <div role="option" data-kind={kind} aria-selected={index === i} key={i} id={id + '-' + i}
        onMouseDown={() => choose(i)}>
        {Icon ? <Icon size={14} /> : <span className="dot" style={{ backgroundColor: color }} />}
        <span>{name}</span><small>{detail}</small>{kind === 'server' && <ChevronRight size={14} />}
      </div>
    })}
    {!rows.length && <div className="composer-hint">{hint || '没有匹配项'}</div>}
  </div>
}
