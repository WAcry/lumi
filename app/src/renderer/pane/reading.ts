import type { Row } from '../threadStore'

// A jump near the bottom may be clamped: several different prompts can
// share the same scrollTop. Keep stepping from the selected bubble until
// the reader scrolls, then use the first visible record again.
export function promptStops(rows: Row[], cursor: number, selected?: string, clipped = false): { previous?: Row, next?: Row } {
  const index = selected ? rows.findIndex(row => row.kind === 'user' && row.id === selected) : -1
  const at = index < 0 ? cursor : index
  // If the first visible prompt starts above the viewport, let ↑ reveal its beginning.
  let before = index < 0 && clipped ? at : at - 1
  let after = at + 1
  while (before >= 0 && rows[before]?.kind !== 'user') before--
  while (after < rows.length && rows[after].kind !== 'user') after++
  return { previous: rows[before], next: rows[after] }
}

// scrollHeight and clientHeight round to CSS pixels independently. At
// fractional zoom the browser can report a gap of 1 even at its true limit,
// or 0 a physical pixel above it. Compare the timeline and viewport on the
// same device grid that Chromium uses to clamp scrollTop.
export function atEnd(view: HTMLElement) {
  const gap = view.scrollHeight - view.clientHeight - view.scrollTop
  const ratio = window.devicePixelRatio
  if (ratio === 1 || gap > 2) return gap < 1
  const content = view.firstElementChild!
  // DOMRect comes from a float. Restore that precision after scaling so
  // a half pixel (e.g. 483.5 at 175% × 150%) still rounds up.
  const pixels = (el: Element) => Math.round(Math.fround(el.getBoundingClientRect().height * ratio))
  return Math.round(view.scrollTop * ratio) >= pixels(content) - pixels(view)
}

// On a long answer the same pixel offset may be a dozen paragraphs away
// after rewrapping. Keep a character in the first visible line as well as
// the virtual list's record anchor. This only exists while reading that row.
interface Line {
  row: Element
  text: Text
  index: number
  inset: number
  width: number
  offset: number
}

function lineTop(text: Text, index: number) {
  const range = document.createRange()
  range.setStart(text, index)
  range.setEnd(text, index + 1)
  return range.getClientRects()[0]?.top
}

export class ReadingMark {
  private line?: Line

  clear() { this.line = undefined }

  track(view: HTMLElement, row: Element | undefined, offset: number) {
    if (!row || offset < 24 || row.clientHeight < view.clientHeight / 2) return this.clear()
    const saved = this.line
    if (saved?.row === row) {
      // Ignore the scroll caused by our own correction. Recapturing the
      // first character of a newly wrapped line would creep backwards.
      if (row.clientWidth !== saved.width || Math.abs(offset - saved.offset) < 1.5) return
    } else this.clear()

    const top = view.getBoundingClientRect().top
    const x = row.getBoundingClientRect().left + 12
    const caret = view.ownerDocument.caretPositionFromPoint(x, top + 10)
    const text = caret?.offsetNode as Text | undefined
    // An open dialog may obscure the transcript. Retain the previous
    // bookmark so a second change in the dialog still uses the same line.
    if (!caret || text?.nodeType !== Node.TEXT_NODE || !text.length || !row.contains(text)) return
    // A scrollable command preview keeps its own position.
    const inner = text.parentElement?.closest('pre')
    if (inner && inner !== view && inner.scrollHeight > inner.clientHeight) return this.clear()
    const index = Math.min(caret.offset, text.length - 1)
    const y = lineTop(text, index)
    if (y === undefined || Math.abs(y - top) > 50) return
    this.line = { row, text, index, inset: y - top, width: row.clientWidth, offset }
  }

  offset = (row: Element) => {
    const line = this.line
    if (!line || row !== line.row || !row.contains(line.text) || line.index >= line.text.length) return
    const y = lineTop(line.text, line.index)
    if (y === undefined) return
    line.width = row.clientWidth
    line.offset = y - row.getBoundingClientRect().top - line.inset
    return line.offset
  }

  get rewrappedRow() {
    const line = this.line
    if (line?.row.isConnected && line.row.clientWidth !== line.width) return line.row
  }
}
