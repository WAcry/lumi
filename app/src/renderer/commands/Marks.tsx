import { memo } from 'react'
import { FileDiff, Terminal } from 'lucide-react'
import { plainSnippet } from './snippet'
import { matches } from './terms'
import type { Hit } from './useSearch'

export function Marked({ text, terms }: { text: string, terms: string[] }) {
  const parts = []
  let offset = 0
  for (const { start, end } of matches(text, terms)) {
    parts.push(text.slice(offset, start), <mark key={start}>{text.slice(start, end)}</mark>)
    offset = end
  }
  return <>{parts}{text.slice(offset)}</>
}

const width = (text: string) => Array.from(text).reduce((sum, ch) => sum + (ch > '\u2e7f' ? 2 : 1), 0)

// A single line has to reach the match before it ends. Start at a word.
function shorten(text: string, terms: string[]) {
  const [first] = matches(text, terms)
  if (!first || width(text.slice(0, first.end)) < 42) return text
  let from = first.start
  for (let room = 16; from > 0 && room > 0; from--) room -= width(text[from - 1])
  const cut = text.slice(from, first.start)
  return '…' + cut.replace(/^(?:[a-z0-9]+(?=[^a-z0-9]))?[\s。，、；：！？,;:!?)）]*/i, '') + text.slice(first.start)
}

// Commands and paths are literal. Everything else may be Markdown.
export const Snippet = memo(function Snippet({ hit, terms, line }: { hit: Hit, terms: string[], line?: boolean }) {
  const { role, snippet } = hit
  const text = role === 'command' || role === 'file' ? snippet : plainSnippet(snippet)
  return <>
    {role === 'command' ? <Terminal size={12} /> : role === 'file' ? <FileDiff size={12} /> : role === 'user' && '你：'}
    <Marked text={line ? shorten(text, terms) : text} terms={terms} />
  </>
})
