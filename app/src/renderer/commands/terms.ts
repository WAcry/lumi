// Find what the index found (see internal/ledger/words.go). Keep UTF-16
// offsets into the original string for both snippets and DOM Ranges.
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const word = new RegExp(cjk.source + '|(?:(?!' + cjk.source + ')[\\p{L}\\p{N}\\p{Co}\\p{M}])+', 'gu')
const hump = /(?<=\P{Lu})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u
const fold = (s: string) => cjk.test(s) ? s : s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')

// A CJK character, a word, or one word inside an identifier.
interface Piece {
  start: number
  raw: string
  text: string
  rest: string // from here to the end of the identifier
  tail: string // the same, as written
  last: boolean
}

function pieces(text: string) {
  const all: Piece[] = []
  for (const { 0: whole, index } of text.matchAll(word)) {
    const parts = whole.length > 64 ? [whole] : whole.split(hump)
    let start = index
    for (const [i, raw] of parts.entries()) {
      const tail = text.slice(start, index + whole.length)
      all.push({ start, raw, text: fold(raw), rest: fold(tail), tail, last: i === parts.length - 1 })
      start += raw.length
    }
  }
  return all
}

interface Term { words: string[], open: boolean, near: number }

function parse(typed: string[]) {
  const terms: Term[] = []
  for (const text of typed) {
    const words = (text.match(word) ?? []).map(fold).filter(Boolean)
    const wide = cjk.test(text)
    if (!wide && /^\p{L}$/u.test(words.at(-1) ?? '') && (words.length === 1 || words.at(-2)!.length > 1)) words.pop()
    if (words.length) terms.push({ words, open: words.at(-1)!.length > 1, near: wide ? words.length * 2 : 0 })
  }
  for (const t of terms) {
    const n = t.words.length
    if (new Set(t.words).size < n || n < 2 || n === 2 && terms.length === 1) t.near = 0
  }
  return terms
}

export function searchable(query: string) {
  return parse(query.split(/\s+/)).length > 0
}

// The characters of a piece that an unfinished word covers, in the source.
function covered(raw: string, folded: string, length: number) {
  if (folded.length === length) return raw.length
  if (folded.length === raw.length) return length
  let end = 0
  for (const ch of raw) {
    if (length <= 0 && !/\p{M}/u.test(ch)) break
    length -= fold(ch).length
    end += ch.length
  }
  return end
}

interface Span { start: number, end: number }

function exact(all: Piece[], i: number, { words, open }: Term): Span | undefined {
  const { start } = all[i]
  for (const [n, w] of words.entries()) {
    const p = all[i]
    if (!p) return
    if (n === words.length - 1 && open) {
      return p.rest.startsWith(w) ? { start, end: p.start + covered(p.tail, p.rest, w.length) } : undefined
    }
    if (p.rest === w) while (!all[i].last) i++
    else if (p.text !== w) return
    const end = all[i].start + all[i].raw.length
    if (n === words.length - 1) return { start, end }
    i++
  }
}

// A remembered CJK phrase, where its characters stand closest together.
function near(all: Piece[], { words, near }: Term): Span[] {
  const seen = words.map(() => -1)
  let best = near + 2, found: number[] = []
  for (const [i, p] of all.entries()) {
    const n = words.indexOf(p.rest)
    if (n < 0) continue
    seen[n] = i
    const from = Math.min(...seen)
    if (from >= 0 && i - from < best) {
      best = i - from
      found = seen.slice()
    }
  }
  return found.map(i => ({ start: all[i].start, end: all[i].start + all[i].raw.length }))
}

export function matches(text: string, typed: string[]) {
  const all = pieces(text)
  const spans: Span[] = []
  for (const term of parse(typed)) {
    const hits = all.flatMap((_, i) => exact(all, i, term) ?? [])
    for (const span of hits.length || !term.near ? hits : near(all, term)) spans.push(span)
  }
  const merged: Span[] = []
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end)
    else merged.push(span)
  }
  return merged
}
