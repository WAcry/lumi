import { useLayoutEffect, useRef } from 'react'
import { ChevronRight, Server } from 'lucide-react'
import type { EditorView } from '@codemirror/view'
import { fuzzy } from '../fuzzy'
import { place } from './position'
import { byActivity, color, instanceName, mainThread } from '../../shared/sidebar'
import { flags, icons as chipIcons, label, list, replace, type Chip, type Target } from './parts'

function query(view: EditorView) {
  const { from, to } = view.state.selection.main
  if (from !== to) return
  const offset = Math.max(0, from - 67)
  const prefix = view.state.sliceDoc(offset, from)
  const match = /(?:^|\s)([@$])([\p{L}\p{M}\p{N}_.:/\\-]{0,64})$/u.exec(prefix)
    ?? (offset === 0 && /^(\/)([\p{L}\p{M}\p{N}_.:-]{0,64})$/u.exec(prefix))
  if (!match) return
  const [, trigger, q] = match
  return { trigger, q, from: from - q.length - 1, to }
}

const icons = { ...chipIcons, server: Server }
type Item = {
  kind: keyof typeof icons | 'thread'
  name: string
  detail?: string
  color?: string
  chip?: Chip
}

function references(t: Target, q: string): Item[] {
  const items: Item[] = []
  const machine = t.store.getSnapshot().find(m => m.host === t.host && m.connection.machine?.id === t.machine)
  for (const thread of machine ? byActivity(machine) : t.threads.values()) {
    if (!q && (thread.archived || !mainThread(thread) && !thread.pinned)) continue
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
    t.host, 'fs.search', { cwd: t.cwd, query: q, limit: 24 }, { machine: t.machine })
  const sep = t.cwd.includes('\\') ? '\\' : '/'
  return (results ?? []).map(({ path, type }) => ({
    kind: type, name: path, detail: type === 'file' ? '文件' : '目录',
    chip: { kind: type, path: t.cwd.replace(/[\\/]$/, '') + sep + path.replaceAll('/', sep) },
  }))
}

function capabilities(t: Target, q: string, { items, partial }: Awaited<ReturnType<typeof list>>, server?: string) {
  const rows: Item[] = []
  for (const item of items ?? []) {
    const { kind, name, description } = item
    if (kind === 'server' && partial && fuzzy(name, q)) {
      rows.push({ kind, name, detail: 'MCP 服务器' })
      continue
    }
    let chip: Chip
    if (kind === 'skill') chip = { kind, name, path: item.path! }
    else if (kind === 'tool') chip = { kind, name, server: item.server! }
    else continue
    const text = label(chip, t)
    if (server || fuzzy(text, q)) rows.push({ kind, name: text, chip,
      detail: description || (kind === 'tool' ? 'MCP 工具' : '技能') })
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
  let active: ReturnType<typeof query>, selectedServer: string | undefined
  let rows: Item[] = [], index = 0, hint = ''
  let catalog: ReturnType<typeof list> | undefined
  let retry: number | undefined

  function close() {
    clearTimeout(retry)
    catalog = undefined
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
    // A slash line is ordinary input unless a skill is actually offered.
    // Keep the catalog while typing, but leave the text and Enter alone.
    if (active?.trigger === '/' && !rows.length) set()
    else set({ id, view, rows, hint, index, choose })
  }

  function choose(i: number) {
    if (!active || !rows[i] || blocked()) return
    const { from, to } = active, { chip, name } = rows[i]
    if (!chip) return void update(name)
    close()
    replace(view, target, from, to, [chip])
  }

  async function update(server?: string, attempt = 0) {
    clearTimeout(retry)
    if (blocked() || !view.hasFocus) return close()
    const current = query(view)
    if (!current) return close()
    const t = target(), { trigger, q, from } = current
    const invocation = trigger !== '@' && (flags(view.state).invocation || !!view.state.sliceDoc(0, from).trim())
    if (invocation && trigger === '/') return close()
    if (active?.trigger !== trigger || server !== selectedServer) catalog = undefined
    if (!attempt) index = 0
    active = current
    selectedServer = server
    const threads = trigger === '@' ? references(t, q) : []
    if (!attempt && (!catalog || trigger === '/')) show(threads, '正在查找…')
    try {
      if (trigger === '@') {
        const matches = await files(t, q)
        if (current === active) show([...threads, ...matches], t.cwd ? '' : '选择目录后可搜索文件')
      } else {
        if (!t.thread && (!t.cwd || !t.instance)) return show([], '请先选择目录和实例')
        // The remote list is independent of the typed substring. Reuse
        // even the in-flight request until this menu or scope changes.
        const kinds = server ? ['tool'] : trigger === '/' ? ['skill'] : ['skill', 'server', 'tool']
        const result = await (catalog ??= list(t, kinds, server))
        if (current !== active) return
        const { rows, partial } = capabilities(t, q, result, server)
        const matches = invocation ? rows.filter(row => row.kind !== 'skill') : rows
        const missingTools = partial && trigger === '$' && !matches.some(row => row.kind === 'tool')
        const loading = !t.thread?.loaded ? '会话加载后才能列出工具'
          : attempt < 3 ? '正在连接 MCP 服务器…' : '工具暂未就绪，请稍后重试'
        show(matches, missingTools ? loading : '')
        if (partial && trigger === '$' && t.thread?.loaded && attempt < 3) {
          retry = window.setTimeout(() => {
            catalog = undefined
            void update(server, attempt + 1)
          }, 500 * (attempt + 1))
        }
      }
    } catch {
      if (current === active) {
        catalog = undefined
        show(threads, '暂时无法加载候选项')
      }
    }
  }

  return {
    close, update,
    refreshCapabilities() {
      catalog = undefined
      if (active && active.trigger !== '@') void update(selectedServer)
    },
    key(key: string) {
      if (!active || active.trigger === '/' && !rows.length) return false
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
  const panel = useRef<ReturnType<typeof place>>(undefined)
  useLayoutEffect(() => {
    const binding = place(ref.current!, view.contentDOM, {
      rect: () => view.coordsAtPos(view.state.selection.main.head), limit: 292,
    })
    panel.current = binding
    return binding.dispose
  }, [view])
  useLayoutEffect(() => {
    panel.current?.reposition()
    ref.current!.children[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [menu])
  return <div className="composer-pop choices" popover="manual" ref={ref} role="listbox" id={id} aria-label="候选项"
    onMouseDown={e => e.preventDefault()}>
    {rows.map(({ kind, name, detail, color }, i) => {
      const Icon = kind === 'thread' ? null : icons[kind]
      return <div role="option" data-kind={kind} title={detail} aria-selected={index === i} key={i} id={id + '-' + i}
        onMouseDown={() => choose(i)}>
        {Icon ? <Icon size={14} /> : <span className="dot" style={{ backgroundColor: color }} />}
        <span>{name}</span><small>{detail}</small>{kind === 'server' && <ChevronRight size={14} />}
      </div>
    })}
    {(hint || !rows.length) && <div className="composer-hint">{hint || '没有匹配项 · 按 Esc 保留原文'}</div>}
  </div>
}
