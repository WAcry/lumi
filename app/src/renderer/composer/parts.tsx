import { createRoot, type Root } from 'react-dom/client'
import type { ReactNode } from 'react'
import { File, Folder, Image as ImageIcon, MessageCircle, Plug, Sparkle } from 'lucide-react'
import { EditorState, Facet, StateEffect, StateField, type Range } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { invertedEffects, isolateHistory } from '@codemirror/commands'
import type { IndexStore } from '../indexStore'
import { color } from '../../shared/sidebar'
import { dragThread } from '../strip/drag'
import type { Status, Summary } from '../../shared/messages'
import { CapabilityChip } from './CapabilityChip'
import './chips.css'

export type ImagePart = { kind: 'image', id: string, name: string, path?: string }
export type Chip =
  | { kind: 'thread', id: string }
  | { kind: 'file' | 'directory', path: string }
  | { kind: 'skill', name: string, path: string }
  | { kind: 'tool', name: string, server: string }
export type Inline = { kind: 'text', text: string } | Chip
export type Part = Inline | ImagePart
export interface Target {
  store: IndexStore
  host: string
  machine: string
  cwd: string
  instance: string
  status?: Status
  thread?: Summary
  threads: Map<string, Summary>
}
export interface Capability {
  kind: 'model' | 'permission' | 'server' | 'tool' | 'skill'
  name: string
  resolved?: string
  displayName?: string
  path?: string
  server?: string
  description?: string
  scope?: string
  efforts?: string[]
  defaultEffort?: string
  default?: boolean
}
type Catalog = { items: Capability[], partial?: boolean, next?: number }

export async function list({ store, host, machine, instance, cwd, thread }: Target, kinds: string[], server?: string, name?: string) {
  const scope = thread ? { thread: thread.id } : { instance, cwd }
  const page = (offset?: number) => store.bridge.command<Catalog>(host, 'caps.list', {
    ...scope, kinds, server, name, offset,
  }, { machine })
  const result = await page()
  while (result.next) {
    const more = await page(result.next)
    result.items.push(...more.items)
    result.partial ||= more.partial
    result.next = more.next
  }
  return result
}

type Display = Pick<Target, 'threads' | 'status' | 'cwd'>

export function label(part: Inline, target: Display) {
  switch (part.kind) {
    case 'text': return part.text
    case 'thread': return target.threads.get(part.id)?.name || part.id
    case 'tool': return part.server + ' · ' + part.name
    case 'skill': return part.name
    case 'file':
    case 'directory': {
      if (!target.cwd) return part.path
      const base = target.cwd.replaceAll('\\', '/').replace(/\/?$/, '/')
      const path = part.path.replaceAll('\\', '/')
      const inside = /^[A-Za-z]:|^\/\//.test(base)
        ? path.toLowerCase().startsWith(base.toLowerCase()) : path.startsWith(base)
      return inside ? path.slice(base.length) : part.path
    }
  }
}

export const icons = { file: File, directory: Folder, thread: MessageCircle, skill: Sparkle, tool: Plug }
const roots = new WeakMap<HTMLElement, { root: Root, part: Chip }>()

export function ChipContent({ part, target }: { part: Chip, target: Target }) {
  const text = label(part, target)
  const Icon = icons[part.kind]
  const tint = part.kind === 'thread' ? color(target.threads.get(part.id), target.status) : undefined
  const content = <><Icon size={13} strokeWidth={1.75} color={tint} />{text}</>
  if (part.kind !== 'skill' && part.kind !== 'tool') return content
  return <CapabilityChip part={part} target={target} describe={async () => {
    const { items } = await list(target, [part.kind], part.kind === 'tool' ? part.server : undefined, part.name)
    return items.find(item => item.kind === part.kind && item.name === part.name &&
      (part.kind === 'skill' ? !part.path || part.path === item.path : part.server === item.server))
  }}>{content}</CapabilityChip>
}

export function ImageChip({ image, children }: { image: ImagePart, children?: ReactNode }) {
  const src = sessionStorage.getItem(image.id)
  return <span className="chip" data-kind="image" title={image.name}>
    {src ? <img src={src} alt={image.name} /> : <><ImageIcon size={13} />{image.name}</>}
    {children}
  </span>
}

// A rename, new instance colors or a different cwd changes presentation only.
export function refreshLabels(parent: HTMLElement, target: Target) {
  for (const node of parent.querySelectorAll<HTMLElement>('.chip')) {
    const entry = roots.get(node)
    if (entry) entry.root.render(<ChipContent part={entry.part} target={target} />)
  }
}

// Undo history can outlive an editor mount. Keep widgets as pure data
// and resolve the active route from the new view, even after an SSH rename.
export const activeTarget = Facet.define<() => Target>()

class ChipWidget extends WidgetType {
  constructor(readonly part: Chip) { super() }
  toDOM(view: EditorView) {
    const currentTarget = view.state.facet(activeTarget)[0]
    const part = this.part, target = currentTarget()
    const node = document.createElement('span')
    node.className = 'chip'
    node.dataset.kind = part.kind
    const text = label(part, target)
    if (part.kind !== 'tool' && part.kind !== 'skill') {
      node.title = part.kind === 'thread' ? '浮窗预览 · Ctrl / ⌘ + 单击并排打开\n' + part.id : 'path' in part ? part.path : text
    }
    const root = createRoot(node)
    roots.set(node, { root, part })
    if (part.kind === 'thread') {
      node.draggable = true
      node.setAttribute('role', 'button')
      node.tabIndex = 0
      const activate = (e: MouseEvent | KeyboardEvent) => {
        e.stopPropagation()
        // A draggable reference takes DOM focus on pointer-down. Refocus
        // the editor with its original selection before the preview mounts.
        view.focus()
        const current = currentTarget()
        window.dispatchEvent(new CustomEvent(e.ctrlKey || e.metaKey ? 'lumi-open' : 'lumi-preview', {
          detail: { host: current.host, machine: current.machine, thread: part.id, newPane: true },
        }))
      }
      node.onclick = activate
      node.onkeydown = e => {
        if (e.isComposing || e.keyCode === 229 || e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) activate(e)
      }
      node.ondragstart = e => {
        e.stopPropagation()
        dragThread(e.dataTransfer!, target.store, currentTarget().host, part.id)
      }
    }
    root.render(<ChipContent part={part} target={target} />)
    return node
  }
  destroy(node: HTMLElement) { queueMicrotask(() => roots.get(node)?.root.unmount()) }
}

// A literal U+FFFC in plain text has no decoration and stays plain text.
const add = StateEffect.define<Range<Decoration>>({
  map({ from, to, value }, changes) {
    const pos = changes.mapPos(from, 1)
    if (changes.mapPos(to, -1) === pos + 1) return value.range(pos, pos + 1)
  },
})
const chips = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    const mapped = set.map(tr.changes)
    const added = tr.effects.filter(e => e.is(add)).map(e => e.value)
    return added.length ? mapped.update({ add: added, sort: true }) : mapped
  },
  provide: field => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of(view => view.state.field(field)),
  ],
})

// History already restores the text. Remember the payload of each deleted slot too.
export const restoreDeleted = invertedEffects.of(tr => {
  const effects: StateEffect<Range<Decoration>>[] = []
  tr.changes.iterChangedRanges((start, end) => {
    tr.startState.field(chips).between(start, end, (from, to, value) => {
      if (from >= start && to <= end) effects.push(add.of(value.range(from, to)))
    })
  })
  return effects
})

function encode(parts: Inline[], offset = 0) {
  let doc = ''
  const ranges: Range<Decoration>[] = []
  for (const part of parts) {
    if (part.kind === 'text') doc += part.text
    else {
      const from = offset + doc.length
      ranges.push(Decoration.replace({ widget: new ChipWidget(part) }).range(from, from + 1))
      doc += '\uFFFC'
    }
  }
  return { doc, ranges }
}

export function initial(parts: Inline[]) {
  const { doc, ranges } = encode(parts)
  return { doc, selection: { anchor: doc.length }, field: chips.init(() => Decoration.set(ranges)) }
}

export function replace(view: EditorView, from: number, to: number, parts: Inline[]) {
  const { doc, ranges } = encode(parts, from)
  view.dispatch({
    changes: { from, to, insert: doc }, effects: ranges.map(range => add.of(range)),
    selection: { anchor: from + doc.length }, scrollIntoView: true,
    annotations: isolateHistory.of('full'), userEvent: 'input.lumi',
  })
}

export function read(state: EditorState, from = 0, to = state.doc.length) {
  const out: Inline[] = []
  const iter = state.field(chips).iter(from)
  let pos = from
  while (iter.value && iter.from < to) {
    if (iter.from >= from) {
      if (pos < iter.from) out.push({ kind: 'text', text: state.sliceDoc(pos, iter.from) })
      out.push((iter.value.spec.widget as ChipWidget).part)
      pos = iter.to
    }
    iter.next()
  }
  if (pos < to) out.push({ kind: 'text', text: state.sliceDoc(pos, to) })
  return out
}

// Scan just the decorations on each keystroke, even after a large paste.
export function flags(state: EditorState) {
  let invocation = false, invalid = false, reference = false
  const it = state.field(chips).iter()
  while (it.value) {
    const { kind } = (it.value.spec.widget as ChipWidget).part
    if (kind === 'skill') {
      if (invocation || state.sliceDoc(0, it.from).trim()) invalid = true
      invocation = true
    }
    reference = true
    it.next()
  }
  return { invocation, invalid, reference, empty: !state.doc.length }
}
