import { createRoot } from 'react-dom/client'

export type Chip =
  | { type: 'thread'; id: string }
  | { type: 'file'; path: string }
  | { type: 'skill'; name: string }
  | { type: 'tool'; server: string; name: string }
  | { type: 'image'; id: string; name: string }
export type Part = { type: 'text'; text: string } | Chip

export interface Editor {
  dom: HTMLElement
  composing(): boolean
  length(): number
  range(): { from: number; to: number }
  read(from?: number, to?: number): Part[]
  restore(parts: Part[]): void
  select(from: number, to?: number): void
  replace(from: number, to: number, parts: Part[]): void
  history(redo: boolean): void
  pos(x: number, y: number): number | null
  coords(pos: number): { left: number; top: number; bottom: number } | null
}

export function text(value: string): Part {
  // Windows clipboard data can have hundreds of thousands of CRLF pairs.
  const normalized = value.includes('\r') ? value.split('\r\n').join('\n').replaceAll('\r', '\n') : value
  return { type: 'text', text: normalized }
}

export function label(part: Part): string {
  switch (part.type) {
    case 'text': return part.text
    case 'thread': return '@' + part.id
    case 'file': return '@' + part.path
    case 'skill': return '$' + part.name
    case 'tool': return '$' + part.server + ':' + part.name
    case 'image': return part.name
  }
}

function Badge({ chip }: { chip: Chip }) {
  const icon = { thread: '↗', file: '▤', skill: '✦', tool: '⚙', image: '▧' }[chip.type]
  const kind = { thread: '线程', file: '路径', skill: '技能', tool: 'MCP 工具', image: '图片附件' }[chip.type]
  return <span className="badge" title={kind + ' · ' + label(chip)}>
    <span aria-hidden="true">{icon} </span>{label(chip)}
  </span>
}

export function mount(chip: Chip) {
  const dom = document.createElement('span')
  dom.contentEditable = 'false'
  dom.dataset.kind = chip.type
  const root = createRoot(dom)
  root.render(<Badge chip={chip} />)
  return { dom, destroy: () => root.unmount() }
}
