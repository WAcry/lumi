import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PreferenceChange, Preferences } from '../shared/messages'
import { densities, frames, nextZoom, typography, zoomLevels } from '../shared/appearance'
import { hosts, validHost } from './transport'

const themes = ['system', 'light', 'dark']

// A profile keeps its preferences and remote upload references when
// the computer is renamed. Two computers can also share a host name.
export function profileID(dir: string) {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'device-id')
  try {
    writeFileSync(path, randomUUID(), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const id = readFileSync(path, 'utf8').trim()
  if (!id) throw new Error('无法读取本机标识')
  return id
}

export function readPreferences(dir: string): Preferences {
  try {
    const p = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    return {
      theme: themes.includes(p.theme) ? p.theme : 'system',
      density: Object.hasOwn(densities, p.density) ? p.density : 'default',
      tabs: p.tabs === true,
      zoom: zoomLevels.includes(p.zoom) ? p.zoom : 100,
      frame: Object.hasOwn(frames, p.frame) ? p.frame : 'rose',
      typography: typography(p.typography ?? {}),
      machines: Array.isArray(p.machines) ? hosts(p.machines).slice(1) : [],
    }
  } catch {
    return { theme: 'system', density: 'default', tabs: false, zoom: 100, frame: 'rose', typography: typography(), machines: [] }
  }
}

export function savePreferences(dir: string, previous: Preferences, change: PreferenceChange) {
  const p = { ...previous }
  if ('theme' in change && themes.includes(change.theme)) p.theme = change.theme
  else if ('density' in change && Object.hasOwn(densities, change.density)) p.density = change.density
  else if ('tabs' in change) p.tabs = change.tabs === true
  else if ('zoomBy' in change && [-1, 0, 1].includes(change.zoomBy)) {
    p.zoom = nextZoom(previous.zoom, change.zoomBy)
    if (p.zoom === previous.zoom) return previous
  } else if ('frame' in change && Object.hasOwn(frames, change.frame)) p.frame = change.frame
  else if ('typography' in change) p.typography = typography({ ...p.typography, ...change.typography })
  else if ('add' in change) {
    if (!validHost(change.add)) throw new Error('SSH 主机无效')
    if (p.machines.includes(change.add)) throw new Error('这台机器已添加')
    p.machines = [...p.machines, change.add]
  } else if ('remove' in change && p.machines.includes(change.remove)) {
    p.machines = p.machines.filter(host => host !== change.remove)
  } else throw new Error('无效设置')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'settings.json')
  writeFileSync(path + '.tmp', JSON.stringify(p, null, 2) + '\n', { mode: 0o600 })
  renameSync(path + '.tmp', path)
  return p
}
