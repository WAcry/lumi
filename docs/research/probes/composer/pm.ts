import { Fragment, Schema, type Node } from 'prosemirror-model'
import { EditorState, TextSelection } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { closeHistory, history, redo, undo } from 'prosemirror-history'
import 'prosemirror-view/style/prosemirror.css'
import { mount, text, type Part } from './parts'
import { start } from './composer'

// A flat document keeps offsets identical to UTF-16 offsets with one slot per chip.
const schema = new Schema({
  nodes: {
    doc: { content: 'inline*', whitespace: 'pre' },
    text: { group: 'inline' },
    chip: {
      inline: true, group: 'inline', atom: true, selectable: false,
      attrs: { part: {} },
      toDOM: node => ['span', { 'data-kind': node.attrs.part.type }],
    },
  },
})

function content(parts: Part[]) {
  const nodes: Node[] = []
  for (const part of parts) {
    if (part.type !== 'text') nodes.push(schema.node('chip', { part }))
    else if (part.text) nodes.push(schema.text(part.text))
  }
  return Fragment.from(nodes)
}

function state(parts: Part[]) {
  const doc = schema.node('doc', null, content(parts))
  return EditorState.create({ doc, selection: TextSelection.atEnd(doc), plugins: [history()] })
}

start((parent, changed) => {
  const view = new EditorView(parent, {
    state: state([]),
    nodeViews: { chip: node => mount(node.attrs.part) },
    dispatchTransaction(tr) {
      view.updateState(view.state.apply(tr))
      if (tr.docChanged || tr.selectionSet) changed(!tr.getMeta('explicitInsert'))
    },
  })
  return {
    dom: view.dom,
    composing: () => view.composing,
    length: () => view.state.doc.content.size,
    range: () => view.state.selection,
    read(from = 0, to = view.state.doc.content.size) {
      const out: Part[] = []
      view.state.doc.content.cut(from, to).forEach(node => {
        out.push(node.isText ? text(node.text!) : node.attrs.part)
      })
      return out
    },
    restore(parts) { view.updateState(state(parts)) },
    select(from, to = from) {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)))
    },
    replace(from, to, parts) {
      const fragment = content(parts)
      const tr = closeHistory(view.state.tr).replaceWith(from, to, fragment)
      tr.setSelection(TextSelection.create(tr.doc, from + fragment.size))
      view.dispatch(tr.setMeta('explicitInsert', true).scrollIntoView())
    },
    history: forward => (forward ? redo : undo)(view.state, view.dispatch),
    pos: (left, top) => view.posAtCoords({ left, top })?.pos ?? null,
    coords: pos => view.coordsAtPos(pos),
  }
})
