import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Plus } from 'lucide-react'
import type { Config, ConfigInstance } from '../../shared/messages'
import { color, harnessName, harnessNames, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { machineName } from '../commands/search'
import { Row, Segments, useActions } from './controls'
import { InstanceModels, type Account, type Preferences } from './InstanceModels'

const palette = {
  橙: '#d97a4a', 珊瑚: '#d9605a', 玫红: '#cf5f8a', 紫: '#9a6ad6', 靛: '#6672d9', 蓝: '#4a7fd9',
  天蓝: '#3f9fcf', 青: '#2fa39a', 绿: '#4f9f5a', 橄榄: '#8f9a3f', 棕: '#a8775a', 石墨: '#6f7482',
}
type InstanceEdit = Omit<ConfigInstance, 'builtin' | 'threads' | 'id'> & { id?: string }
type Patch = Partial<Pick<Config, 'default' | 'archiveAfterDays' | 'idleUnloadSeconds' | 'wakeBudget'>>
  & { instance?: InstanceEdit, remove?: string }
type Save = (id: string, patch: Patch) => Promise<boolean>
const days = [0, 1, 3, 7, 30]
const seconds = [60, 120, 600, 1800, 0]
function options(values: number[], current: number, label: (n: number) => string) {
  return (values.includes(current) ? values : [...values, current]).map(n =>
    <option key={n} value={n}>{n === 0 ? '从不' : label(n)}</option>)
}

export function MachineSettings({ store, index, status }: { store: IndexStore, index: MachineIndex, status: string }) {
  const { host, connection } = index
  const online = connection.state === 'online'
  const [config, setConfig] = useState<Config>()
  const [error, setError] = useState('')
  const [expanded, expand] = useState('')
  const [adding, add] = useState(false)
  const { errors, run } = useActions()
  // A second keystroke can arrive before the previous edit has made a round
  // trip over SSH. Build it against what the user sees, including pending edits.
  const [pending, setPending] = useState<{ seq: number, edit: InstanceEdit }[]>([])
  const requested = useRef(0)
  const applied = useRef(0)
  function accept(seq: number, result: Config) {
    if (seq <= applied.current) return
    applied.current = seq
    setConfig(result)
    setPending(changes => changes.filter(change => change.seq > seq))
  }
  useEffect(() => {
    if (!online) return
    let active = true
    setError('')
    const seq = ++requested.current
    store.bridge.command<Config>(host, 'config.get', {}, { machine: connection.machine!.id }).then(
      result => { if (active) accept(seq, result) },
      err => { if (active && seq > applied.current) setError(err.message) })
    return () => { active = false }
  }, [store, host, connection, index.status, index.threads.size, online])
  const save: Save = (id, patch) => run(id, async () => {
    const seq = ++requested.current
    const edit = patch.instance
    if (edit?.id) setPending(changes => [...changes, { seq, edit }])
    try {
      accept(seq, await store.bridge.command<Config>(host, 'config.set', patch, { machine: connection.machine!.id }))
    } catch (err) {
      setPending(changes => changes.filter(change => change.seq !== seq))
      throw err
    }
  })
  const version = config?.version || index.status?.version
  const archive = config?.archiveAfterDays ?? 7
  const idle = config?.idleUnloadSeconds ?? 120
  return <>
    <div className="machine-details">
      {host && host + ' · '}<i className="dot" data-state={connection.state} />{status}
      {version && ' · lumid ' + version}
      {config && <> · 数据目录 <span>{config.home}</span></>}
    </div>
    {!online && <p>{machineName(index)} 离线，连上后才能修改。</p>}
    {error && <small role="alert">{error}</small>}
    <fieldset disabled={!online || !config || !!error}>
      <h3>实例</h3>
      <p>每个实例对应一套 Claude Code 或 Codex 账号配置。点开实例可设置模型和权限。</p>
      <div className="settings-card">
        {config?.instances.map(i => {
          const edits = pending.filter(change => change.edit.id === i.id)
          const instance = edits.reduce((last, { edit }) => ({ ...last, ...edit }), i)
          return <Instance store={store} index={index} key={i.id} instance={instance} primary={config.default === i.id}
            open={expanded === i.id} toggle={() => { expand(expanded === i.id ? '' : i.id); add(false) }}
            busy={edits.length > 0} errors={errors} save={save} />
        })}
        {adding ? <AddInstance store={store} index={index} save={save} error={errors.add} close={() => add(false)} /> :
          <div className="setting-row"><button className="flat" onClick={() => { add(true); expand('') }}>
            <Plus size={14} />添加实例
          </button></div>}
        {config && <small className="settings-foot">环境变量、启动参数等高级选项请在 {config.path} 中编辑，重启 lumid 后生效。</small>}
      </div>
      <h3>线程</h3>
      <div className="settings-card">
        <Row label="新线程默认使用" error={errors.default}>
          <select aria-label="新线程默认使用" value={config?.default ?? ''} onChange={e => save('default', { default: e.target.value })}>
            {config?.instances.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}
          </select>
        </Row>
        <Row label="自动归档" description="空闲会话自动移入“已搞定”。保留已打开、收纳、置顶和有草稿、提醒或待办的会话。" error={errors.archive}>
          <select aria-label="自动归档" value={archive} onChange={e => save('archive', { archiveAfterDays: +e.target.value })}>
            {options(days, archive, n => '空闲 ' + n + ' 天后')}
          </select>
        </Row>
        <Row label="释放空闲会话" description="关闭最后一个窗格后开始计时。空闲时释放进程，重新打开时自动恢复。" error={errors.idle}>
          <select aria-label="释放空闲会话" value={idle} onChange={e => save('idle', { idleUnloadSeconds: +e.target.value })}>
            {options(seconds, idle, n => n % 60 ? n + ' 秒后' : n / 60 + ' 分钟后')}
          </select>
        </Row>
        <Row label="自动唤醒上限" description="线程之间派活和回复会自动唤醒对方。同一棵线程树自动唤醒达到这个次数后暂停，等你回来继续。" error={errors.budget}>
          <Budget value={config?.wakeBudget ?? 30} save={save} />
        </Row>
      </div>
    </fieldset>
  </>
}

function Budget({ value, save }: { value: number, save: Save }) {
  const [draft, setDraft] = useState<string>()
  return <input aria-label="自动唤醒上限" type="number" min={1} max={1000} value={draft ?? value}
    onChange={e => {
      const next = e.target.value
      setDraft(next)
      if (e.target.validity.valid && next) void save('budget', { wakeBudget: +next }).then(ok => {
        if (!ok) setDraft(undefined)
      })
    }}
    onBlur={e => {
      if (!e.target.value || !e.target.validity.valid) void save('budget', { wakeBudget: +e.target.value })
      setDraft(undefined)
    }}
    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
}

function Instance({ store, index, instance: i, primary, open, toggle, save, busy, errors }: Account & {
  instance: ConfigInstance, primary: boolean, open: boolean, toggle(): void, save: Save, busy: boolean, errors: Record<string, string>
}) {
  const harness = harnessName(i.harness)
  const tint = i.color || color({ harness: i.harness }, undefined, palette.橙)
  const [draft, setDraft] = useState<string>()
  const edit = (field: 'name' | 'color', value: string) => save(field + i.id, { instance: {
    id: i.id, harness: i.harness, configDir: i.configDir, name: draft ?? i.name, color: tint, [field]: value,
  } })
  const reason = i.threads ? '还有 ' + i.threads + ' 个线程在用这个实例，不能删除' : undefined
  return <div className="setting-row instance" aria-busy={busy}>
    <button className="instance-summary" aria-expanded={open} onClick={toggle}>
      <span className="swatch" style={{ background: tint }} />
      <span className="instance-label">
        <span>{i.name}</span>{i.name !== harness && <small>{harness}</small>}
        {primary && <span className="default-badge">默认</span>}
        {i.configDir && <small title={i.configDir}>{i.configDir}</small>}
      </span>
      <small>{i.threads} 个线程</small><ChevronDown size={14} />
    </button>
    {open && <div className="instance-edit">
      <Row label="名称" error={errors['name' + i.id]}>
        <input aria-label="名称" value={draft ?? i.name} onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === 'Enter') e.currentTarget.blur() }}
          onBlur={async () => {
            if (draft !== undefined && draft !== i.name) await edit('name', draft)
            setDraft(undefined)
          }} />
      </Row>
      <Row label="颜色" error={errors['color' + i.id]}>
        <Palette tint={tint} change={value => edit('color', value)} />
      </Row>
      <InstanceModels store={store} index={index} harness={i.harness} instance={i.id} configDir={i.configDir}
        defaults={i.defaults} disabledModels={i.disabledModels} firstLineTitle={i.firstLineTitle} titleModel={i.titleModel}
        error={errors['models' + i.id]}
        change={async patch => {
          await save('models' + i.id, { instance: {
            id: i.id, name: draft ?? i.name, harness: i.harness, configDir: i.configDir, color: tint, ...patch,
          } })
        }} />
      {!i.builtin && <div className="instance-actions">
        <span title={reason}><button className="danger" disabled={!!reason} title={reason}
          onClick={() => save('remove' + i.id, { remove: i.id })}>删除实例</button></span>
        {errors['remove' + i.id] && <small role="alert">{errors['remove' + i.id]}</small>}
      </div>}
    </div>}
  </div>
}

function Palette({ tint, change }: { tint: string, change(hex: string): void }) {
  const selected = Object.values(palette).indexOf(tint.toLowerCase())
  return <div className="palette" role="radiogroup" aria-label="颜色">
    {Object.entries(palette).map(([label, hex], i) =>
      <button type="button" key={hex} role="radio" aria-label={label} title={label} style={{ background: hex }}
        aria-checked={selected === i} tabIndex={Math.max(0, selected) === i ? 0 : -1}
        onClick={() => change(hex)}
        onKeyDown={e => {
          const group = e.currentTarget.parentElement!
          const cols = getComputedStyle(group).gridTemplateColumns.split(' ').length
          const step = cols < group.children.length ? cols : 1
          const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -step, ArrowDown: step }[e.key]
          if (!delta) return
          e.preventDefault()
          const n = group.children.length
          const next = group.children[(i + n + delta) % n] as HTMLButtonElement
          next.focus()
          next.click()
        }}>
        {selected === i && <Check size={14} />}
      </button>)}
  </div>
}

function AddInstance({ store, index, save, error, close }: Account & { save: Save, error: string, close(): void }) {
  const [harness, setHarness] = useState<keyof typeof harnessNames>('claude')
  const [name, setName] = useState('')
  const [configDir, setDir] = useState('')
  const [busy, setBusy] = useState(false)
  const [prefs, setPrefs] = useState<Preferences>({})
  return <form className="instance-add" onSubmit={async e => {
    e.preventDefault()
    setBusy(true)
    const ok = await save('add', { instance: { harness, name, configDir: configDir.trim(), color: color({ harness }), ...prefs } })
    setBusy(false)
    if (ok) close()
  }}>
    <Row label="类型"><Segments<keyof typeof harnessNames> options={harnessNames} label="类型" value={harness} change={h => { setHarness(h); setPrefs({}) }} /></Row>
    <Row label="名称"><input autoFocus aria-label="名称" value={name} onChange={e => setName(e.target.value)} /></Row>
    <Row label="配置目录" description="同时使用另一个账号时，填它的配置目录，也就是 CLAUDE_CONFIG_DIR 或 CODEX_HOME。留空则使用默认配置。">
      <input aria-label="配置目录" value={configDir} onChange={e => { setDir(e.target.value); setPrefs({ firstLineTitle: prefs.firstLineTitle }) }} />
    </Row>
    <InstanceModels store={store} index={index} harness={harness} configDir={configDir} {...prefs}
      change={patch => setPrefs(prev => ({ ...prev, ...patch }))} />
    <div className="instance-actions">
      <button className="primary" disabled={busy || !name.trim()}>添加</button>
      <button type="button" onClick={close}>取消</button>
      {error && <small role="alert">{error}</small>}
    </div>
  </form>
}
