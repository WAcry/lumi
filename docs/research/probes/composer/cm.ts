import { EditorSelection, EditorState, StateEffect, StateField, type Range } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from '@codemirror/view'
import { history, invertedEffects, isolateHistory, redo, standardKeymap, undo } from '@codemirror/commands'
import { mount, text, type Chip, type Part } from './parts'
import { start } from './composer'

const roots = new WeakMap<HTMLElement, () => void>()

class BadgeWidget extends WidgetType {
  constructor(readonly chip: Chip) { super() }
  toDOM() {
    const { dom, destroy } = mount(this.chip)
    roots.set(dom, destroy)
    return dom
  }
  destroy(dom: HTMLElement) { roots.get(dom)?.() }
}

// Only decorated slots are chips. Pasted U+FFFC is just text.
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
    const added = tr.effects.filter(effect => effect.is(add)).map(effect => effect.value)
    return added.length ? mapped.update({ add: added, sort: true }) : mapped
  },
  provide: field => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of(view => view.state.field(field)),
  ],
})

// Text history restores slots. Supply the chip payloads removed by each change, including undo.
const restoreDeleted = invertedEffects.of(tr => {
  const effects: StateEffect<Range<Decoration>>[] = []
  tr.changes.iterChangedRanges((start, end) => {
    tr.startState.field(chips).between(start, end, (from, to, value) => {
      if (from >= start && to <= end) effects.push(add.of(value.range(from, to)))
    })
  })
  return effects
})

function encode(parts: Part[], base = 0) {
  let doc = ''
  const ranges: Range<Decoration>[] = []
  for (const part of parts) {
    if (part.type === 'text') doc += part.text
    else {
      const from = base + doc.length
      ranges.push(Decoration.replace({ widget: new BadgeWidget(part) }).range(from, from + 1))
      doc += '\uFFFC'
    }
  }
  return { doc, ranges }
}

start((parent, changed) => {
  function state(parts: Part[]) {
    const { doc, ranges } = encode(parts)
    return EditorState.create({
      doc, selection: { anchor: doc.length },
      extensions: [
        chips.init(() => Decoration.set(ranges)), restoreDeleted, history(),
        EditorState.lineSeparator.of('\n'), EditorView.lineWrapping, keymap.of(standardKeymap),
        EditorView.updateListener.of(update => {
          if (update.docChanged || update.selectionSet) {
            changed(!update.transactions.some(tr => tr.isUserEvent('input.lumi')))
          }
        }),
      ],
    })
  }
  const view = new EditorView({ parent, state: state([]) })
  return {
    dom: view.contentDOM,
    composing: () => view.compositionStarted,
    length: () => view.state.doc.length,
    range: () => view.state.selection.main,
    read(from = 0, to = view.state.doc.length) {
      const out: Part[] = []
      const iter = view.state.field(chips).iter(from)
      let pos = from
      while (iter.value && iter.from < to) {
        if (iter.from >= from) {
          if (pos < iter.from) out.push(text(view.state.sliceDoc(pos, iter.from)))
          out.push((iter.value.spec.widget as BadgeWidget).chip)
          pos = iter.to
        }
        iter.next()
      }
      if (pos < to) out.push(text(view.state.sliceDoc(pos, to)))
      return out
    },
    restore(parts) { view.setState(state(parts)) },
    select(from, to = from) { view.dispatch({ selection: EditorSelection.range(from, to) }) },
    replace(from, to, parts) {
      const { doc, ranges } = encode(parts, from)
      view.dispatch({
        changes: { from, to, insert: doc }, effects: ranges.map(range => add.of(range)),
        selection: { anchor: from + doc.length }, scrollIntoView: true,
        annotations: isolateHistory.of('full'), userEvent: 'input.lumi',
      })
    },
    history: forward => (forward ? redo : undo)(view),
    // A precise hit test can return null for the empty line's <br>.
    pos: (x, y) => view.state.doc.length ? view.posAtCoords({ x, y }) : 0,
    coords: pos => view.coordsAtPos(pos),
  }
})
