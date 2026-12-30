// Mirror the index's CJK tokens and Latin folding. Keep UTF-16 offsets
// into the original string for both snippets and DOM Ranges.
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const word = new RegExp(cjk.source + '|(?:(?!' + cjk.source + ')[\\p{L}\\p{N}\\p{Co}\\p{M}])+', 'gu')
const fold = (s: string) => cjk.test(s) ? s : s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')

export function searchable(query: string) {
  return cjk.test(query) || /^../u.test(query)
}

export function matches(text: string, terms: string[]) {
  const tokens = Array.from(text.matchAll(word), m => ({ start: m.index, raw: m[0], value: fold(m[0]) }))
  const phrases = terms.map(term => (term.match(word) ?? []).map(fold).filter(Boolean)).filter(p => p.length)
  const spans: { start: number, end: number }[] = []
  for (const [i, token] of tokens.entries()) {
    for (const phrase of phrases) {
      const last = phrase.length - 1
      if (!phrase.every((part, j) => j === last
        ? tokens[i + j]?.value.startsWith(part) : tokens[i + j]?.value === part)) continue
      const tail = tokens[i + last]
      let length = tail.raw.length
      if (tail.value !== phrase[last]) {
        length = 0
        let remaining = phrase[last].length
        for (const ch of tail.raw) {
          if (!remaining && !/\p{M}/u.test(ch)) break
          remaining -= fold(ch).length
          length += ch.length
        }
      }
      const end = tail.start + length
      const prev = spans.at(-1)
      if (prev && token.start < prev.end) prev.end = Math.max(prev.end, end)
      else spans.push({ start: token.start, end })
    }
  }
  return spans
}
