// Exact, prefix and contiguous matches beat scattered characters. Zero
// means no match. The command bar pre-folds its index for repeated lookups.
export function score(text: string, query: string) {
  if (!query) return 1
  const start = text.indexOf(query)
  if (start >= 0) return text === query ? 150 : start === 0 ? 120 : 100 - Math.min(20, start)
  let pos = -1, first = -1
  for (let i = 0; i < query.length; i++) {
    pos = text.indexOf(query[i], pos + 1)
    if (pos < 0) return 0
    if (!i) first = pos
  }
  return Math.max(1, 70 - first - (pos - first + 1 - query.length) * 2)
}

export function fuzzy(value: string, query: string) {
  return score(value.toLowerCase(), query.toLowerCase()) > 0
}
