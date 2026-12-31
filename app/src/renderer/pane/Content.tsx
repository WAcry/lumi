import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronRight, Copy } from 'lucide-react'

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

// Measure what actually wrapped. A table or list can be tall even when the
// same number of characters would make a short paragraph in a wider pane.
export function Fold({ children, preview, reveal, live, limit = 340 }: {
  children: ReactNode, preview?: ReactNode, reveal?: string[], live?: boolean, limit?: number
}) {
  const content = useRef<HTMLDivElement>(null)
  const [tall, setTall] = useState(false)
  const lazy = preview !== undefined
  const long = lazy || tall
  // Keep the reader's place when the last streaming delta becomes a saved
  // answer. A later visit starts folded, like any other historical reply.
  const [open, setOpen] = useState(!!reveal || !!live)
  useLayoutEffect(() => {
    if (live || lazy) return
    const element = content.current!
    const observer = new ResizeObserver(([entry]) => setTall(entry.contentRect.height > limit + 64))
    observer.observe(element)
    return () => observer.disconnect()
  }, [limit, live, lazy])
  useLayoutEffect(() => { if (reveal) setOpen(true) }, [reveal])
  return <div className="fold">
    <div className="fold-body" data-folded={long && !open} style={long && !open ? { maxHeight: limit } : undefined}
      onFocusCapture={() => { if (long) setOpen(true) }}>
      <div ref={content}>{lazy && !open ? preview : children}</div>
    </div>
    {long && <button className="expand-text" aria-expanded={open} onClick={() => {
      if (open) content.current?.scrollIntoView({ block: 'start', inline: 'nearest' })
      setOpen(!open)
    }}><ChevronRight size={13} />{open ? '收起全文' : '展开全文'}</button>}
  </div>
}

export function longText(text: string) {
  return text.length > 480 || text.split('\n', 14).length >= 14
}
