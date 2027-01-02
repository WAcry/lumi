import { nativeTheme, screen, type BrowserWindow, type WindowOpenHandlerResponse } from 'electron'
import type { Bounds, DeskChange, MainMessage } from '../shared/messages'

const paper = () => nativeTheme.shouldUseDarkColors ? '#1f1d21' : '#ffffff'
const sides = ['x', 'y', 'width', 'height'] as const
const pixels = (n: unknown) => Number.isInteger(n) && Math.abs(n as number) < 100_000

// Small windows on the desktop, over those of other apps. Lumi's page opens
// them and draws in them. They only live as long as that page does.
export function desks(win: BrowserWindow, quitting: () => boolean) {
  const open = new Map<string, { child: BrowserWindow, fixed: boolean, asked?: Bounds }>()
  let send: ((message: MainMessage) => void) | undefined
  let zoom = 1
  // They stop when the page does, so it goes on while its window is hidden.
  const awake = () => { if (!win.isDestroyed()) win.webContents.setBackgroundThrottling(!open.size) }
  function clear() {
    for (const { child } of open.values()) child.destroy()
    open.clear()
  }

  win.webContents.setWindowOpenHandler(({ url, frameName }): WindowOpenHandlerResponse => url !== 'about:blank' || !/^desk-\d+$/.test(frameName) ? { action: 'deny' } : {
    action: 'allow',
    overrideBrowserWindowOptions: {
      show: false, frame: false, alwaysOnTop: true, skipTaskbar: true, backgroundColor: paper(), title: 'Lumi',
      minimizable: false, maximizable: false, fullscreenable: false, minWidth: 0, minHeight: 0,
    },
  })
  win.webContents.on('did-create-window', (child, { frameName: name }) => {
    const desk: { child: BrowserWindow, fixed: boolean, asked?: Bounds } = { child, fixed: true }
    open.set(name, desk)
    awake()
    child.webContents.setZoomFactor(zoom)
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    child.webContents.on('will-navigate', event => event.preventDefault())
    child.on('will-resize', event => { if (desk.fixed) event.preventDefault() })
    // The page closes the conversation. All of them stay when Lumi quits.
    child.on('close', event => {
      event.preventDefault()
      if (!quitting()) send?.({ t: 'desk', name })
    })
    child.on('closed', () => {
      open.delete(name)
      awake()
    })
    let timer: NodeJS.Timeout | undefined
    function moved() {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (child.isDestroyed()) return
        const bounds = child.getBounds(), { asked } = desk
        // Fractional scales round the size that was asked for.
        if (asked && sides.every(side => Math.abs(asked[side] - bounds[side]) <= 3)) return
        desk.asked = bounds
        send?.({ t: 'desk', name, bounds, area: screen.getDisplayMatching(bounds).workArea })
      }, 200)
    }
    child.on('move', moved)
    child.on('resize', moved)
  })
  win.webContents.on('render-process-gone', clear)
  win.webContents.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) clear() })

  return {
    connect(to: typeof send) { send = to },
    zoom(value: number) {
      zoom = value
      for (const { child } of open.values()) child.webContents.setZoomFactor(value)
    },
    enable(on: boolean) { for (const { child } of open.values()) child.setEnabled(on) },
    theme() { for (const { child } of open.values()) child.setBackgroundColor(paper()) },
    clear,
    change({ name, bounds, least, opacity, show, focus, close }: DeskChange) {
      const desk = open.get(name)
      if (!desk) return
      const { child } = desk
      if (close) return child.destroy()
      if (bounds && sides.every(side => pixels(bounds[side])) && bounds.width > 0 && bounds.height > 0) {
        // A screen can be gone since the last time.
        const { workArea: area } = screen.getDisplayMatching(bounds)
        const width = Math.min(bounds.width, area.width), height = Math.min(bounds.height, area.height)
        const fit = ({ x, y }: Bounds, width: number, height: number) => ({
          x: Math.max(area.x, Math.min(x, area.x + area.width - width)), y: Math.max(area.y, Math.min(y, area.y + area.height - height)) })
        const place = { ...fit(bounds, width, height), width, height }
        desk.fixed = !least
        child.setMinimumSize(0, 0)
        child.setBounds(place)
        // Windows makes none as low as a tag.
        const real = child.getBounds()
        if (real.height > height) child.setBounds({ ...place, ...fit(bounds, width, real.height) })
        if (least && pixels(least.width) && pixels(least.height)) child.setMinimumSize(least.width, least.height)
        desk.asked = child.getBounds()
        if (sides.some(side => Math.abs(place[side] - bounds[side]) > 3)) send?.({ t: 'desk', name, bounds: place, area })
      }
      if (Number.isFinite(opacity)) child.setOpacity(Math.max(.3, Math.min(opacity!, 1)))
      if (show) child.showInactive()
      if (focus) child.focus()
    },
  }
}
