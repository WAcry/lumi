import { matches } from '../commands/terms'

export function highlightMessage(row: HTMLElement, terms: string[]) {
  const tint = row.animate([
    { backgroundColor: 'color-mix(in srgb, var(--amber) 25%, transparent)' },
    { backgroundColor: 'transparent' },
  ], 2000)
  const highlight = new Highlight()
  function paint() {
    // Markdown emphasis and syntax colors can split a term across nodes.
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    const nodes: { node: Node, start: number }[] = []
    let text = ''
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push({ node, start: text.length })
      text += node.textContent
    }
    highlight.clear()
    let i = 0
    for (const { start, end } of matches(text, terms)) {
      while (nodes[i + 1]?.start <= start) i++
      const range = new Range()
      range.setStart(nodes[i].node, start - nodes[i].start)
      while (nodes[i + 1]?.start < end) i++
      range.setEnd(nodes[i].node, end - nodes[i].start)
      highlight.add(range)
    }
  }
  paint()
  CSS.highlights.set('lumi-search', highlight)
  // Shiki can replace the plain code after the row has been positioned.
  const observer = new MutationObserver(paint)
  observer.observe(row, { childList: true, subtree: true, characterData: true })
  const timer = setTimeout(clear, 6000)
  function clear() {
    observer.disconnect()
    clearTimeout(timer)
    tint.cancel()
    if (CSS.highlights.get('lumi-search') === highlight) CSS.highlights.delete('lumi-search')
  }
  return clear
}
