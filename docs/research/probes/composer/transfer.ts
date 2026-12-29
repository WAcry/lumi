import { label, text, type Editor, type Part } from './parts'

const internal = 'application/x-lumi-parts+json'
const thread = 'application/x-lumi-thread'
const attachments = new Map<string, File>()

function valid(part: any): part is Part {
  const field = (v: unknown) => typeof v === 'string' && v.length > 0
  switch (part?.type) {
    case 'text': return typeof part.text === 'string' && !part.text.includes('\r')
    case 'file': return field(part.path)
    case 'thread': return field(part.id)
    case 'skill': return field(part.name)
    case 'tool': return field(part.server) && field(part.name)
    case 'image': return field(part.id) && field(part.name)
    default: return false
  }
}

function decode(data: DataTransfer, drop: boolean): Part[] {
  try {
    if (drop && data.types.includes(thread)) {
      const { id } = JSON.parse(data.getData(thread))
      const part = { type: 'thread', id }
      if (valid(part)) return [part]
    }
    if (data.types.includes(internal)) {
      const parts = JSON.parse(data.getData(internal))
      if (Array.isArray(parts) && parts.every(valid)) return parts
    }
  } catch { /* Invalid custom data falls through to files or plain text. */ }
  if (data.files.length) return Array.from(data.files, (file): Part => {
    if (!file.type.startsWith('image/')) return { type: 'file', path: file.name }
    const id = crypto.randomUUID()
    attachments.set(id, file)
    return { type: 'image', id, name: file.name }
  })
  if (data.types.includes('text/plain')) return [text(data.getData('text/plain'))]
  if (data.types.includes('text/html')) {
    const template = document.createElement('template')
    template.innerHTML = data.getData('text/html')
    template.content.querySelectorAll('script,style').forEach(node => node.remove())
    template.content.querySelectorAll('br').forEach(node => node.replaceWith('\n'))
    template.content.querySelectorAll('p,div,li').forEach(node => node.append('\n'))
    return [text(template.content.textContent ?? '')]
  }
  return []
}

export function transfer(host: HTMLElement, editor: Editor, blocked: () => boolean) {
  const caret = document.querySelector<HTMLElement>('#caret')!
  const hide = () => { caret.hidden = true }
  document.querySelector<HTMLElement>('#thread')!.ondragstart = event => {
    event.dataTransfer!.setData(thread, JSON.stringify({ id: 'Atlas' }))
  }
  for (const kind of ['copy', 'cut', 'paste'] as const) {
    host.addEventListener(kind, event => {
      const data = event.clipboardData
      if (!data || blocked()) return
      event.preventDefault()
      event.stopPropagation()
      const { from, to } = editor.range()
      if (kind === 'paste') {
        const parts = decode(data, false)
        if (parts.length) editor.replace(from, to, parts)
      } else if (from !== to) {
        const parts = editor.read(from, to)
        data.setData('text/plain', parts.map(label).join(''))
        data.setData(internal, JSON.stringify(parts))
        if (kind === 'cut') editor.replace(from, to, [])
      }
    }, true)
  }
  for (const kind of ['dragover', 'drop'] as const) {
    host.addEventListener(kind, event => {
      event.preventDefault()
      event.stopPropagation()
      hide()
      const data = event.dataTransfer
      if (!data || blocked()) return
      const pos = editor.pos(event.clientX, event.clientY)
      if (pos == null) return
      if (kind === 'drop') {
        const parts = decode(data, true)
        editor.dom.focus()
        if (parts.length) editor.replace(pos, pos, parts)
      } else {
        data.dropEffect = 'copy'
        const rect = editor.coords(pos)
        if (rect) {
          caret.hidden = false
          caret.style.left = rect.left + 'px'
          caret.style.top = rect.top + 'px'
          caret.style.height = rect.bottom - rect.top + 'px'
        }
      }
    }, true)
  }
  host.addEventListener('dragleave', hide)
  document.addEventListener('dragend', hide)
  return attachments
}
