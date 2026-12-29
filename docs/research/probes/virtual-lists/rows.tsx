import { memo, useState, useSyncExternalStore } from 'react'

export const LAST = 20199
export const ROW = 28
export type Item = { id: number; text: string }
export type Align = 'start' | 'center' | 'end'
export type Control = {
  jump: (index: number, align: Align) => void
  pinned: boolean
  stream: ReturnType<typeof createStream>
  active: number
  collapsed: Set<number>
  drags: number[]
}

export type ListProps = {
  data: Item[]
  control: Control
  tree: boolean
  prepend: boolean
}

export function createStream() {
  let n = 0
  const subs = new Set<() => void>()
  return {
    tick() { n++; subs.forEach(f => f()) },
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f) } },
    value: () => n,
  }
}

export function items(first: number, count: number, pane: number, tree = false): Item[] {
  return Array.from({ length: count }, (_, i) => {
    const id = first + i
    const body = 'Thread ' + pane + ' event ' + id + ' — '
    const text = tree ? body : body + '检查任务状态，同时保留历史。A short response with several tokens. '.repeat(1 + id * 17 % 13)
    return { id, text }
  })
}

// Local SVG gives a real image with an intrinsic aspect ratio, without network IO.
const image = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#aec8d9"/></svg>'
)

function Tools({ id }: { id: number }) {
  const [open, setOpen] = useState(false)
  return <>
    <button onClick={() => setOpen(!open)}>Tools {id}</button>
    {open && <pre>{'tool result\n'.repeat(20)}</pre>}
  </>
}

function Tail({ control }: { control: Control }) {
  const n = useSyncExternalStore(control.stream.subscribe, control.stream.value)
  return <pre data-tick={n}>{'streaming\n'.repeat(1 + n)}</pre>
}

export const Message = memo(function Message({ item, control }: { item: Item; control: Control }) {
  const { id, text } = item
  return <article data-id={id}>
    {id === LAST ? <Tail control={control}/> :
      id % 97 === 0 ? <pre style={{height: 2996, overflow: 'hidden'}}>{text.repeat(40)}</pre> :
      id % 10 === 0 ? <Tools id={id}/> :
      id === 9014 ? <img data-src={image} alt=""/> :
      id % 10 === 4 ? <img src={image} alt="fixture"/> :
      id % 10 === 7 ? <pre>{text + '\n' + text}</pre> :
      <p><strong>#{id}</strong> {text} <code>done()</code></p>}
  </article>
})

export function renderRow(item: Item, control: Control, tree: boolean) {
  const { id, text } = item
  return tree ? <div key={id} data-id={id} id={'row-' + id} role="treeitem"
    aria-level={id % 100 ? 2 : 1} aria-selected={id === control.active}
    aria-expanded={id % 100 ? undefined : !control.collapsed.has(id)}
    draggable onDragStart={e => {
      e.dataTransfer.setData('text/plain', String(id))
      control.drags.push(id)
    }}>{text}</div> : <Message key={id} item={item} control={control}/>
}
