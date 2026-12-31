import { memo, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import MarkdownIt, { type Token } from 'markdown-it'
import { ChevronRight } from 'lucide-react'
import { CopyButton, Fold, longText } from './Content'
import type { Bridge } from '../bridge'
import { Diff } from './Tools'

const md = new MarkdownIt({ html: false, linkify: true }).disable('image')

interface Blocks {
  source: string
  offset: number
  done: Token[][]
  last?: Token[]
}

// A transcript row can contain thousands of paragraphs. Render adjacent
// completed paragraphs together, keeping tables, code, etc. independent.
function paragraphs(groups: Token[][]) {
  const batch = 32
  if (groups.length < batch) return groups
  const blocks: Token[][] = []
  for (let i = 0; i < groups.length;) {
    const start = i++
    if (groups[start][0].type === 'paragraph_open') {
      while (i < groups.length && i - start < batch && groups[i][0].type === 'paragraph_open') i++
    }
    blocks.push(i === start + 1 ? groups[start] : groups.slice(start, i).flat())
  }
  return blocks
}

// Token maps give top-level boundaries without guessing whether a blank
// line belongs to a list, a table, or a fenced code block.
function parse(source: string, previous?: Blocks): Blocks {
  const reuse = previous && source.startsWith(previous.source) ? previous : undefined
  const start = reuse?.offset ?? 0
  const tail = source.slice(start)
  const groups: Token[][] = []
  for (const token of md.parse(tail, {})) {
    if (token.level === 0 && token.nesting !== -1) groups.push([])
    groups.at(-1)!.push(token)
  }
  const last = groups.pop()
  let offset = start
  const lines = last?.[0].map?.[0] ?? 0
  for (let i = 0; i < lines; i++) offset = source.indexOf('\n', offset) + 1
  return { source, offset, done: [...(reuse?.done ?? []), ...paragraphs(groups)], last }
}

function Code({ code, lang, writing }: { code: string, lang: string, writing: boolean }) {
  const [html, setHtml] = useState<string>()
  useEffect(() => {
    if (writing || !lang || code.length > 64000) return
    let mounted = true
    import('./highlight').then(m => m.highlight(lang, code)).then(result => {
      if (mounted) setHtml(result)
    }).catch(() => {}) // Unknown grammars and unsupported regexes stay plain.
    return () => { mounted = false }
  }, [code, lang, writing])
  return <div className="code-block">
    <div className="code-bar">{lang}
      <CopyButton label="复制代码" text={code} />
    </div>
    {html && !writing
      ? <div dangerouslySetInnerHTML={{ __html: html }} />
      : <pre><code>{code}</code></pre>}
  </div>
}

const Block = memo(function Block({ tokens, writing, partial }: { tokens: Token[], writing: boolean, partial: boolean }) {
  const token = tokens[0]
  if (token.type === 'fence' || token.type === 'code_block') {
    if (partial) return <pre className="code-block"><code>{token.content}</code></pre>
    const lang = token.info.trim().split(/\s+/)[0].toLowerCase()
    if (!writing && (lang === 'diff' || lang === 'patch')) return <Diff code={token.content} />
    return <Code code={token.content} lang={lang} writing={writing} />
  }
  return <div className="md-block" dangerouslySetInnerHTML={{ __html: md.renderer.render(tokens, md.options) }} />
})

const Markdown = memo(function Markdown({ text, writing, bridge, preview }: {
  text: string, writing: boolean, bridge: Bridge, preview?: boolean
}) {
  const previous = useRef<Blocks>(undefined)
  const blocks = useMemo(() => parse(text, previous.current), [text])
  useEffect(() => { previous.current = blocks }, [blocks])
  function follow(event: MouseEvent) {
    const link = (event.target as Element).closest('a')
    if (!link) return
    event.preventDefault()
    const href = link.getAttribute('href') ?? ''
    if (event.button <= 1 && /^https?:\/\//i.test(href)) bridge.open(href)
  }
  return <div className="markdown" data-writing={writing} onClick={follow} onAuxClick={follow}>
    {[...blocks.done, ...(blocks.last ? [blocks.last] : [])].map((tokens, i) =>
      <Block key={i} tokens={tokens} writing={writing && tokens === blocks.last} partial={!!preview && tokens === blocks.last} />)}
  </div>
})

interface Props { text: string, writing: boolean, bridge: Bridge, reveal?: string[], truncated?: boolean }

// Keep the common case height-based. A very large reply shouldn't need a
// full Markdown parse, code highlighting and DOM layout just to fold it.
function excerpt(text: string) {
  let end = Math.min(text.length, 8192)
  for (let i = 0, lines = 0; i < end; i++) {
    if (text[i] === '\n' && ++lines === 96) {
      end = i
      break
    }
  }
  if (end === text.length) return
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--
  return text.slice(0, end)
}

export function Answer({ text, writing, bridge, reveal, truncated }: Props) {
  const brief = writing ? undefined : excerpt(text)
  const content = <Markdown text={text} writing={writing} bridge={bridge} />
  const preview = brief !== undefined ? <Markdown text={brief} writing={false} bridge={bridge} preview /> : undefined
  return <div className="assistant-record">
    {writing || longText(text) ? <Fold live={writing} reveal={reveal} preview={preview}>{content}</Fold> : content}
    {truncated && <small>内容过长，已截短</small>}
    {!writing && !!text && <CopyButton text={text} label={truncated ? '复制回复预览' : '复制回复'} />}
  </div>
}

export function Reasoning({ text, writing, bridge, truncated }: Props) {
  const [expanded, setExpanded] = useState<boolean>()
  if (!text.trim()) return null
  const open = expanded ?? writing
  const preview = text.slice(0, 180).replace(/^[\s#*>-]+/, '').replace(/[*_`]+/g, '').split('\n')[0]
  return <div className="reasoning" data-live={writing}>
    <button aria-expanded={open} onClick={() => setExpanded(!open)}>
      <ChevronRight size={13} />{writing ? '正在思考' : '思考摘要'}
      {!open && <span>{preview}</span>}
    </button>
    {open && <div className="reasoning-body" data-follow={writing && expanded === undefined}>
      <div><Markdown text={text} writing={writing} bridge={bridge} />
        {truncated && <small>摘要过长，已截短</small>}
      </div>
    </div>}
  </div>
}
