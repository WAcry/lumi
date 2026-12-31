import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronRight, Copy, WrapText } from 'lucide-react'
import { useBlockState } from './blockState'
import { Reading } from '../density'

export function CopyButton({ text, label }: { text: string, label: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1400)
    return () => clearTimeout(timer)
  }, [copied])
  const title = copied ? '已复制' : label
  return <button className="copy-content" aria-label={title} title={title} onClick={async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: '无法写入剪贴板' }))
    }
  }}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>
}

// A local override lasts for this block. A change to the reading
// preference takes effect for every open block, including overrides.
export function useBlockWrap() {
  const { typography: { wrap } } = useContext(Reading)
  const [active, change] = useBlockState('wrap', wrap)
  return {
    active,
    button: <button className="wrap-block" aria-pressed={active} aria-label="自动换行"
      title={active ? '关闭自动换行' : '自动换行'} onClick={() => change(!active)}>
      <WrapText size={15} />
    </button>,
  }
}

// Only very tall prompts get a preview. Follow actual wrapping, font scale
// and the available reading area as panes or the composer change size.
export function UserMessage({ children, reveal }: { children: ReactNode, reveal?: string[] }) {
  const content = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<number>()
  const [open, setOpen] = useBlockState('full', false)
  useLayoutEffect(() => {
    const body = content.current!
    const viewport = body.closest<HTMLElement>('.transcript')!
    function measure() {
      const height = viewport.clientHeight
      const line = parseFloat(getComputedStyle(body).lineHeight)
      const size = body.getBoundingClientRect().height
      const tall = Math.round(size / line) > 32 && size > 1.5 * height
      setPreview(tall ? Math.round(Math.max(16 * line, Math.min(24 * line, height * .75))) : undefined)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    observer.observe(viewport)
    measure()
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => { if (reveal) setOpen(true) }, [reveal])
  const folded = preview !== undefined && !open
  return <div className="user-message">
    <div className="fold-body" data-folded={folded} style={folded ? { maxHeight: preview } : undefined}
      onFocusCapture={() => { if (folded) setOpen(true) }}>
      <div ref={content}>{children}</div>
    </div>
    {preview !== undefined && <button className="expand-text" aria-expanded={open} onClick={() => {
      if (open) content.current?.scrollIntoView({ block: 'start', inline: 'nearest' })
      setOpen(!open)
    }}><ChevronRight size={13} />{open ? '收起全文' : '展开全文'}</button>}
  </div>
}
