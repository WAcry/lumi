import { viewOf } from './windows'

type Bounds = { left: number, top: number, right: number, bottom: number }

// Put the panel in the top layer. An editor can be in a narrow column, in
// the middle of an empty pane, or just above the bottom edge of the window.
export function place(panel: HTMLElement, trigger: HTMLElement, options: {
  rect?: () => Bounds | null
  align?: 'left' | 'right'
  below?: boolean
  minimum?: number
  limit?: number
} = {}) {
  const { rect = () => trigger.getBoundingClientRect(), align = 'left', below = false, minimum = 72, limit = 360 } = options
  const view = viewOf(trigger)
  panel.showPopover()
  function layout() {
    const box = rect()
    if (!box) return
    const top = (view.document.querySelector('.drag-region')?.clientHeight ?? 0) + 6
    const aboveRoom = box.top - top - 6
    const belowRoom = view.innerHeight - box.bottom - 16
    const down = below ? belowRoom >= Math.min(240, limit) || belowRoom > aboveRoom
      : aboveRoom < Math.min(180, limit) && belowRoom > aboveRoom
    // A picker with its own input needs space for the list and actions.
    // On a short screen let it cover the trigger rather than clip controls.
    const room = down ? belowRoom : aboveRoom
    const available = view.innerHeight - top - 8
    const height = Math.min(limit, available, room < minimum ? Math.max(minimum, available / 2) : room)
    panel.style.setProperty('--room', height + 'px')
    const x = align === 'left' ? box.left : box.right - panel.offsetWidth
    panel.style.left = Math.max(8, Math.min(x, view.innerWidth - panel.offsetWidth - 8)) + 'px'
    const y = down ? box.bottom + 6 : box.top - panel.offsetHeight - 6
    panel.style.top = Math.max(top, Math.min(y, view.innerHeight - panel.offsetHeight - 8)) + 'px'
  }
  layout()
  const observer = new ResizeObserver(layout)
  observer.observe(panel)
  observer.observe(trigger)
  const container = trigger.closest('.strip, .settings-content')
  const editor = trigger.closest('.cm-scroller')
  container?.addEventListener('scroll', layout)
  editor?.addEventListener('scroll', layout)
  view.addEventListener('resize', layout)
  function dispose() {
    container?.removeEventListener('scroll', layout)
    editor?.removeEventListener('scroll', layout)
    view.removeEventListener('resize', layout)
    observer.disconnect()
    if (panel.matches(':popover-open')) panel.hidePopover()
  }
  return { reposition: layout, dispose }
}
