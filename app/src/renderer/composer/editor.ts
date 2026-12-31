import { EditorState, type EditorSelection } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import { history, historyField, historyKeymap, standardKeymap, insertNewline } from '@codemirror/commands'
import { activeTarget, initial, label, read, replace, restoreDeleted, type Inline, type Target } from './parts'
import { dropped, threadMime } from '../strip/drag'
import { suggestions, type Menu } from './suggest'

declare global {
  interface Window { getPathForFile(file: File): string }
}

interface Actions {
  changed(state: EditorState): void
  send(): void
  attach(file: File): void
  error(message: string): void
  menu(menu?: Menu): void
}

// An external clipboard must not be able to invent invisible reference bindings.
const clipboardMime = 'application/x-lumi-parts'
let clipboard: { token: string, machine: string, parts: Inline[] } | undefined

// Reuse the editing position and undo stack only if the saved contents
// still match. Bound the cache independently of the number of open panes.
// No EditorView, DOM, remote connection or callback lives in the cache.
interface Resume {
  text: string
  selection: EditorSelection
  undo: unknown
  scroll: number
}
const recent = new Map<string, Resume>()

export function mount(parent: HTMLElement, project: string | undefined, parts: Inline[], target: () => Target, actions: Actions) {
  const key = () => JSON.stringify([target().machine, target().thread?.id, project])
  const saved = recent.get(key())
  recent.delete(key())
  let composing = false, pending = 0
  const blocked = (): boolean => composing || view.compositionStarted
  // Once the draft wraps, let the text use the full card. If that makes
  // it fit on a single line, reserve the controls' width before shrinking
  // again. Do the reads in CodeMirror's own layout pass, not on keydown.
  const controls = parent.parentElement!.querySelector<HTMLElement>('.composer-actions')!
  const sizing = {
    key: parent,
    read(view: EditorView) {
      if (!view.state.doc.length) return false
      if (view.state.doc.lines > 1 || view.contentHeight > view.defaultLineHeight * 1.6) return true
      if (!parent.hasAttribute('data-expanded')) return false
      const line = view.contentDOM.querySelector('.cm-line')
      if (!line) return false
      const range = document.createRange()
      range.selectNodeContents(line)
      return range.getBoundingClientRect().width + controls.offsetWidth + 10 > parent.clientWidth
    },
    write(expanded: boolean) { parent.toggleAttribute('data-expanded', expanded) },
  }
  function state(parts: Inline[], resume?: Resume): EditorState {
    const { field, doc, selection } = initial(parts)
    return EditorState.create({
      doc, selection: resume?.selection ?? selection,
      extensions: [
        field, activeTarget.of(target), restoreDeleted, history(),
        resume ? historyField.init(() => resume.undo) : [],
        EditorState.lineSeparator.of('\n'), EditorView.lineWrapping,
        keymap.of([...historyKeymap, ...standardKeymap]), placeholder('输入消息，@ 引用文件或线程，/ 选技能，$ 选工具…'),
        EditorView.contentAttributes.of({ 'aria-label': '消息', 'aria-multiline': 'true', 'aria-autocomplete': 'list' }),
        EditorView.updateListener.of(update => {
          if (update.docChanged || update.geometryChanged) update.view.requestMeasure(sizing)
          if (blocked() || (!update.docChanged && !update.selectionSet)) return
          if (update.docChanged) actions.changed(update.state)
          if (update.transactions.some(tr => tr.isUserEvent('input.lumi'))) menu.close()
          else void menu.update()
        }),
      ],
    })
  }
  const resume = saved && saved.text === JSON.stringify(parts) ? saved : undefined
  const view = new EditorView({ parent, state: state(parts, resume) })
  if (resume?.scroll) view.scrollDOM.scrollTop = resume.scroll
  const menu = suggestions(view, target, actions.menu, blocked)
  const size = new ResizeObserver(() => view.requestMeasure(sizing))
  size.observe(controls)
  const events = new AbortController()
  const capture = { capture: true, signal: events.signal }
  const selection = () => view.state.selection.main
  const insert = (parts: Inline[], { from, to }: { from: number, to: number } = selection()) =>
    replace(view, from, to, parts)
  const insertText = (text: string) => insert([{ kind: 'text', text: text.replace(/\r\n?/g, '\n') }])
  view.contentDOM.addEventListener('blur', menu.close, capture)
  parent.addEventListener('compositionstart', () => {
    composing = true
    menu.close()
  }, capture)
  parent.addEventListener('compositionend', () => {
    composing = false
    pending = requestAnimationFrame(() => {
      if (!blocked()) {
        actions.changed(view.state)
        void menu.update()
      }
    })
  }, capture)
  parent.addEventListener('beforeinput', e => {
    // A multi-line insert (e.g. dictation) is one edit. Left to Chromium it
    // generates a separate DOM change and editor transaction per line.
    if (e.inputType === 'insertText' && e.cancelable && !e.isComposing && !blocked() && e.data && /[\r\n]/.test(e.data)) {
      e.preventDefault()
      e.stopPropagation()
      insertText(e.data)
      return
    }
    // Chromium can emit a non-composing paragraph edit during IME confirmation.
    if (blocked() && (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak')) {
      e.preventDefault()
      e.stopPropagation()
    }
  }, capture)
  parent.addEventListener('keydown', e => {
    // Interactive widgets live inside the contenteditable. Their Enter
    // activates the widget and must never reach the composer send binding.
    if (e.target !== view.contentDOM) return
    if (e.isComposing || e.keyCode === 229 || blocked()) {
      if (e.key === 'Enter') e.stopPropagation()
      return
    }
    const newline = e.key === 'Enter' && e.shiftKey
    const handled = !newline && menu.key(e.key)
    if (!handled && e.key !== 'Enter') return
    e.preventDefault()
    e.stopPropagation()
    if (newline) insertNewline(view)
    else if (!handled && !e.repeat) actions.send()
  }, capture)

  function addFiles(source: FileList | DataTransfer, range: { from: number, to: number } = selection()) {
    const paths: Inline[] = []
    const files = source instanceof DataTransfer ? source.files : source
    const items = source instanceof DataTransfer ? [...source.items].filter(i => i.kind === 'file') : []
    for (const [i, file] of [...files].entries()) {
      const directory = items[i]?.webkitGetAsEntry()?.isDirectory
      if (!directory && (file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(file.name))) actions.attach(file)
      else if (target().host) actions.error('远程线程无法引用本机文件，只能附加图片')
      else {
        const path = window.getPathForFile(file)
        if (path) {
          if (paths.length) paths.push({ kind: 'text', text: ' ' })
          paths.push({ kind: directory ? 'directory' : 'file', path })
        } else actions.error('无法获取本机文件路径')
      }
    }
    if (paths.length) insert(paths, range)
    view.focus()
  }

  for (const kind of ['copy', 'cut', 'paste'] as const) parent.addEventListener(kind, e => {
    const data = e.clipboardData
    if (!data || blocked()) return
    const { from, to } = selection()
    if (kind === 'paste') {
      if (data.files.length) addFiles(data)
      else if (clipboard && clipboard.machine === target().machine && data.getData(clipboardMime) === clipboard.token) {
        insert(clipboard.parts)
      } else if (data.types.includes('text/plain')) {
        insertText(data.getData('text/plain'))
      } else return
    } else {
      if (from === to) return
      const parts = read(view.state, from, to)
      data.setData('text/plain', parts.map(p => label(p, target())).join(''))
      clipboard = undefined
      if (parts.some(p => p.kind !== 'text')) {
        clipboard = { machine: target().machine, token: crypto.randomUUID(), parts }
        data.setData(clipboardMime, clipboard.token)
      }
      if (kind === 'cut') insert([])
    }
    e.preventDefault()
    e.stopPropagation()
  }, capture)

  const cursor = document.createElement('div')
  cursor.className = 'composer-caret'
  const hide = () => cursor.remove()
  const card = parent.closest<HTMLElement>('.pane')!
  const composer = parent.closest('.composer')!
  // The first snapshot can replace the transcript between dragover and drop.
  card.addEventListener('dragenter', e => {
    const data = e.dataTransfer
    if (!data?.types.includes('Files') || blocked()) return
    e.preventDefault()
    data.dropEffect = 'copy'
  }, capture)
  for (const kind of ['dragover', 'drop'] as const) card.addEventListener(kind, e => {
    const data = e.dataTransfer
    if (!data || (!data.types.includes(threadMime) && !data.types.includes('Files'))) return
    if (data.types.includes(threadMime) && !composer.contains(e.target as Node)) return
    e.preventDefault()
    e.stopPropagation()
    hide()
    if (blocked()) return
    const pos = composer.contains(e.target as Node)
      ? view.posAtCoords({ x: e.clientX, y: e.clientY }, false) : selection().head
    if (kind === 'dragover') {
      data.dropEffect = 'copy'
      const rect = view.coordsAtPos(pos)
      if (rect) {
        cursor.style.left = rect.left + 'px'
        cursor.style.top = rect.top + 'px'
        cursor.style.height = rect.bottom - rect.top + 'px'
        parent.append(cursor)
      }
    } else if (data.types.includes(threadMime)) {
      const item = dropped(data, target().store)
      const destination = target()
      if (!item?.machine || item.machine !== destination.machine || !destination.threads.has(item.thread)) {
        return actions.error('只能引用同一台机器上的线程')
      }
      view.focus()
      insert([{ kind: 'thread', id: item.thread }], { from: pos, to: pos })
    } else addFiles(data, { from: pos, to: pos })
  }, capture)
  card.addEventListener('dragleave', hide, capture)
  document.addEventListener('dragend', hide, capture)

  return {
    view, addFiles, blocked, refreshCapabilities: menu.refreshCapabilities,
    reset(parts: Inline[] = []) {
      menu.close()
      view.setState(state(parts))
      view.requestMeasure(sizing)
      actions.changed(view.state)
    },
    destroy() {
      const id = key()
      recent.delete(id)
      if (!blocked() && view.state.doc.length && view.state.doc.length <= 256 * 1024) {
        const { state } = view
        recent.set(id, { text: JSON.stringify(read(state)), selection: state.selection,
          undo: state.field(historyField), scroll: view.scrollDOM.scrollTop })
        if (recent.size > 12) recent.delete(recent.keys().next().value!)
      }
      size.disconnect()
      events.abort()
      cancelAnimationFrame(pending)
      hide()
      menu.close()
      view.destroy()
    },
  }
}

export type Editor = ReturnType<typeof mount>
