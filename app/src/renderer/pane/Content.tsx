import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronRight, Copy, WrapText } from 'lucide-react'
import { useBlockState } from './blockState'
import { Reading } from '../density'
import { inUse } from '../windows'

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
      await inUse().navigator.clipboard.writeText(text)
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

// A width change can push an earlier prompt past the folding threshold.
// Resolve that before the transcript uses the height to restore a bookmark.
export function measurePrompt(fold: Element, viewport: Element) {
  const body = fold.firstElementChild!
  const height = body.getBoundingClientRect().height
  const line = parseFloat(getComputedStyle(body).lineHeight)
  fold.toggleAttribute('data-tall', Math.round(height / line) > 32 && height > 1.5 * viewport.clientHeight)
}

// Only very tall prompts get a preview. Follow actual wrapping, font scale
// and the available reading area as panes or the composer change size.
export function UserMessage({ children, reveal }: { children: ReactNode, reveal?: string[] }) {
  const frame = useRef<HTMLDivElement>(null)
  const reading = useContext(Reading)
  const [open, setOpen] = useBlockState('full', false)
  useLayoutEffect(() => {
    const fold = frame.current!
    const viewport = fold.closest<HTMLElement>('.transcript')!
    const measure = () => measurePrompt(fold, viewport)
    const observer = new ResizeObserver(measure)
    observer.observe(fold.firstElementChild!)
    measure()
    return () => observer.disconnect()
  }, [reading])
  useLayoutEffect(() => { if (reveal) setOpen(true) }, [reveal])
  return <div className="user-message">
    <div ref={frame} className="fold-body" data-open={open || undefined}
      onFocusCapture={e => { if (!open && e.currentTarget.hasAttribute('data-tall')) setOpen(true) }}>
      <div>{children}</div>
    </div>
    <button className="expand-text" aria-expanded={open} onClick={() => {
      if (open) frame.current?.scrollIntoView({ block: 'start', inline: 'nearest' })
      setOpen(!open)
    }}><ChevronRight size={13} />{open ? '收起全文' : '展开全文'}</button>
  </div>
}
