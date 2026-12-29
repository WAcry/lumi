import { text, type Editor, type Part } from './parts'
import { suggestions } from './suggest'
import { transfer } from './transfer'
import './style.css'

export function start(create: (host: HTMLElement, changed: (suggest?: boolean) => void) => Editor) {
  const host = document.querySelector<HTMLElement>('#host')!
  const output = document.querySelector('output')!
  let composing = false
  const sent: Part[][] = []
  const editor = create(host, changed)
  const blocked = () => composing || editor.composing()
  const menu = suggestions(editor, blocked)
  const files = transfer(host, editor, blocked)
  const dom = editor.dom
  dom.role = 'textbox'
  dom.ariaLabel = '消息'
  dom.ariaMultiLine = 'true'
  dom.setAttribute('aria-controls', 'options')
  dom.setAttribute('aria-autocomplete', 'list')
  dom.spellcheck = false

  function changed(suggest = true) {
    host.dataset.empty = String(!editor.length())
    if (suggest) void menu.update()
    else menu.close()
  }

  host.addEventListener('compositionstart', () => {
    composing = true
    menu.close()
  }, true)
  host.addEventListener('compositionend', () => {
    composing = false
    // Both editors may still have pending DOM mutations in the event handler.
    requestAnimationFrame(() => changed())
  }, true)
  host.addEventListener('beforeinput', event => {
    // A full Enter can generate a separate, non-composing paragraph edit.
    // Preserve insertCompositionText and the IME's default candidate handling.
    if (blocked() && (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak')) {
      event.preventDefault()
      event.stopPropagation()
    }
  }, true)
  dom.addEventListener('blur', menu.close)
  host.addEventListener('keydown', event => {
    const { key, shiftKey, ctrlKey, metaKey } = event
    if (event.isComposing || event.keyCode === 229 || blocked()) {
      // Leave candidate confirmation to the IME. Don't run a newline/send binding.
      if (key === 'Enter') event.stopPropagation()
      return
    }
    const mod = ctrlKey || metaKey
    const history = mod && ['z', 'y'].includes(key.toLowerCase())
    const newline = key === 'Enter' && shiftKey
    if (!history && !newline && menu.key(key)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (!history && key !== 'Enter') return
    event.preventDefault()
    event.stopPropagation()
    if (history) editor.history(shiftKey || key.toLowerCase() === 'y')
    else if (newline) {
      const { from, to } = editor.range()
      editor.replace(from, to, [text('\n')])
    } else {
      sent.push(editor.read())
      output.value = JSON.stringify(sent.at(-1), null, 2)
    }
  }, true)

  // Test bridge. Draft restore also resets history, so undo cannot reach a previous thread.
  Object.assign(window, { probe: {
    editor, sent, files, blocked,
    restore(parts: Part[]) {
      menu.close()
      editor.restore(parts)
      dom.focus()
      host.dataset.empty = String(!editor.length())
      output.value = ''
      sent.length = 0
    },
  } })
  dom.focus()
  changed()
}
