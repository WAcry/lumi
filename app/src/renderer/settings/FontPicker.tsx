import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Search } from 'lucide-react'
import { fontNames } from '../../shared/appearance'
import { family } from '../appearance'
import { place } from '../position'

const aliases = new Map(Object.entries({
  'Microsoft YaHei': '微软雅黑', 'Microsoft YaHei UI': '微软雅黑 UI', 'Microsoft JhengHei': '微软正黑体',
  SimHei: '黑体', SimSun: '宋体', NSimSun: '新宋体', FangSong: '仿宋', KaiTi: '楷体', DengXian: '等线',
  'PingFang SC': '苹方', 'Songti SC': '宋体', 'Kaiti SC': '楷体', 'Heiti SC': '黑体',
  'Noto Sans CJK SC': '思源黑体', 'Noto Serif CJK SC': '思源宋体',
}))
const fixed = /mono|\bcode\b|console|courier|consolas|menlo|cascadia|iosevka|inconsolata|等宽/i

// Only ask Chromium for family names after a user opens the picker.
// A manual family or fallback list works without local font access.
async function localFonts() {
  const browser = window as Window & { queryLocalFonts?(): Promise<{ family: string }[]> }
  const fonts = await browser.queryLocalFonts?.()
  return [...new Set(fonts?.map(font => font.family))].sort((a, b) => a.localeCompare(b))
}

interface Props {
  label: string
  value: string
  placeholder: string
  mono?: boolean
  change(value: string): void
}

function options(fonts: string[], value: string, query: string) {
  const names = fontNames(query)
  const last = /[,，]\s*$/.test(query) ? '' : names.pop() ?? ''
  const term = last.toLowerCase()
  for (let i = 0; i < names.length; i++) {
    const lower = names[i].toLowerCase()
    names[i] = fonts.find(f => f.toLowerCase() === lower || aliases.get(f)?.toLowerCase() === lower) ?? names[i]
  }
  const matches = fonts.filter(name => !names.includes(name) && (
    name.toLowerCase().includes(term) || aliases.get(name)?.toLowerCase().includes(term)))
  const result = new Set<string>()
  if (!query.trim()) {
    result.add(value)
    result.add('')
  }
  const exact = matches.find(name => name.toLowerCase() === term || aliases.get(name)?.toLowerCase() === term)
  if (exact) result.add([...names, exact].join(', '))
  for (const match of matches) result.add([...names, match].join(', '))
  if (last && !matches.length) result.add([...names, last].join(', '))
  return [...result]
}

export function FontPicker({ label, value, placeholder, mono, change }: Props) {
  const [open, setOpen] = useState(false)
  const [fonts, setFonts] = useState<string[]>()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const installed = useMemo(() => new Set(fonts?.map(name => name.toLowerCase())), [fonts])
  const custom = (name: string) => !!name && !installed.has(name.toLowerCase()) &&
    fontNames(name).some(f => !installed.has(f.toLowerCase()))
  const missing = (name?: string) => name && installed.size > 0 && custom(name)
  const entries = open ? options(fonts ?? [], value, query) : []
  const current = Math.max(0, Math.min(index, entries.length - 1))

  useLayoutEffect(() => {
    if (!open) return
    const menu = panel.current!
    const layout = place(menu, anchor.current!, { below: true, minimum: 170, limit: 320 })
    menu.querySelector('input')!.focus({ preventScroll: true })
    return layout.dispose
  }, [open])
  useLayoutEffect(() => {
    panel.current?.querySelector('[data-active=true]')?.scrollIntoView({ block: 'nearest' })
  }, [current, query, open])

  function choose(name?: string) {
    if (name !== undefined && value !== name) change(name)
    setOpen(false)
    anchor.current?.focus({ preventScroll: true })
  }

  return <>
    <button className="font-picker" ref={anchor} aria-label={label} aria-haspopup="listbox"
      title={missing(value) ? value + ' · 未找到的字体将按顺序回退' : value || placeholder} aria-expanded={open} onMouseDown={e => { if (open) e.preventDefault() }}
      onClick={() => {
        if (open) return choose()
        setQuery('')
        setIndex(0)
        setOpen(true)
        void localFonts().then(names => setFonts(mono
          ? names.sort((a, b) => Number(fixed.test(b)) - Number(fixed.test(a))) : names), () => setFonts([]))
      }}>
      <span><bdi>{aliases.get(value) || value || placeholder}</bdi></span>
      {missing(value) && <small>自定义</small>}<ChevronDown size={13} />
    </button>
    {open && <div className="font-menu" popover="manual" ref={panel} onMouseDown={e => {
      if (!(e.target instanceof HTMLInputElement)) e.preventDefault()
    }}>
      <label><Search size={14} />
        <input role="combobox" aria-label={'查找' + label} aria-expanded aria-autocomplete="list"
          aria-controls={id} aria-activedescendant={entries.length ? id + '-' + current : undefined}
          placeholder="搜索本机字体，或用逗号组合字体" autoComplete="off" spellCheck={false} maxLength={320}
          value={query} onChange={e => { setIndex(0); setQuery(e.target.value) }}
          onBlur={() => setOpen(false)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Escape') choose()
            else if (e.key === 'Enter') choose(entries[current])
            else if (entries.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              setIndex((current + (e.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length)
            } else return
            e.preventDefault()
            e.stopPropagation()
          }} />
      </label>
      <div id={id} role="listbox" aria-label={label}>
        {entries.map((name, i) => <div key={name} role="option" id={id + '-' + i} aria-selected={name === value}
          data-active={current === i} onClick={() => choose(name)} title={name || placeholder}>
          {name === value && <Check size={14} />}
          <span><bdi>{aliases.get(name) || name || placeholder}</bdi></span>
          {custom(name) ? <span>自定义名称</span> :
            <span aria-hidden style={{ fontFamily: family(name, mono ? 'var(--system-mono)' : 'var(--system-ui)') }}>汉字 Aa 01</span>}
        </div>)}
      </div>
      {missing(entries[current]) && <small>本机未找到该字体，会按顺序使用后备字体。</small>}
      {!fonts?.length && <small>{fonts ? '可直接输入字体名，按 Enter 使用。' : '正在读取本机字体…'}</small>}
    </div>}
  </>
}
