import { matches } from '../commands/terms'
import { viewOf } from '../windows'

export function highlightMessage(row: HTMLElement, terms: string[]) {
  const tint = row.animate([
    { backgroundColor: 'color-mix(in srgb, var(--amber) 25%, transparent)' },
    { backgroundColor: 'transparent' },
  ], 2000)
  const highlight = new Highlight()
  function paint() {
    // Markdown emphasis and syntax colors can split a term across nodes.
    // Limit a tool hit to the selected path or invocation. Nearby output
    // and the other calls in this group weren't part of this search hit.
    const root = row.querySelector('[data-search-text], .user-message .fold-body, .assistant-record .markdown')
    if (!root && row.dataset.record === 'tools') return highlight.clear()
    const walker = document.createTreeWalker(root ?? row, NodeFilter.SHOW_TEXT)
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
  const { highlights } = viewOf(row).CSS
  highlights.set('lumi-search', highlight)
  // Shiki can replace the plain code after the row has been positioned.
  const observer = new MutationObserver(paint)
  observer.observe(row, { childList: true, subtree: true, characterData: true })
  const timer = setTimeout(clear, 6000)
  function clear() {
    observer.disconnect()
    clearTimeout(timer)
    tint.cancel()
    if (highlights.get('lumi-search') === highlight) highlights.delete('lumi-search')
  }
  return clear
}

// The virtualizer centers the message, which can be many screens tall.
// Only correct the search once it settles so a user scroll can cancel it.
export function revealMatch(view: HTMLElement) {
  const highlight = viewOf(view).CSS.highlights.get('lumi-search')
  const first = highlight?.values().next().value
  if (!(first instanceof Range) || !view.contains(first.startContainer)) return
  const command = first.startContainer.parentElement?.closest<HTMLElement>('.tool-command code')
  if (command) {
    const mark = first.getBoundingClientRect()
    const bounds = command.getBoundingClientRect()
    if (mark.top < bounds.top || mark.bottom > bounds.bottom) {
      command.scrollTop += mark.top - bounds.top - (bounds.height - mark.height) / 2
    }
  }
  const hit = first.getBoundingClientRect()
  const bounds = view.getBoundingClientRect()
  if (hit.height && (hit.top < bounds.top || hit.bottom > bounds.bottom)) {
    view.scrollTop += hit.top - bounds.top - (bounds.height - hit.height) / 2
  }
  const block = first.startContainer.parentElement?.closest<HTMLElement>('.md-block, .code-block pre, .tool-command code')
  if (block && block.scrollWidth > block.clientWidth) {
    const box = block.getBoundingClientRect()
    if (hit.left < box.left || hit.right > box.right) {
      block.scrollLeft += hit.left - box.left - Math.max(0, (box.width - hit.width) / 2)
    }
  }
}
