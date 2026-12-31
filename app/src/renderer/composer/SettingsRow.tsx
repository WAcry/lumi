import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Box, Check, ChevronDown, Cpu, Folder, Gauge, Monitor, Shield } from 'lucide-react'
import { harnessName, instanceName } from '../../shared/sidebar'
import type { Settings } from '../../shared/messages'
import { list, type Capability, type Target } from './parts'

function permissionPresets(harness?: string) {
  const codex = harness === 'codex'
  return [
    ['ask', '询问', codex ? '只读，编辑文件、运行命令前询问' : '编辑文件、运行命令前都会询问'],
    ['edits', '自动接受编辑', codex ? '可在工作区内编辑文件、运行命令，越出工作区前询问' : '自动批准编辑，其他操作前询问'],
    ['auto', '自动审查', codex ? '越出工作区的操作交给自动审查代理批准' : '由 Claude 的自动模式判断，有风险的操作前询问'],
    ['full', '完全访问', '允许执行命令和编辑，无需确认。'],
  ]
}
const names = { model: '模型', effort: '推理强度', permission: '权限' }
type Where = 'host' | 'cwd' | 'instance'
type Field = Where | keyof Settings

interface Props {
  target: Target
  wrongMachine: boolean
  recent: string[]
  settings: Settings
  change(field: Where, value: string): void
  configure(settings: Settings): void
  children: ReactNode
}

export function SettingsRow({ target, wrongMachine, recent, settings, change, configure, children }: Props) {
  const { host, cwd, instance, thread, store } = target
  const instances = target.status?.instances ?? []
  const [caps, setCaps] = useState<Capability[]>([])
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState<Field>()
  const [path, setPath] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const online = !wrongMachine && store.getSnapshot().find(m => m.host === host)?.connection.state === 'online'

  useEffect(() => {
    setCaps([])
    setFailed(false)
    if (!online || !thread && !(instance && cwd)) return
    let live = true
    list(target, ['model', 'permission']).then(
      result => { if (live) setCaps(result.items ?? []) },
      () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [host, target.machine, instance, cwd, thread?.id, thread?.loaded, online])

  useEffect(() => {
    if (!open) return
    function outside(e: PointerEvent) {
      if (!ref.current?.contains(e.target as Node)) setOpen(undefined)
    }
    function key(e: KeyboardEvent) { if (e.key === 'Escape') setOpen(undefined) }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', outside)
      window.removeEventListener('keydown', key)
    }
  }, [open])

  const models = caps.filter(c => c.kind === 'model')
  const permissions = caps.filter(c => c.kind === 'permission')
  const effective = thread?.effective
  const model = settings.model || effective?.model || models.find(c => c.default)?.name
  const current = models.find(m => m.name === model)
  const efforts = current?.efforts ?? []
  const presets = permissionPresets(thread?.harness || instances.find(i => i.id === instance)?.harness)
  const permission = settings.permission || effective?.permission || permissions.find(c => c.default)?.name
  const preset = presets.find(p => p[0] === permission)
  const reason = failed ? '读取可用设置失败' : !thread && !cwd ? '请先选择目录' : '当前实例不支持此选项'
  const selected = { model, effort: settings.effort || effective?.effort || current?.defaultEffort, permission: preset?.[1] }
  const [pending, setPending] = useState<Settings>({})
  useEffect(() => { setPending({}) }, [thread?.turn, thread?.state])

  function choose(field: Field, value: string) {
    if (field === 'host' || field === 'cwd' || field === 'instance') change(field, value)
    else {
      const patch: Settings = { [field]: value }
      const next = models.find(m => value ? m.name === value : m.default)
      if (field === 'model' && settings.effort && next?.efforts && !next.efforts.includes(settings.effort)) patch.effort = ''
      if (thread?.state === 'running') setPending(prev => ({ ...prev, ...patch }))
      configure(patch)
    }
    if (field !== 'permission') setOpen(undefined)
  }

  function pill(field: Field, title: string, icon: ReactNode, text: string,
    { readonly, dot, inherited }: { readonly?: boolean, dot?: boolean, inherited?: boolean } = {}) {
    const display = field === 'cwd' && text.length > 40 ? text.replace(/^.*([\\/][^\\/]+)$/, '…$1') : text
    return <button type="button" className="composer-pill" data-field={field} key={field} disabled={readonly}
      data-inherited={inherited || undefined}
      title={title + ' · ' + text + (inherited ? ' · 默认' : '') + (dot ? ' · 下一回合生效' : '')}
      aria-label={title} aria-expanded={open === field}
      onClick={() => { setOpen(open === field ? undefined : field); setPath(cwd) }}>
      {icon}<span><bdi>{display}</bdi></span>{dot && <i className="dot" title="下一回合生效" aria-label="下一回合生效" />}
      {!readonly && <ChevronDown size={12} />}
    </button>
  }

  function how(field: keyof Settings, icon: ReactNode) {
    const value = selected[field]
    // Inherited values read quieter than explicit ones; the tooltip says 默认.
    const text = value || names[field]
    const dot = thread?.state === 'running' && (field in pending ||
      !!settings[field] && !!effective?.[field] && settings[field] !== effective[field])
    return pill(field, names[field], icon, text, { dot, inherited: !settings[field] })
  }

  function options(field: Field, values: string[], current: string | null = '', labels?: string[]) {
    return values.map((value, i) => <button key={value} title={labels?.[i] || value}
      onClick={() => choose(field, value)}>
      <span>{labels?.[i] || value || '默认'}</span>{value === current && <Check size={14} />}
    </button>)
  }

  function popover(field: Field) {
    switch (field) {
      case 'host': {
        const hosts = store.getSnapshot().map(m => m.host)
        return options(field, hosts, wrongMachine ? null : host, hosts.map(h => h || '本机'))
      }
      case 'instance':
        return options(field, instances.map(i => i.id), instance, instances.map(i => i.name || harnessName(i.id)))
      case 'cwd':
        return <>
          <input aria-label="工作目录" autoFocus placeholder="输入绝对路径，回车确认" value={path}
            onFocus={e => e.target.select()} onChange={e => setPath(e.target.value)}
            onKeyDown={e => {
              if (!e.nativeEvent.isComposing && e.key === 'Enter' && path.trim()) choose(field, path.trim())
            }} />
          {options(field, recent, cwd)}
        </>
      case 'model':
      case 'effort': {
        const values = field === 'model' ? models.map(m => m.name) : efforts
        return <>
          {options(field, ['', ...values], settings[field])}
          {!values.length && <div className="composer-hint">{reason}</div>}
        </>
      }
      case 'permission': {
        const disabled = presets.filter(([key]) => !permissions.some(c => c.name === key))
        return <>
          <div className="permission-segments">
            {presets.map(([key, title, caption]) => {
              const unavailable = !permissions.some(c => c.name === key)
              return <button key={key} disabled={unavailable} title={unavailable ? reason : caption}
                aria-pressed={key === permission} onClick={() => choose(field, key)}>{title}</button>
            })}
          </div>
          <div className="permission-caption">{preset?.[2] || '沿用实例的权限设置'}
            <button disabled={!settings.permission} onClick={() => choose(field, '')}>恢复默认</button>
          </div>
          {!!disabled.length && <div className="composer-hint">{disabled.map(p => p[1]).join('、')} · {reason}</div>}
        </>
      }
    }
  }

  return <div className="composer-settings" ref={ref}>
    <div className="composer-where">
      {pill('host', '机器', <Monitor />, host || '本机', { readonly: !!thread })}
      {!wrongMachine && (cwd || !thread) && pill('cwd', '目录', <Folder />, cwd || '选择目录', { readonly: !!thread })}
      {!wrongMachine && !thread && pill('instance', '实例', <Box />, instanceName(instance, target.status) || '选择实例')}
    </div>
    {!wrongMachine && <div className="composer-how">
      {how('model', <Cpu />)}
      {how('effort', <Gauge />)}
      {how('permission', <Shield />)}
    </div>}
    <div className="composer-actions">{children}</div>
    {open && (!wrongMachine || open === 'host') && <div className="composer-pop settings-popup" data-field={open}>{popover(open)}</div>}
  </div>
}
