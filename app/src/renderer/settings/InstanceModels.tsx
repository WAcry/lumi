import { useEffect, useState } from 'react'
import { ChevronRight, LockKeyhole, Search } from 'lucide-react'
import type { ConfigInstance, Settings } from '../../shared/messages'
import type { MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Capability } from '../composer/parts'
import { changeModel, findModel, modelDisabled, modelId, modelLabel, permissionPresets, selection, toggleModel } from '../models'
import { Row } from './controls'

export type Preferences = Pick<ConfigInstance, 'defaults' | 'disabledModels' | 'firstLineTitle' | 'titleModel'>
export type Account = { store: IndexStore, index: MachineIndex }
type Props = Account & Preferences & {
  instance?: string
  harness: string
  configDir: string
  change(patch: Preferences): Promise<void> | void
  error?: string
}

function ModelCatalog({ models, model, titleModel, disabled, toggle }: {
  models: Capability[], model?: string, titleModel?: string, disabled: string[], toggle(m: Capability): void
}) {
  const [query, search] = useState('')
  const term = query.trim().toLowerCase()
  const options = models.map(m => ({ m, id: modelId(m), label: modelLabel(modelId(m), m), enabled: !modelDisabled(m, disabled) }))
  const matches = options.filter(({ m, id, label }) =>
    !term || [m.name, id, label].some(s => s.toLowerCase().includes(term)))
  return <details className="model-catalog" onToggle={e => { if (!e.currentTarget.open) search('') }}>
    <summary><ChevronRight size={14} />可用模型<small>已启用 {options.filter(o => o.enabled).length} / {models.length}</small></summary>
    {models.length > 8 && <label className="model-search">
      <Search size={14} />
      <input type="search" aria-label="筛选模型" placeholder="筛选模型" value={query} autoComplete="off" spellCheck={false}
        onChange={e => search(e.target.value)} onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') e.preventDefault()
          if (e.key === 'Escape' && query) { e.preventDefault(); search('') }
        }} />
    </label>}
    <div className="model-list" role="group" aria-label="可用模型">
      {matches.map(({ m, id, label, enabled }) => {
        const usage = [model === id && '新线程', titleModel === id && '命名'].filter(Boolean).join('和')
        return <label key={id} title={usage ? id + ' · 更换' + usage + '模型后可停用' : id}>
          <input type="checkbox" checked={enabled} aria-label={label} disabled={!model || !!usage} onChange={() => toggle(m)} />
          <span>{label}</span>
          {usage && <small><LockKeyhole size={12} />{usage}使用</small>}
        </label>
      })}
      {!matches.length && <small>没有匹配的模型</small>}
    </div>
  </details>
}

export function InstanceModels({ store, index, instance, harness, configDir, defaults = {}, disabledModels = [],
  firstLineTitle, titleModel = '', change, error }: Props) {
  const [caps, setCaps] = useState<Capability[]>([])
  const [failed, fail] = useState(false)
  const [attempt, retry] = useState(0)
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

  const { models, permissions, efforts, model, current, effort, permission } = selection(caps, defaults)
  const available = models.filter(m => !modelDisabled(m, disabledModels))
  const options = available.map(m => <option key={modelId(m)} value={modelId(m)}>{modelLabel(modelId(m), m)}</option>)
  const pinned = titleModel ? findModel(available, titleModel) : undefined
  const titleId = pinned ? modelId(pinned) : titleModel
  const follow = model ? '跟随新线程 · ' + modelLabel(model, current) : '跟随新线程模型'
  const unavailable = titleId && !pinned && caps.length > 0
  const presets = permissionPresets(harness).filter(([key]) => !permissions.length || permissions.some(p => p.name === key))
  const caption = presets.find(([key]) => key === permission)?.[2]
  function select(patch: Settings) {
    void change({ defaults: { ...defaults, ...patch } })
  }
  function toggle(m: Capability) {
    if (model) void change({
      defaults: { ...defaults, model }, disabledModels: toggleModel(m, disabledModels),
      ...(firstLineTitle && titleId === modelId(m) && { titleModel: '' }),
    })
  }
  return <fieldset className="instance-models">
    <Row label="新线程模型" error={error}>
      {failed ?
        <button type="button" onClick={() => retry(a => a + 1)}>重新读取模型</button> :
        <select aria-label="新线程模型" disabled={!available.length} value={model || ''} onChange={e => {
          const chosen = available.find(m => modelId(m) === e.target.value)
          if (chosen) select(changeModel(chosen, effort))
        }}>
          {!available.some(m => modelId(m) === model) && <option disabled value={model || ''}>{model || (caps.length ? '选择模型' : '正在读取…')}</option>}
          {options}
        </select>}
    </Row>
    {failed && <small className="models-unavailable">暂时读不到模型列表，请检查客户端和配置目录。</small>}
    {models.length > 1 && <ModelCatalog models={models} model={model} titleModel={firstLineTitle ? undefined : titleId}
      disabled={disabledModels} toggle={toggle} />}
    {efforts.length > 0 && <Row label="推理强度">
      <select aria-label="新线程推理强度" value={effort || ''} onChange={e => select({ model, effort: e.target.value })}>
        {!efforts.includes(effort ?? '') && <option disabled value={effort || ''}>{effort || '选择强度'}</option>}
        {efforts.map(value => <option key={value}>{value}</option>)}
      </select>
    </Row>}
    <Row label="新线程权限" description={caption}>
      <select aria-label="新线程权限" value={permission || ''} onChange={e => select({ permission: e.target.value })}
        onKeyDown={e => {
          // A closed native select commits on End or an arrow key, before the
          // user has seen which permission it selected. Let them pick first.
          if (e.nativeEvent.isComposing || !/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(e.key)) return
          e.preventDefault()
          e.currentTarget.showPicker()
        }}>
        {!presets.some(([key]) => key === permission) && <option disabled value={permission || ''}>{caps.length ? '自定义' : '选择权限'}</option>}
        {presets.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </Row>
    <Row label="会话标题" description={!firstLineTitle ? '首条消息较长或有多行时，额外请求一次标题，计入账户用量。' : undefined}>
      <select aria-label="会话标题" value={firstLineTitle ? 'first' : 'auto'}
        onChange={e => void change({ firstLineTitle: e.target.value === 'first' })}>
        <option value="auto">自动命名</option><option value="first">使用首行</option>
      </select>
    </Row>
    {!firstLineTitle && <Row label="命名模型" description={unavailable ? '当前列表中没有此模型。可重新选择或跟随新线程。' : undefined}>
      <select aria-label="命名模型" value={titleId} title={titleId || follow} disabled={!titleId && !available.length}
        onChange={e => void change({ titleModel: e.target.value })}>
        <option value="">{follow}</option>
        {titleId && !pinned && <option disabled value={titleId}>{modelLabel(titleId)}</option>}
        {options}
      </select>
    </Row>}
  </fieldset>
}
