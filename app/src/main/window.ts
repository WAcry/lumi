import type { BrowserWindow, Rectangle } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface Placement extends Partial<Rectangle> { maximized?: boolean }

// Keep enough room for the rail and three readable panes on a laptop.
// Coordinates are Electron's device-independent pixels, including on mixed-DPI displays.
export function placement(primary: Rectangle, areas: Rectangle[], saved?: Placement) {
  const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n))
  if (!saved || !Number.isInteger(saved.width) || !Number.isInteger(saved.height)) {
    return {
      width: clamp(Math.round(primary.width * .94), 1360, Math.min(primary.width - 16, 1760)),
      height: Math.min(1080, Math.round(primary.height * .92)), maximized: false,
    }
  }
  const { x, y, width: w, height: h } = saved as Rectangle
  const middleX = x + w / 2, middleY = y + h / 2
  const area = areas.find(a => a.x <= middleX && middleX < a.x + a.width && a.y <= middleY && middleY < a.y + a.height)
  const width = clamp(w, 640, (area ?? primary).width)
  const height = clamp(h, 400, (area ?? primary).height)
  const bounds = { width, height, maximized: saved.maximized === true }
  // With a detached monitor Electron centres the window on the primary display.
  if (!area) return bounds
  return { ...bounds, x: clamp(x, area.x, area.x + area.width - width), y: clamp(y, area.y, area.y + area.height - height) }
}

export function windowBounds(dir: string, primary: Rectangle, areas: Rectangle[]) {
  let saved: Placement | undefined
  try { saved = JSON.parse(readFileSync(join(dir, 'window.json'), 'utf8')) } catch { /* first launch */ }
  return placement(primary, areas, saved)
}

export function rememberWindow(dir: string, win: BrowserWindow) {
  const value = { ...win.getNormalBounds(), maximized: win.isMaximized() }
  try { writeFileSync(join(dir, 'window.json'), JSON.stringify(value)) } catch { /* still allow closing */ }
}
