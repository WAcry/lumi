interface Column { left: number, right: number }
export interface Viewport { width: number, columns: Column[], scroll: number }

export function readingPane({ columns, width, scroll }: Viewport, focused: number, minimum = 1) {
  const overlap = (column: Column) => Math.min(column.right, scroll + width) - Math.max(column.left, scroll)
  if (overlap(columns[focused]) > minimum) return focused

  // The reader scrolled away. Keep the end pinned, or the first whole
  // pane they could read. A narrow strip may show only two partial panes.
  if (scroll + width >= columns.at(-1)!.right - 1) return columns.length - 1
  let best = 0
  for (const [i, column] of columns.entries()) {
    const visible = overlap(column)
    if (visible >= column.right - column.left - 1) return i
    if (visible > overlap(columns[best])) best = i
  }
  return best
}

// Try each possible left edge of a run containing the reading pane.
// Prefer the most whole panes, then the closest relative screen position
// so maximizing the window doesn't change neighbours at the same count.
export function resizeScroll(before: Viewport, { columns, width }: Viewport, focused: number) {
  const anchor = readingPane(before, focused)
  const position = (before.columns[anchor].left - before.scroll) / before.width
  const target = columns[anchor].left - position * width
  let first = anchor, last = anchor
  // Flex layout rounds fractional widths independently at non-integer zoom.
  while (first > 0 && columns[last].right - columns[first - 1].left <= width + 1) first--
  let best = target, count = 0
  for (; first <= anchor; first++) {
    while (last + 1 < columns.length && columns[last + 1].right - columns[first].left <= width + 1) last++
    const scroll = Math.min(columns[first].left, Math.max(columns[last].right - width, target))
    const n = last - first + 1
    if (n > count || n === count && Math.abs(scroll - target) < Math.abs(best - target)) {
      best = scroll
      count = n
    }
  }
  return Math.max(0, Math.min(best, columns.at(-1)!.right - width))
}
