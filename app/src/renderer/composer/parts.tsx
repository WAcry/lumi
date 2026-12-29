import { createRoot, type Root } from 'react-dom/client'
import { File, Plug, Sparkle, SquareSlash } from 'lucide-react'
import { EditorState, StateEffect, StateField, type Range } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { invertedEffects, isolateHistory } from '@codemirror/commands'
import type { IndexStore } from '../indexStore'
import type { Summary } from '../../shared/messages'
import './chips.css'

export type ImagePart = { kind: 'image', id: string, name: string, path?: string }
export type Chip =
  | { kind: 'thread', id: string }
  | { kind: 'file', path: string }
  | { kind: 'skill', name: string, path: string }
  | { kind: 'tool', name: string, server: string }
  | { kind: 'command', name: string }
export type Inline = { kind: 'text', text: string } | Chip
export type Part = Inline | ImagePart
export interface Instance { id: string, harness: string, name?: string, color?: string }
export interface Target {
  store: IndexStore
  host: string
  cwd: string
  instance: string
  instances: Instance[]
  thread?: Summary
  threads: Map<string, Summary>
}
export interface Capability {
  kind: 'model' | 'permission' | 'server' | 'tool' | 'skill' | 'command'
  name: string
  path?: string
  server?: string
  description?: string
  efforts?: string[]
  defaultEffort?: string
  default?: boolean
  terminal?: boolean
}
export function list({ store, host, instance, cwd, thread }: Target, kinds: string[], server?: string) {
  const scope = thread ? { thread: thread.id } : { instance, cwd }
  return store.bridge.command<{ items: Capability[], partial?: boolean }>(host, 'caps.list', { ...scope, kinds, server })
}

export function color(thread: Summary | undefined, instances: Instance[]) {
  return thread?.color || instances.find(i => i.id === thread?.instance)?.color ||
    (thread?.harness === 'codex' ? '#4a7fd9' : thread?.harness === 'claude' ? '#d97a4a' : 'var(--accent)')
}
export function label(part: Inline, target: Target) {
  switch (part.kind) {
    case 'text': return part.text
    case 'thread': return target.threads.get(part.id)?.name || part.id
    case 'tool': return part.server + ' · ' + part.name
    case 'command': return '/' + part.name
    case 'skill': return part.name
    case 'file': {
      const base = target.cwd.replaceAll('\\', '/').replace(/\/$/, '') + '/'
      const path = part.path.replaceAll('\\', '/')
      return target.cwd && path.startsWith(base) ? path.slice(base.length) : part.path
    }
  }
}

export const threadMime = 'application/x-lumi-thread'
const icons = { file: File, skill: Sparkle, tool: Plug, command: SquareSlash }
const roots = new WeakMap<HTMLElement, { root: Root, part: Chip }>()

function renderChip(root: Root, part: Chip, target: Target) {
  const text = label(part, target)
  if (part.kind === 'thread') {
    const dot = color(target.threads.get(part.id), target.instances)
    root.render(<><span className="dot" style={{ backgroundColor: dot }} />{text}</>)
  } else {
    const Icon = icons[part.kind]
    root.render(<><Icon size={13} strokeWidth={1.75} />{text}</>)
  }
}

// A rename, new instance colors or a different cwd changes presentation only.
export function refreshLabels(parent: HTMLElement, target: Target) {
  for (const node of parent.querySelectorAll<HTMLElement>('.chip')) {
    const entry = roots.get(node)
    if (entry) renderChip(entry.root, entry.part, target)
  }
}

class ChipWidget extends WidgetType {
  constructor(readonly part: Chip, private target: () => Target) { super() }
  toDOM() {
    const part = this.part, target = this.target()
    const node = document.createElement('span')
    node.className = 'chip'
    node.dataset.kind = part.kind
    const text = label(part, target)
    node.title = part.kind === 'thread' ? part.id : 'path' in part ? part.path : text
    const root = createRoot(node)
    roots.set(node, { root, part })
    if (part.kind === 'thread') {
      node.draggable = true
      node.ondragstart = e => {
        e.stopPropagation()
        e.dataTransfer!.setData(threadMime, part.id)
      }
    }
    renderChip(root, part, target)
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

function encode(parts: Inline[], target: () => Target, offset = 0) {
  let doc = ''
  const ranges: Range<Decoration>[] = []
  for (const part of parts) {
    if (part.kind === 'text') doc += part.text
    else {
      const from = offset + doc.length
      ranges.push(Decoration.replace({ widget: new ChipWidget(part, target) }).range(from, from + 1))
      doc += '\uFFFC'
    }
  }
  return { doc, ranges }
}

export function initial(parts: Inline[], target: () => Target) {
  const { doc, ranges } = encode(parts, target)
  return { doc, selection: { anchor: doc.length }, field: chips.init(() => Decoration.set(ranges)) }
}

export function replace(view: EditorView, target: () => Target, from: number, to: number, parts: Inline[]) {
  const { doc, ranges } = encode(parts, target, from)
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
  let file = false, invocation = false, invalid = false, reference = false
  const it = state.field(chips).iter()
  while (it.value) {
    const { kind } = (it.value.spec.widget as ChipWidget).part
    if (kind === 'command' || kind === 'skill') {
      if (invocation || state.sliceDoc(0, it.from).trim()) invalid = true
      invocation = true
    }
    file ||= kind === 'file'
    reference = true
    it.next()
  }
  return { file, invocation, invalid, reference, empty: !state.doc.length }
}
