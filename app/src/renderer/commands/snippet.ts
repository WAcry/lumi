// The search window can start in a label or end in a URL. Strip the
// destination even when the opening bracket or closing parenthesis is gone.
const link = /(?:!?\[([^\[\]]*))?\]\((?:[^()]|\([^)]*\)?)*\)?/g
const rule = /^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/
const inline = /`+([^`]+)`+|`+|\*\*|__|~~|\|/g

export function plainSnippet(source: string) {
  const lines = []
  let fence = ''
  for (let line of source.split(/\r\n?|\n/)) {
    line = line.trim()
    if (fence) {
      if (line.startsWith(fence)) fence = ''
      else lines.push(line)
      continue
    }
    line = line.replace(/^(?:>\s+)+/, '')
    if (rule.test(line)) continue
    line = line.replace(/^(?:[-*+]|\d+\.)\s+/, '').replace(/^#{1,6}(?:\s+|$)/, '')
    fence = line.match(/^(`{3,}|~{3,})/)?.[0] ?? ''
    if (fence) continue
    line = line.replace(link, '$1')
    if (line.includes('|') && line.split('|').every(cell => /^\s*(:?-+:?)?\s*$/.test(cell))) continue
    // Keep operators inside code, including table pipes and exponentiation.
    lines.push(line.replace(inline, (token, code) => code ?? (token === '|' ? ' ' : '')))
  }
  return lines.join(' ').replace(/\s+/g, ' ').trim()
}
