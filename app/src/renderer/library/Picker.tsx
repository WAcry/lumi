import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, FolderPlus, Search, type LucideIcon } from 'lucide-react'
import { useVirtualizer } from '@tanstack/react-virtual'

export interface Choice {
  id: string, name: string, icon: LucideIcon
  detail?: string, hint?: string, selected?: boolean, count?: number, draft?: boolean
}

// Projects, like sessions, can number in the thousands. Keep the input
// focused for IME and arrow navigation while the result window moves.
export function Picker({ label, choices, choose, detailed, create, children }: {
  children?: ReactNode, label: string, choices: Choice[], choose(id: string): void, detailed?: boolean, create?(query: string): void
}) {
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState<string>()
  const terms = query.trim().toLowerCase().split(/\s+/)
  const list = query.trim() ? choices.filter(item => {
    const text = [item.name, item.detail, item.hint].join(' ').toLowerCase()
    return terms.every(term => text.includes(term))
  }) : choices
  const name = query.trim()
  if (create && name && !list.some(item => item.name === name)) {
    list.push({ id: 'new', name: '创建“' + name + '”并移入', icon: FolderPlus })
  }
  function select(id: string) {
    if (id === 'new' && create) create(name)
    else choose(id)
  }
  // Recent activity can reorder projects between an arrow key and Enter.
  const active = list.length ? Math.max(0, list.findIndex(item => item.id === cursor)) : -1
  const selectedID = list[active]?.id
  if (cursor !== selectedID) setCursor(selectedID)
  const box = useRef<HTMLDivElement>(null)
  const id = useId()
  const size = detailed ? 46 : 34
  const v = useVirtualizer({
    count: list.length, getScrollElement: () => box.current, getItemKey: i => list[i].id,
    estimateSize: () => size, overscan: 5,
  })
  useLayoutEffect(() => {
    if (active >= 0) v.scrollToIndex(active, { align: 'auto' })
  }, [query, active, v])
  const visible = v.getVirtualItems()
  return <>
    <label className="library-find">
      <Search size={15} />
      <input role="combobox" type="text" aria-label={label} placeholder={label + '…'} aria-expanded="true"
        aria-controls={id} autoComplete="off" maxLength={create ? 60 : undefined} value={query} onChange={e => { setQuery(e.target.value); setCursor(undefined) }}
        aria-activedescendant={visible.some(item => item.index === active) ? id + active : undefined}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || !list.length) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setCursor(list[(active + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length].id)
          } else if (e.key === 'Enter') {
            e.preventDefault()
            if (!e.repeat) select(list[active].id)
          }
        }} />
    </label>
    <div className="library-choices" id={id} role="listbox" aria-label={label} ref={box}>
      <div style={{ height: list.length * size }}>
        {visible.map(({ index, start }) => {
          const { id: key, icon: Icon, name, detail, hint, count, selected } = list[index]
          return <button type="button" role="option" tabIndex={-1} id={id + index} key={key} title={hint ?? detail ?? name}
            style={{ height: size, transform: 'translateY(' + start + 'px)' }} aria-selected={active === index}
            onMouseMove={e => { if (e.movementX || e.movementY) setCursor(key) }}
            onMouseDown={e => e.preventDefault()} onClick={() => select(key)}>
            <Icon size={16} />
            <span>{name}{detail && <small dir="auto">{detail}</small>}</span>
            {list[index].draft && <small>草稿</small>}
            {selected ? <Check size={15} /> : count !== undefined && <small>{count}</small>}
          </button>
        })}
      </div>
      {!list.length && <div className="library-hint">没有匹配项</div>}
    </div>
    {!name && children}
  </>
}
