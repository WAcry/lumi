import { useEffect, useState } from 'react'
import { Check, ChevronRight } from 'lucide-react'
import type { ConfigInstance, Settings } from '../../shared/messages'
import type { MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Capability } from '../composer/parts'
import { changeModel, modelId, modelLabel, permissionPresets, selection } from '../models'
import { Row } from './controls'

export type Preferences = Pick<ConfigInstance, 'defaults' | 'disabledModels' | 'firstLineTitle'>
export type Account = { store: IndexStore, index: MachineIndex }
type Props = Account & Preferences & {
  instance?: string
  harness: string
  configDir: string
  change(patch: Preferences): Promise<void> | void
  error?: string
}

export function InstanceModels({ store, index, instance, harness, configDir, defaults = {}, disabledModels = [],
  firstLineTitle, change, error }: Props) {
  const [caps, setCaps] = useState<Capability[]>([])
  const [failed, fail] = useState(false)
  const [attempt, retry] = useState(0)
  const [busy, setBusy] = useState(false)
  const { host, connection } = index
  const machine = connection.machine
  const cwd = machine?.home
  useEffect(() => {
    let live = true
    setCaps([])
    fail(false)
    if (connection.state !== 'online' || !machine || !cwd) return
    const timer = setTimeout(() => {
      store.bridge.command<{ items: Capability[] }>(host, 'caps.list', {
        instance: instance || harness, cwd, kinds: ['model', 'permission'],
        ...(!instance && { previewDir: configDir.trim() }),
      }, { machine: machine.id }).then(data => {
        if (live) setCaps(data.items ?? [])
      }, () => { if (live) fail(true) })
    }, instance ? 0 : 260)
    return () => { live = false; clearTimeout(timer) }
  }, [store, host, connection.state, machine?.id, cwd, instance, harness, configDir, attempt])

  const { models, permissions, efforts, model, effort, permission } = selection(caps, defaults)
  const disabled = (m: Capability) => disabledModels.includes(m.name) || disabledModels.includes(modelId(m))
  const available = models.filter(m => !disabled(m))
  const presets = permissionPresets(harness).filter(([key]) => !permissions.length || permissions.some(p => p.name === key))
  const caption = presets.find(([key]) => key === permission)?.[2]
  async function update(patch: Preferences) {
    setBusy(true)
    try { await change(patch) } finally { setBusy(false) }
  }
  function select(patch: Settings) {
    void update({ defaults: { ...defaults, ...patch } })
  }
  function toggle(m: Capability) {
    const disabledNext = disabled(m) ? disabledModels.filter(id => id !== modelId(m) && id !== m.name) : [...disabledModels, modelId(m)]
    if (model) void update({ defaults: { ...defaults, model }, disabledModels: disabledNext })
  }
  return <fieldset className="instance-models" disabled={busy}>
    <Row label="新线程模型" error={error}>
      {failed ?
        <button type="button" onClick={() => retry(a => a + 1)}>重新读取模型</button> :
        <select aria-label="新线程模型" disabled={!available.length} value={model || ''} onChange={e => {
          const chosen = available.find(m => modelId(m) === e.target.value)
          if (chosen) select(changeModel(chosen, effort))
        }}>
          {!available.some(m => modelId(m) === model) && <option disabled value={model || ''}>{model || (caps.length ? '选择模型' : '正在读取…')}</option>}
          {available.map(m => <option key={modelId(m)} value={modelId(m)}>{modelLabel(modelId(m), m)}</option>)}
        </select>}
    </Row>
    {failed && <small className="models-unavailable">暂时读不到模型列表，请检查客户端和配置目录。</small>}
    {efforts.length > 0 && <Row label="推理强度">
      <select aria-label="新线程推理强度" value={effort || ''} onChange={e => select({ effort: e.target.value })}>
        {!efforts.includes(effort ?? '') && <option disabled value={effort || ''}>{effort || '选择强度'}</option>}
        {efforts.map(value => <option key={value}>{value}</option>)}
      </select>
    </Row>}
    <Row label="权限" description={caption}>
      <select aria-label="新线程权限" value={permission || ''} onChange={e => select({ permission: e.target.value })}>
        {!presets.some(([key]) => key === permission) && <option disabled value={permission || ''}>{caps.length ? '自定义' : '选择权限'}</option>}
        {presets.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </Row>
    {models.length > 1 && <details className="model-catalog">
      <summary><ChevronRight size={14} />可用模型<small>已启用 {available.length} / {models.length}</small></summary>
      {models.map(m => {
        const selected = modelId(m) === model
        return <button type="button" role="switch" aria-checked={!disabled(m)} disabled={!model || selected}
          onClick={() => toggle(m)} key={modelId(m)} title={modelId(m)}>
          <span>{modelLabel(modelId(m), m)}</span>
          {selected && <small>新线程使用</small>}
          <i>{!disabled(m) && <Check size={12} />}</i>
        </button>
      })}
    </details>}
    <Row label="会话标题" description={!firstLineTitle ? '长消息由同一实例的小模型概括，无法生成时使用首行。' : undefined}>
      <select aria-label="会话标题" value={firstLineTitle ? 'first' : 'auto'}
        onChange={e => void update({ firstLineTitle: e.target.value === 'first' })}>
        <option value="auto">自动命名</option><option value="first">使用首行</option>
      </select>
    </Row>
  </fieldset>
}
