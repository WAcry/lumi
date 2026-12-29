import { label, type Editor, type Part } from './parts'

function query(editor: Editor) {
  const { from, to } = editor.range()
  if (from !== to) return
  const offset = Math.max(0, from - 67)
  const prefix = editor.read(offset, from).map(p => p.type === 'text' ? p.text : '\uFFFC').join('')
  const match = /(?:^|\s)([@$])([\p{L}\p{M}\p{N}_.:-]{0,64})$/u.exec(prefix)
    ?? (offset === 0 && /^(\/)([\w-]{0,64})$/.exec(prefix))
  if (!match) return
  const [, trigger, q] = match
  return { trigger, q, from: from - q.length - 1, to }
}

export function suggestions(editor: Editor, blocked: () => boolean) {
  const list = document.querySelector<HTMLElement>('#options')!
  let request: AbortController | undefined
  let active: ReturnType<typeof query>
  let options: Part[] = []
  let index = 0

  function close() {
    request?.abort()
    active = undefined
    options = []
    list.hidden = true
    list.replaceChildren()
    editor.dom.removeAttribute('aria-activedescendant')
  }

  function choose() {
    if (!active || !options[index] || blocked()) return
    const { from, to } = active
    const item = options[index]
    close()
    editor.replace(from, to, [item])
  }

  function render() {
    list.hidden = false
    list.replaceChildren(...options.map((part, i) => {
      const row = document.createElement('div')
      row.id = 'candidate-' + i
      row.role = 'option'
      row.ariaSelected = String(i === index)
      row.textContent = label(part)
      row.onmousedown = event => { event.preventDefault(); index = i; choose() }
      return row
    }))
    editor.dom.setAttribute('aria-activedescendant', 'candidate-' + index)
  }

  async function update() {
    close()
    if (blocked() || document.activeElement !== editor.dom) return
    active = query(editor)
    if (!active) return
    const { trigger, q } = active
    request = new AbortController()
    const { signal } = request
    try {
      const response = await fetch('/search?' + new URLSearchParams({ trigger, q }), { signal })
      if (!response.ok) throw new Error('search failed')
      const rows: Part[] = await response.json()
      if (signal.aborted || blocked()) return
      if (!rows.length) return close()
      options = rows
      index = 0
      render()
    } catch {
      if (!signal.aborted) close()
    }
  }

  return {
    close, update,
    key(key: string) {
      if (!active) return false
      if (key === 'Escape') close()
      else if (key === 'Enter' || key === 'Tab') choose()
      else if (options.length && (key === 'ArrowUp' || key === 'ArrowDown')) {
        index = (index + (key === 'ArrowUp' ? -1 : 1) + options.length) % options.length
        render()
      } else return false
      return true
    },
  }
}
