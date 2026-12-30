import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PreferenceChange, Preferences } from '../shared/messages'
import { hosts, validHost } from './transport'

const themes = ['system', 'light', 'dark']
const densities = ['compact', 'default', 'comfortable']

export function readPreferences(dir: string): Preferences {
  try {
    const p = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    return {
      theme: themes.includes(p.theme) ? p.theme : 'system',
      density: densities.includes(p.density) ? p.density : 'default',
      machines: Array.isArray(p.machines) ? hosts(p.machines).slice(1) : [],
    }
  } catch {
    return { theme: 'system', density: 'default', machines: [] }
  }
}

export function savePreferences(dir: string, previous: Preferences, change: PreferenceChange) {
  const p = { ...previous }
  if ('theme' in change && themes.includes(change.theme)) p.theme = change.theme
  else if ('density' in change && densities.includes(change.density)) p.density = change.density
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
