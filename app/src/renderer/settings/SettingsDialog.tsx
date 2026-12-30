import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight, Info, Keyboard, Monitor, Palette, Plus, X } from 'lucide-react'
import type { MachineIndex } from '../../shared/sidebar'
import { actionKey, formatKey, shortcuts, editorShortcuts } from '../../shared/shortcuts'
import type { IndexStore } from '../indexStore'
import { machineName } from '../commands/search'
import { Row, Segments, useActions } from './controls'
import { MachineSettings } from './MachineSettings'
import './settings.css'

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  mac: boolean
  open: boolean
  close(): void
}

export function SettingsDialog({ store, machines, mac, open, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [section, select] = useState('appearance')
  const nav = [
    { id: 'appearance', icon: Palette, label: '外观' },
    { id: 'machines', icon: Monitor, label: '机器' },
    ...machines.map(m => ({ id: 'host:' + m.host, icon: null, label: machineName(m) })),
    { id: 'shortcuts', icon: Keyboard, label: '快捷键' },
    { id: 'about', icon: Info, label: '关于' },
  ]
  const active = nav.find(item => item.id === section) ?? nav[1]
  const machine = machines.find(m => active.id === 'host:' + m.host)
  useLayoutEffect(() => {
    const el = dialog.current!
    if (!open) return el.close()
    el.showModal()
    el.querySelector<HTMLButtonElement>('nav [aria-current]')?.focus()
  }, [open])
  return <dialog ref={dialog} className="settings" aria-label="设置"
    onCancel={e => { e.preventDefault(); close() }}
    onPointerDown={e => { if (e.target === dialog.current) close() }}>
    {open && <>
      <nav aria-label="设置">
        {nav.map(({ id, label, icon: Icon }, i) => <button key={id}
          aria-current={active.id === id || undefined} tabIndex={active.id === id ? 0 : -1}
          onClick={() => select(id)} onKeyDown={e => {
            if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return
            e.preventDefault()
            const next = (i + (e.key === 'ArrowUp' ? -1 : 1) + nav.length) % nav.length
            select(nav[next].id)
            const button = e.currentTarget.parentElement!.children[next] as HTMLButtonElement
            button.focus()
          }}>
          {Icon && <Icon />}<span>{label}</span>
        </button>)}
      </nav>
      <div className="settings-content" key={active.id}>
        <h2 data-machine={machine ? true : undefined}>{machine?.connection.machine?.name || active.label}</h2>
        {active.id === 'appearance' && <Appearance store={store} />}
        {active.id === 'machines' && <Machines machines={machines} store={store} select={select} />}
        {machine && <MachineSettings store={store} index={machine} status={state(machine, store.info.version)} />}
        {active.id === 'shortcuts' && <Shortcuts mac={mac} />}
        {active.id === 'about' && <About store={store} machines={machines} />}
      </div>
      <button className="settings-close" aria-label="关闭" onClick={close}><X /></button>
    </>}
  </dialog>
}

function Appearance({ store }: Pick<Props, 'store'>) {
  const { errors, run } = useActions()
  return <div className="settings-card">
    <Row label="主题" error={errors.theme}>
      <Segments label="主题" options={{ system: '跟随系统', light: '浅色', dark: '深色' }} value={store.getPreferences().theme}
        change={theme => run('theme', () => store.change({ theme }))} />
    </Row>
    <Row label="密度" description="调整行高、间距和正文字号，宽度和布局不变。" error={errors.density}>
      <Segments label="密度" options={{ compact: '紧凑', default: '默认', comfortable: '宽松' }} value={store.getPreferences().density}
        change={density => run('density', () => store.change({ density }))} />
    </Row>
  </div>
}

function state({ connection, host, status }: MachineIndex, version: string) {
  if (connection.state === 'connecting') return '连接中…'
  if (connection.state !== 'online') {
    return host && /lumid[^\n]*(?:not found|no such file|does not exist)/i.test(connection.error ?? '') ? '未安装 Lumi' : '离线'
  }
  if (host && status?.version && status.version.localeCompare(version, 'en', { numeric: true }) < 0) return 'Lumi 版本较旧'
  return '在线'
}

function Machines({ machines, store, select }: Pick<Props, 'machines' | 'store'> & { select(id: string): void }) {
  const { errors, run } = useActions()
  const [host, setHost] = useState('')
  return <>
    <p>线程运行在它所在的机器上，每台机器各有一个 lumid。远程机器通过 SSH 连接。</p>
    <div className="settings-card">
      {machines.map(m => <MachineRow key={m.host} machine={m} store={store} open={() => select('host:' + m.host)} />)}
    </div>
    <form className="settings-card" onSubmit={async e => {
      e.preventDefault()
      if (await run('host', () => store.change({ add: host.trim() }))) setHost('')
    }}>
      <div className="setting-row">
        <label htmlFor="ssh-host">添加远程机器</label>
        <div className="setting-line add-machine">
          <input id="ssh-host" value={host} onChange={e => setHost(e.target.value)}
            placeholder="SSH 主机，例如 devbox 或 me@example.com" />
          <button className="primary"><Plus size={14} />添加</button>
        </div>
        <small>端口、密钥和跳板机请写在 ~/.ssh/config 里，这里填主机别名即可。</small>
        {errors.host && <small role="alert">{errors.host}</small>}
      </div>
    </form>
  </>
}

function MachineRow({ store, machine, open }: Pick<Props, 'store'> & { machine: MachineIndex, open(): void }) {
  const { errors, run } = useActions()
  const [confirm, setConfirm] = useState(false)
  const [installing, setInstalling] = useState(false)
  const { host, connection } = machine
  const status = state(machine, store.info.version)
  const install = status === '未安装 Lumi' ? '安装 Lumi' : status === 'Lumi 版本较旧' ? '更新 Lumi' : ''
  return <div className="setting-row">
    <div className="setting-line">
      <button className="machine-name flat" onClick={open}>
        <span className="dot" data-state={connection.state} />
        <span>{machineName(machine)}{host ? <small>{host}</small> : <small className="local-host">{connection.machine?.name}</small>}</span>
        <ChevronRight size={14} />
      </button>
      <small>{status}</small>
      {host && <>
        {(install || installing) && <button disabled={installing} onClick={async () => {
          setInstalling(true)
          await run('install', () => store.bridge.install(host))
          setInstalling(false)
        }}>{installing ? '正在安装…' : install}</button>}
        {!confirm && <button className="danger flat" disabled={installing} onClick={() => setConfirm(true)}>移除</button>}
      </>}
    </div>
    {confirm && <div className="setting-line confirm">
      <small>移除后不再连接这台机器，远程机器上的线程和数据不受影响。</small>
      <button className="danger" onClick={() => run('remove', () => store.change({ remove: host }))}>移除</button>
      <button onClick={() => setConfirm(false)}>取消</button>
    </div>}
    {errors.remove && <small role="alert">{errors.remove}</small>}
    {errors.install && <small role="alert">安装失败：{errors.install}</small>}
    {host && status === '离线' && connection.error && <small role="alert">无法连接：{connection.error}</small>}
  </div>
}

function Shortcuts({ mac }: Pick<Props, 'mac'>) {
  const input = [...shortcuts.输入框, ...editorShortcuts(mac, navigator.platform.startsWith('Linux'))]
  return Object.entries({ ...shortcuts, 输入框: input }).map(([title, rows]) => <section key={title}>
    <h3>{title}</h3>
    <div className="settings-card">
      {rows.map(([name, ...keys]) => <Row key={name} label={name}>
        <div className="shortcut-keys">{(keys.length ? keys.map(key => formatKey(key, mac)) : [actionKey(name, mac)]).map(key => <kbd key={key}>{key}</kbd>)}</div>
      </Row>)}
    </div>
  </section>)
}

function About({ store, machines }: Pick<Props, 'store' | 'machines'>) {
  const { info, bridge } = store
  const { errors, run } = useActions()
  return <>
    <h3>Lumi {info.version}</h3>
    <div className="settings-card">
      {machines.map(m => <Row key={m.host} label={machineName(m) + ' · lumid ' + (m.status?.version ?? '—')} />)}
    </div>
    <div className="settings-card">
      <Row label="日志" description={info.log} error={errors.log}>
        <button onClick={() => run('log', () => navigator.clipboard.writeText(info.log))}>复制</button>
      </Row>
      <Row label="数据目录" description={info.home} error={errors.home}>
        <button onClick={() => run('home', bridge.openHome)}>打开</button>
      </Row>
    </div>
    <button className="flat github" onClick={() => bridge.open('https://github.com/WAcry/lumi')}>github.com/WAcry/lumi</button>
  </>
}
