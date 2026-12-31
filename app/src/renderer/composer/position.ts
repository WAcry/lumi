type Bounds = { left: number, top: number, right: number, bottom: number }

// Put the panel in the top layer. An editor can be in a narrow column, in
// the middle of an empty pane, or just above the bottom edge of the window.
export function place(panel: HTMLElement, trigger: HTMLElement, options: {
  rect?: () => Bounds | null
  align?: 'left' | 'right'
  below?: boolean
  limit?: number
} = {}) {
  const { rect = () => trigger.getBoundingClientRect(), align = 'left', below = false, limit = 360 } = options
  panel.showPopover()
  function layout() {
    const box = rect()
    if (!box) return
    const aboveRoom = box.top - 16
    const belowRoom = window.innerHeight - box.bottom - 16
    const down = below ? belowRoom >= Math.min(240, limit) || belowRoom > aboveRoom
      : aboveRoom < Math.min(180, limit) && belowRoom > aboveRoom
    const height = Math.max(72, Math.min(limit, down ? belowRoom : aboveRoom))
    panel.style.setProperty('--room', height + 'px')
    const x = align === 'left' ? box.left : box.right - panel.offsetWidth
    panel.style.left = Math.max(8, Math.min(x, window.innerWidth - panel.offsetWidth - 8)) + 'px'
    panel.style.top = Math.max(8, down ? box.bottom + 6 : box.top - panel.offsetHeight - 6) + 'px'
  }
  layout()
  const observer = new ResizeObserver(layout)
  observer.observe(panel)
  observer.observe(trigger)
  const strip = trigger.closest('.strip')
  const editor = trigger.closest('.cm-scroller')
  strip?.addEventListener('scroll', layout)
  editor?.addEventListener('scroll', layout)
  window.addEventListener('resize', layout)
  function dispose() {
    strip?.removeEventListener('scroll', layout)
    editor?.removeEventListener('scroll', layout)
    window.removeEventListener('resize', layout)
    observer.disconnect()
    if (panel.matches(':popover-open')) panel.hidePopover()
  }
  return { reposition: layout, dispose }
}
