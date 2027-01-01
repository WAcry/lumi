const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const word = /[\p{L}\p{N}]/u

// Each CJK character starts a word. So does a capital inside an identifier.
function starts(text: string, i: number) {
  const ch = text[i], prev = text[i - 1]
  if (!word.test(ch)) return false
  return !prev || !word.test(prev) || cjk.test(ch) || cjk.test(prev) ||
    ch !== ch.toLowerCase() && prev === prev.toLowerCase()
}

// An abbreviation continues a run, starts a later word, or skips a little
// within one: shpfx for shipping-fix, 搜不准 for 搜索结果不够准. Letters
// strewn over a title are not a match.
function abbreviates(text: string, lower: string, query: string) {
  for (let i = -1, j = 0; j < query.length; j++) {
    i = lower.indexOf(query[j], i + 1)
    if (i < 0) return false
  }
  const wide = cjk.test(query), short = query.length < 3
  const budget = short ? 1 : wide ? query.length * 2 : query.length
  // The cheapest way to have matched so far, by where it ended.
  let costs = new Map<number, number>([[-1, 0]])
  for (const ch of query) {
    const next = new Map<number, number>()
    for (const [end, cost] of costs) {
      for (let i = end + 1, inside = end >= 0; i < text.length; i++) {
        const start = starts(text, i), gap = i - end - 1
        if (start && gap) inside = false
        if (lower[i] === ch && (start || inside && !(short && gap))) {
          const total = cost + (end < 0 || !gap ? 0 : wide ? gap : inside ? gap : 1)
          if (total <= budget && total < (next.get(i) ?? Infinity)) next.set(i, total)
        }
      }
    }
    if (!next.size) return false
    costs = next
  }
  return true
}

// 5 is the whole text, 4 its beginning, 3 the start of a word, 2 the middle
// of one, 1 an abbreviation and 0 no match. The query is in lower case.
export function score(text: string, query: string) {
  if (!query) return 1
  const lower = text.toLowerCase()
  let at = lower.indexOf(query)
  if (at === 0) return lower.length === query.length ? 5 : 4
  const inside = at > 0 && query.length > 2
  for (; at > 0; at = lower.indexOf(query, at + 1)) if (starts(text, at)) return 3
  return inside ? 2 : abbreviates(text, lower, query) ? 1 : 0
}
