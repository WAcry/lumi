import type { Settings, Summary } from '../shared/messages'
import type { Capability } from './composer/parts'

export function permissionPresets(harness?: string) {
  const codex = harness === 'codex'
  return [
    ['ask', '询问', codex ? '只读，编辑文件、运行命令前询问' : '编辑文件、运行命令前都会询问'],
    ['edits', '自动接受编辑', codex ? '可在工作区内编辑文件、运行命令，越出工作区前询问' : '自动批准编辑，其他操作前询问'],
    ['auto', '自动审查', codex ? '越出工作区的操作交给自动审查代理批准' : '由 Claude 的自动模式判断，有风险的操作前询问'],
    ['full', '完全访问', '允许执行命令和编辑，无需确认。'],
  ]
}

export const modelId = (m: Capability) => m.resolved || m.name

export function modelDisabled(m: Capability, disabled: string[] = []) {
  return disabled.includes(m.name) || disabled.includes(modelId(m))
}

// A Claude model can be selected by its CLI alias or its resolved version.
// Keep both selectors so UI choices also apply to thread_spawn and the CLI.
export function toggleModel(m: Capability, disabled: string[]) {
  return modelDisabled(m, disabled)
    ? disabled.filter(id => id !== modelId(m) && id !== m.name)
    : [...new Set([...disabled, modelId(m), m.name])]
}

export function findModel(models: Capability[], id?: string) {
  return id ? models.find(m => m.name === id || m.resolved === id) : models.find(m => m.default)
}

// Use the version reported by this account, including for aliases such as
// opus. Keep names from custom providers intact.
export function modelLabel(id: string, entry?: Capability) {
  const version = entry?.resolved || id
  // Cloud routes may decorate the reported id with a region or revision.
  // Normalize just the label. The CLI still receives the original selector.
  const base = version.replace(/^(?:[a-z-]+\.)?anthropic\./i, '')
    .replace(/(?:-v\d+(?::\d+)?|@\d{8})(?=(?:\[1m\])?$)/i, '')
  const claude = /^claude-([a-z]+)-(\d+)(?:[-.](\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(base)
  if (claude) {
    const [, family, major, minor, size] = claude
    return family[0].toUpperCase() + family.slice(1) + ' ' + major + (minor ? '.' + minor : '') + (size ? ' · 1M' : '')
  }
  const gpt = /^gpt-(\d+(?:\.\d+)?)(?:[- ]([a-z]+))?$/i.exec(version)
  if (gpt) return 'GPT-' + gpt[1] + (gpt[2] ? ' ' + gpt[2][0].toUpperCase() + gpt[2].slice(1) : '')
  if (/^default\b/i.test(entry?.displayName || '')) return version
  return entry?.displayName || version
}

// Keep the last active model and effort together, including while a
// different choice is queued for the next turn.
export function threadModelLabel(t: Summary, fallback = '') {
  const model = t.effective?.model || t.settings?.model || t.model || fallback
  return [modelLabel(model), t.effective?.effort || t.settings?.effort].filter(Boolean).join(' · ')
}

export function selection(caps: Capability[], settings: Settings, fallback?: Settings) {
  const models = caps.filter(c => c.kind === 'model')
  const permissions = caps.filter(c => c.kind === 'permission')
  const model = settings.model || fallback?.model
  const current = findModel(models, model)
  const id = current ? modelId(current) : model
  const efforts = current?.efforts ?? []
  const sameModel = fallback?.model ? fallback.model === id || current?.name === fallback.model : !settings.model || current?.default
  const inherited = sameModel && fallback?.effort && (!efforts.length || efforts.includes(fallback.effort))
    ? fallback.effort : undefined
  const effort = settings.effort || inherited || current?.defaultEffort
  const permission = settings.permission || fallback?.permission || permissions.find(c => c.default)?.name
  return { models, permissions, current, model: id, effort, efforts, permission }
}

export function changeModel(next: Capability, currentEffort?: string): Settings {
  const effort = currentEffort && next.efforts?.includes(currentEffort) ? currentEffort : next.defaultEffort || ''
  return { model: modelId(next), effort }
}
