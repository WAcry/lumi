import { memo, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import MarkdownIt, { type Token } from 'markdown-it'
import { ChevronRight } from 'lucide-react'
import { CopyButton, useBlockWrap } from './Content'
import type { Bridge } from '../bridge'
import { Part, useBlockState } from './blockState'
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
  const wrap = useBlockWrap()
  const [html, setHtml] = useState<string>()
  useEffect(() => {
    if (writing || !lang || code.length > 64000) return
    let mounted = true
    import('./highlight').then(m => m.highlight(lang, code)).then(result => {
      if (mounted) setHtml(result)
    }).catch(() => {}) // Unknown grammars and unsupported regexes stay plain.
    return () => { mounted = false }
  }, [code, lang, writing])
  return <div className="code-block" data-wrap={wrap.active}>
    <div className="code-bar"><span>{lang}</span>
      {wrap.button}
      <CopyButton label="复制代码" text={code} />
    </div>
    {html && !writing
      ? <div dangerouslySetInnerHTML={{ __html: html }} />
      : <pre><code>{code}</code></pre>}
  </div>
}

const Block = memo(function Block({ index, tokens, writing }: { index: number, tokens: Token[], writing: boolean }) {
  const token = tokens[0]
  if (token.type === 'fence' || token.type === 'code_block') {
    const lang = token.info.trim().split(/\s+/)[0].toLowerCase()
    return <Part index={index}>{!writing && (lang === 'diff' || lang === 'patch')
      ? <Diff code={token.content} /> : <Code code={token.content} lang={lang} writing={writing} />}</Part>
  }
  return <div className="md-block" dangerouslySetInnerHTML={{ __html: md.renderer.render(tokens, md.options) }} />
})

const Markdown = memo(function Markdown({ text, writing, bridge }: {
  text: string, writing: boolean, bridge: Bridge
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
      <Block key={i} index={i} tokens={tokens} writing={writing && tokens === blocks.last} />)}
  </div>
})

interface Props { text: string, writing: boolean, bridge: Bridge, truncated?: boolean, hasFooter?: boolean }

export function Answer({ text, writing, bridge, truncated, hasFooter }: Props) {
  return <div className="assistant-record">
    <Markdown text={text} writing={writing} bridge={bridge} />
    {truncated && <small>内容过长，已截短</small>}
    {!hasFooter && !writing && !!text && <CopyButton text={text} label={truncated ? '复制回复预览' : '复制回复'} />}
  </div>
}

function firstLine(text: string) {
  const line = text.trimStart().slice(0, 240).split('\n', 1)[0].replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+)/, '')
  return md.parseInline(line, {})[0]?.children?.map(t => t.content).join('').trim() || '…'
}

export function Reasoning({ text, writing, bridge, truncated }: Props) {
  const [expanded, setExpanded] = useBlockState('thinking', undefined)
  if (!text.trim()) return null
  const open = expanded ?? writing
  const preview = open ? '' : firstLine(text)
  return <div className="reasoning" data-live={writing} data-open={open}>
    <button aria-expanded={open} aria-label={open ? '收起思考内容' : '展开思考内容，' + preview}
      onClick={() => setExpanded(!open)}>
      <ChevronRight size={13} />
      {!open && <span>{preview}</span>}
    </button>
    {open && <div className="reasoning-body" data-follow={writing && expanded === undefined}>
      <div><Markdown text={text} writing={writing} bridge={bridge} />
        {truncated && <small>内容过长，已截短</small>}
      </div>
    </div>}
  </div>
}
