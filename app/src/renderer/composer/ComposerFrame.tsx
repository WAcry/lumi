import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Box, Check, ChevronDown, Clock3, Cpu, Folder, FolderOpen, Gauge, History, House, LockKeyhole, Monitor, PencilLine, Shield, ShieldCheck, ShieldOff } from 'lucide-react'
import { projectTitles } from '../../shared/projects'
import { folderName, harnessName, instanceName } from '../../shared/sidebar'
import type { Settings } from '../../shared/messages'
import { list, type Capability, type Target } from './parts'
import { DirectoryPicker } from './DirectoryPicker'
import { place } from '../position'

import { changeModel, modelDisabled, modelId, modelLabel, permissionPresets, selection } from '../models'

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

export function ComposerFrame({ target, wrongMachine, recent, settings, change, configure, children }: Props) {
  const { host, cwd, instance, thread, store } = target
  const instances = target.status?.instances ?? []
  const [caps, setCaps] = useState<Capability[]>([])
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState<Field>()
  const [preview, setPreview] = useState<string>()
  const [keyboard, setKeyboard] = useState(false)
  const [probe, retry] = useState(0)
  const ref = useRef<HTMLDivElement>(null)
  const index = store.getSnapshot().find(m => m.host === host)
  const connection = index?.connection
  const projectNames = useSyncExternalStore(store.library.subscribe, () => store.library.getSnapshot().projectNames)
  const titles = index && projectTitles(index, { projectNames })
  const title = (path: string) => titles?.get(path)?.short ?? folderName(path)
  const online = !wrongMachine && connection?.state === 'online'
  // Reading old transcripts shouldn't start a client just to list models.
  const browsing = !!thread?.archived && !thread.loaded && !open

  useEffect(() => {
    setCaps([])
    setFailed(false)
    if (!online || browsing || !thread && !(instance && cwd)) return
    let live = true
    list(target, ['model', 'permission']).then(
      result => { if (live) setCaps(result.items ?? []) },
      () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [host, target.machine, instance, cwd, thread?.id, thread?.loaded, online, browsing, probe])

  function focusEditor() {
    ref.current?.closest('.composer')?.querySelector<HTMLElement>('.cm-content')?.focus({ preventScroll: true })
  }

  useEffect(() => {
    function request(e: Event) {
      if (!ref.current?.closest('.pane[data-focused=true]') || wrongMachine) return
      const field = (e as CustomEvent<Field>).detail
      // This is a custom event outside React's discrete key handling.
      flushSync(() => { setKeyboard(true); setOpen(field) })
    }
    window.addEventListener('lumi-setting', request)
    return () => window.removeEventListener('lumi-setting', request)
  }, [wrongMachine])

  useEffect(() => {
    setPreview(undefined)
    if (!open) return
    function outside(e: PointerEvent | FocusEvent) {
      const hit = (e.target as Element).closest('.composer-pill, .settings-popup')
      if (!hit || !ref.current?.contains(hit)) setOpen(undefined)
    }
    function key(e: KeyboardEvent) {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(undefined)
        focusEditor()
      }
    }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('focusin', outside)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', outside)
      window.removeEventListener('focusin', outside)
      window.removeEventListener('keydown', key)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const trigger = ref.current?.querySelector<HTMLElement>('.composer-pill[data-field="' + open + '"]')
    const panel = ref.current?.querySelector<HTMLElement>('.settings-popup')
    if (!trigger || !panel) return
    const cleanup = place(panel, trigger, {
      align: open in names ? 'right' : 'left', below: !thread && open === 'cwd',
      minimum: open === 'cwd' ? 196 : 124, limit: open === 'cwd' ? 404 : 350,
    })
    if (open === 'cwd') panel.querySelector('input')?.focus({ preventScroll: true })
    return cleanup.dispose
  }, [open, !!thread, wrongMachine])

  // Move focus before the next keystroke, even if the catalog is still
  // loading. Enter in a picker must never submit the draft underneath.
  useLayoutEffect(() => {
    if (open && open !== 'cwd' && keyboard) {
      const popup = ref.current?.querySelector<HTMLElement>('.settings-popup')
      const button = popup?.querySelector<HTMLButtonElement>('button[aria-pressed=true]:enabled') || popup?.querySelector<HTMLButtonElement>('button:enabled')
      const focus = button ?? popup
      focus?.focus({ preventScroll: true })
      button?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, caps, keyboard, failed])

  const config = instances.find(i => i.id === instance)
  const effective = thread ? thread.effective : config?.defaults
  const choices = selection(caps, settings, effective)
  const { current, model, efforts, permissions, permission } = choices
  const models = choices.models.filter(m => !modelDisabled(m, config?.disabledModels))
  const presets = permissionPresets(thread?.harness || config?.harness)
  const preset = presets.find(p => p[0] === permission)
  const PermissionIcon = permission === 'full' ? ShieldOff : permission === 'edits' ? PencilLine
    : permission === 'ask' ? LockKeyhole : permission === 'auto' ? ShieldCheck : Shield
  const reason = !online ? '机器离线' : failed ? '读取实例设置失败' : !caps.length ? '正在读取…' : '当前模型不支持此选项'
  const selected = {
    model: model && modelLabel(model, current),
    effort: choices.effort || (current && !efforts.length ? '不可调' : undefined),
    permission: preset?.[1] || (permissions.length ? '自定义' : undefined),
  }
  const [pending, setPending] = useState<Settings>({})
  useEffect(() => { setPending({}) }, [thread?.turn, thread?.state])

  function choose(field: Field, value: string) {
    if (field === 'host' || field === 'cwd' || field === 'instance') change(field, value)
    else {
      const next = field === 'model' && models.find(m => modelId(m) === value)
      const patch: Settings = next ? changeModel(next, choices.effort) : { [field]: value }
      if (thread?.state === 'running') setPending(prev => ({ ...prev, ...patch }))
      configure(patch)
    }
    if (field !== 'permission' || keyboard) { setOpen(undefined); focusEditor() }
  }

  function pill(field: Field, title: string, icon: ReactNode, text: string,
    { readonly, deferred, tooltip }: { readonly?: boolean, deferred?: boolean, tooltip?: string } = {}) {
    const display = field === 'model' ? text.replace(/^GPT-(?=\d+\.\d+ \w)/, '') : text
    const description = title + (tooltip || text !== title ? ' · ' + (tooltip || text) : '') + (deferred ? ' · 下一回合生效' : '')
    return <button type="button" className="composer-pill" data-field={field} key={field} disabled={readonly}
      data-permission={field === 'permission' ? permission : undefined}
      title={description} aria-description={description}
      aria-label={title} aria-expanded={open === field}
      onClick={event => { setKeyboard(event.detail === 0); setOpen(open === field ? undefined : field) }}>
      {icon}<span><bdi>{display}</bdi></span>
      {!readonly && !(field in names) && <ChevronDown size={12} />}
    </button>
  }

  const pendingFields = (Object.keys(names) as (keyof Settings)[]).filter(field =>
    thread?.state === 'running' && (field in pending ||
      !!settings[field] && !!effective?.[field] && settings[field] !== effective[field]))
  function how(field: keyof Settings, icon: ReactNode) {
    const value = selected[field]
    const text = value || (failed || browsing || !online ? names[field] : '…')
    return pill(field, names[field], icon, text, { deferred: pendingFields.includes(field) })
  }

  function options(field: Field, values: string[], current: string | null = '', labels?: string[]) {
    return values.map((value, i) => <button key={value} title={value || labels?.[i]} aria-pressed={value === current}
      onClick={() => choose(field, value)}>
      <span>{labels?.[i] || value}</span>{value === current && <Check size={14} />}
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
        return <DirectoryPicker target={target} projects={recent.map(path => ({ path, name: title(path) }))} choose={value => choose(field, value)} />
      case 'model':
      case 'effort': {
        const values = field === 'model' ? models.map(modelId) : efforts
        const labels = field === 'model' ? models.map(m => modelLabel(modelId(m), m)) : undefined
        return <>
          {options(field, values, choices[field], labels)}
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
                onMouseEnter={() => setPreview(key)} onMouseLeave={() => setPreview(undefined)}
                onFocus={() => setPreview(key)} onBlur={() => setPreview(undefined)}
                aria-pressed={key === permission} onClick={() => choose(field, key)}>{title}</button>
            })}
          </div>
          <div className="permission-caption">
            {presets.find(p => p[0] === preview)?.[2] || preset?.[2] || '使用客户端当前的权限设置'}
          </div>
          {!!disabled.length && <div className="composer-hint">{disabled.map(p => p[1]).join('、')} · {reason}</div>}
        </>
      }
    }
  }

  const machineLabel = host || connection?.machine?.name || '本机'
  const home = cwd === connection?.machine?.home
  const recents = recent.filter(dir => dir !== cwd).slice(0, 3)
  return <div className="composer-frame" ref={ref}>
    {!thread && !wrongMachine && <div className="launch-location">
      <button className="composer-pill" type="button" data-field="cwd" aria-label="目录" aria-expanded={open === 'cwd'}
        aria-description={cwd} title={'选择工作目录 · ' + cwd} onClick={() => setOpen(open === 'cwd' ? undefined : 'cwd')}>
        <span className="launch-label">{home ? <House /> : <FolderOpen />}
          <bdi>{home ? '主目录' : title(cwd) || '选择目录'}</bdi><ChevronDown /></span>
        <span className="launch-path"><bdi>{cwd}</bdi></span>
      </button>
    </div>}
    <div className="composer-surface">
      {children}
      <div className="composer-settings">
        <div className="composer-where" data-fixed={!!thread || undefined}>
          {pill('host', '机器', <Monitor />, machineLabel, { readonly: !!thread, tooltip: thread && cwd ? machineLabel + ' · ' + cwd : machineLabel })}
          {!wrongMachine && thread && cwd && pill('cwd', '目录', <Folder />, title(cwd), { readonly: true, tooltip: cwd })}
          {!wrongMachine && !thread && pill('instance', '实例', <Box />, instanceName(instance, target.status) || '选择实例')}
        </div>
        {!wrongMachine && <div className="composer-how">
          {!!pendingFields.length && <span className="composer-pending" role="img" aria-label="下一回合生效"
            title={pendingFields.map(f => names[f]).join('、') + ' · 下一回合生效'}><Clock3 size={13} /></span>}
          {how('model', <Cpu />)}
          {how('effort', <Gauge />)}
          {how('permission', <PermissionIcon />)}
        </div>}
      </div>
    </div>
    {!thread && !wrongMachine && recents.length > 0 && <div className="launch-recent">
      <History size={14} />最近
      {recents.map(dir => <button key={dir} type="button" title={dir} onClick={() => choose('cwd', dir)}>
        <Folder size={14} /><bdi>{title(dir)}</bdi>
      </button>)}
    </div>}
    {open && (!wrongMachine || open === 'host') && <div popover="manual" className="composer-pop settings-popup" data-field={open} tabIndex={-1}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || open === 'cwd') return
        const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
        const i = items.indexOf(document.activeElement as HTMLButtonElement)
        const step = ['ArrowDown', 'ArrowRight'].includes(e.key) ? 1 : ['ArrowUp', 'ArrowLeft'].includes(e.key) ? -1 : 0
        if (items.length && step) {
          e.preventDefault()
          e.stopPropagation()
          items[(i + step + items.length) % items.length].focus()
        }
      }}>
      {popover(open)}
      {failed && online && open in names && <button onClick={() => retry(n => n + 1)}>重新读取</button>}
    </div>}
  </div>
}
