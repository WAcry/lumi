import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { ReadingMark } from './reading'
import { useBlockState } from './blockState'
import { CopyButton, useBlockWrap } from './Content'

interface Line {
  text: string
  prefix?: string
  number?: number
}

// The gutter shows the original line for deletions and the current line
// otherwise. Hunk headers reset both counters, even inside a folded gap.
function patchLines(text: string): Line[] {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  let old = 0, next = 0, inHunk = false
  return lines.map(text => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    if (match) {
      inHunk = true
      old = Number(match[1])
      next = Number(match[2])
      return { text, prefix: '@' }
    }
    if (!inHunk) return { text }
    if (text.startsWith('-')) return { text, prefix: '-', number: old++ }
    if (text.startsWith('+')) return { text, prefix: '+', number: next++ }
    if (text.startsWith(' ')) {
      old++
      return { text, number: next++ }
    }
    return { text }
  })
}

const pageSize = 300

function Patch({ lines, page, folded }: { lines: Line[], page: number, folded?: 'head' | 'tail' }) {
  const first = folded === 'head' ? 0 : folded === 'tail' ? lines.length - 5 : page * pageSize
  return lines.slice(first, first + (folded === 'head' ? 7 : pageSize)).map(({ prefix, number, text }, i) =>
    <span key={first + i} className="patch-line" data-prefix={prefix} data-line={number}>{text || '\n'}</span>)
}

// Long outputs scroll independently of the transcript. Stick to the final
// line if the reader was there, otherwise follow the visible text on reflow.
function Preview({ children }: { children: ReactNode }) {
  const body = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const content = body.current!
    const view = content.parentElement!
    const mark = new ReadingMark()
    let fraction = 0
    function record() {
      const max = view.scrollHeight - view.clientHeight
      fraction = max <= 0 ? 0 : max - view.scrollTop < 1 ? 1 : view.scrollTop / max
      mark.track(view, content, view.scrollTop)
    }
    const observer = new ResizeObserver(() => {
      if (!fraction) return
      const offset = fraction === 1 ? undefined : mark.offset(content)
      if (offset === undefined) {
        view.scrollTop = fraction * (view.scrollHeight - view.clientHeight)
      } else {
        const current = view.getBoundingClientRect().top - content.getBoundingClientRect().top
        if (Math.abs(offset - current) >= .5) view.scrollTop += offset - current
      }
    })
    observer.observe(view)
    observer.observe(content)
    view.addEventListener('scroll', record)
    return () => {
      view.removeEventListener('scroll', record)
      observer.disconnect()
    }
  }, [])
  return <pre tabIndex={0}><span className="preview-body" ref={body}>{children}</span></pre>
}

// Keep both the beginning and end visible. For command logs the exception
// and the process exit message are often at opposite ends.
export function Output({ text, tail, omitted, diff, truncated }: {
  text: string, tail?: string, omitted?: number, diff?: boolean, truncated?: boolean
}) {
  const wrap = useBlockWrap()
  const [open, setOpen] = useBlockState('full', false)
  const [page, setPage] = useBlockState('page', 0)
  const gap = omitted ? '\n⋯ 已省略 ' + Math.ceil(omitted / 1024) + ' KiB ⋯\n' : ''
  const full = text + gap + (tail ?? '')
  const patch = useMemo(() => diff ? patchLines(full) : undefined, [diff, full])
  const log = useMemo(() => diff ? [] : full.replace(/\r?\n$/, '').split(/\r?\n/), [diff, full])
  const count = patch?.length ?? log.length
  const folded = !open && (count > 16 || !diff && full.length > 2200)
  const preview = !!omitted || truncated
  const chunked = open && diff && count > pageSize
  const piece = (part?: 'head' | 'tail') => {
    if (patch) return <Patch lines={patch} page={page} folded={part} />
    if (part === 'head') return count > 16 ? log.slice(0, 7).join('\n').slice(0, 1100) : full.slice(0, 1100)
    if (part === 'tail') return count > 16 ? log.slice(-5).join('\n').slice(-700) : full.slice(-700)
    return full
  }
  return <div className="tool-output" data-wrap={wrap.active}>
    <Preview key={page}>{folded ? <>
      {piece('head')}
      <button className="output-gap" onClick={() => setOpen(true)}>
        {count > 16 ? '展开更多 · ' + count + ' 行' : '展开完整预览'}{preview ? ' · 已截短' : ''}
      </button>
      {piece('tail')}
    </> : piece()}</Preview>
    {open && <div className="output-nav">
      {chunked && <>
        <button disabled={page === 0} onClick={() => setPage(page - 1)}>上一段</button>
        <span>{page * pageSize + 1}–{Math.min(count, (page + 1) * pageSize)} / {count}</span>
        <button disabled={(page + 1) * pageSize >= count} onClick={() => setPage(page + 1)}>下一段</button>
      </>}
      <button className="output-less" onClick={() => { setPage(0); setOpen(false) }}>收起</button>
    </div>}
    <div className="output-controls">
      {wrap.button}
      <CopyButton label={(diff ? '复制改动' : '复制输出') + (preview ? '预览' : '')} text={full} />
    </div>
  </div>
}
