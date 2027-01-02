import { useId, useRef, useState } from 'react'
import { ChevronDown, Columns2, GitFork, Map, MessageSquare, MessageSquarePlus, PanelLeftOpen, PictureInPicture2, Search, Workflow } from 'lucide-react'
import type { Summary } from '../../shared/messages'
import { color, harnessName, related, status, threadRef, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { threadModelLabel } from '../models'
import { StatusIcon } from '../StatusIcon'
import { dragThread } from '../strip/drag'
import { ThreadMenu, type MenuState } from '../ThreadMenu'
import './relations.css'

export function openThread(host: string, thread: string, newPane = false, target?: { seq?: number, request?: string }) {
  window.dispatchEvent(new CustomEvent('lumi-open', { detail: { host, thread, newPane, ...target } }))
}

interface Props { index: MachineIndex, thread: Summary, store: IndexStore }

function priority(t: Summary) {
  if (t.inbox?.length) return 3
  if (t.state === 'running' || t.state === 'starting') return 2
  if (t.archived) return 0
  return 1
}

function model(t: Summary) {
  return threadModelLabel(t, harnessName(t.harness))
}

function Connections({ thread, index, menu, close, store }: Props & {
  menu(value: MenuState): void, close(): void
}) {
  const { host, connection } = index
  const owner = index.threads.get(thread.parent || thread.sideOf || '')
  const source = index.threads.get(thread.forkedFrom || '')
  const links = related(index, thread.id)
  const [query, setQuery] = useState('')
  const [limits, setLimits] = useState<Record<string, number>>({})
  const needle = query.toLowerCase().trim()
  const filtered = links.filter(t => !needle || [t.name, t.id, model(t)].some(s => s.toLowerCase().includes(needle)))
  filtered.sort((a, b) => priority(b) - priority(a) || Date.parse(b.activity) - Date.parse(a.activity))
  const revision = (t: Summary) => t.forkedFrom === thread.id && t.forkMode === 'edit'
  const groups = [
    ['子会话', filtered.filter(t => t.parent === thread.id && !t.nativeAgent)],
    ['原生子代理', filtered.filter(t => t.nativeAgent)],
    ['分支', filtered.filter(t => t.forkedFrom === thread.id && !t.sideOf && !t.parent && !revision(t))],
    ['侧聊', filtered.filter(t => t.sideOf === thread.id)],
    ['修订版本', filtered.filter(revision)],
  ] as const
  const online = connection.state === 'online'
  function link(t: Summary, role?: string) {
    const current = online ? status(t, Date.now()) : { text: '状态未知', icon: '' }
    const label = t.name || t.id
    const detail = [role, model(t)].filter(Boolean).join(' · ')
    const accent = color(t, index.status)
    function preview() {
      close()
      window.dispatchEvent(new CustomEvent('lumi-float', { detail: threadRef(index, t) }))
    }
    function navigate(beside: boolean) {
      close()
      openThread(host, t.id, beside, t.id === thread.forkedFrom ? { seq: thread.forkSeq ?? 0 } : undefined)
    }
    return <div className="relation" key={t.id} data-link={t.id}>
      <button className="relation-link" title={label + '\n' + detail} draggable
        onContextMenu={e => {
          e.preventDefault()
          close()
          menu({ thread: t, index, x: e.clientX, y: e.clientY })
        }}
        onDragStart={e => {
          e.stopPropagation()
          dragThread(e.dataTransfer, store, host, t.id, label, accent)
        }}
        onDragEnd={close}
        onClick={e => e.shiftKey ? preview() : navigate(e.ctrlKey || e.metaKey)}
        onAuxClick={e => { if (e.button === 1) navigate(true) }}>
        <span className="mark"><StatusIcon icon={current.icon} rest={<MessageSquare size={13} />} /></span>
        <span className="relation-name">{label}<small>{detail}</small></span>
        <small data-icon={current.icon}>{t.archived ? '已搞定' : current.text}</small>
      </button>
      <button className="relation-preview" aria-label={'画中画 ' + label} title="画中画 · Shift + 点击"
        onClick={preview}><PictureInPicture2 size={14} /></button>
      <button className="relation-beside" aria-label={'并排打开 ' + label} title="并排打开"
        onClick={() => navigate(true)}><Columns2 size={14} /></button>
    </div>
  }
  return <>
    <div className="relations-top">
      <span>会话关系</span>
      <button aria-label="Agent 地图" title="Agent 地图" onClick={() => {
        close()
        window.dispatchEvent(new CustomEvent('lumi-map', { detail: { host, machine: connection.machine?.id, thread: thread.id } }))
      }}><Map size={14} />地图</button>
      {!thread.nativeAgent && <>
        <button title="从上个完整回合分叉" disabled={!online || !thread.canFork}
          onClick={() => { close(); void store.fork(threadRef(index, thread)) }}><GitFork size={14} />分叉</button>
        <button disabled={!online} onClick={() => {
          close()
          void store.fork(threadRef(index, thread), undefined, 'side')
        }}><MessageSquarePlus size={14} />新建侧聊</button>
      </>}
    </div>
    {thread.sideOf && <button className="relation-promote" disabled={!online} onClick={() => {
      close()
      store.send({ ...threadRef(index, thread), op: 'thread.promote' })
    }}><PanelLeftOpen size={14} />转为独立会话</button>}
    {links.length > 8 && <label className="relation-search">
      <Search size={14} /><input type="search" placeholder="筛选关联会话" value={query}
        onChange={e => { setQuery(e.target.value); setLimits({}) }} />
    </label>}
    <div className="relation-list">
      {owner && !needle && link(owner, thread.parent ? '父会话' : '主会话')}
      {source && source !== owner && !needle && link(source,
        thread.forkMode === 'edit' ? '编辑前' : '来源')}
      {groups.map(([category, items]) => {
        if (!items.length) return null
        const n = limits[category] ?? 5
        return <section key={category}>
          <div className="relation-section">{category}<span>{items.length}</span></div>
          {items.slice(0, n).map(t => link(t))}
          {items.length > n && <button className="relation-more"
            onClick={() => setLimits({ ...limits, [category]: n + 20 })}>
            <ChevronDown size={14} />再显示 {Math.min(20, items.length - n)} 个
          </button>}
        </section>
      })}
      {!filtered.length && ((!source && !owner) || needle) && <div className="relation-empty">
        {needle ? '没有匹配的会话' : '暂无关联会话'}
      </div>}
    </div>
  </>
}

export function Relations(props: Props) {
  const { thread, index, store } = props
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState<MenuState>()
  const links = related(index, thread.id)
  const attention = index.connection.state === 'online' && links.some(t => t.inbox?.length)
  const owner = thread.parent || thread.sideOf
  const count = links.length + Number(!!owner) + Number(!!thread.forkedFrom && thread.forkedFrom !== owner)
  return <>
    <button className="relations-button" aria-label="会话关系" title={count ? '会话关系 · ' + count : '会话关系'}
      aria-description={count ? count + ' 个关联会话' : undefined}
      data-attention={attention || undefined} popoverTarget={id} aria-expanded={open}>
      <Workflow size={15} />{count > 0 && <span>{count}</span>}
    </button>
    <div popover="auto" id={id} ref={panel} className="relations" role="dialog" aria-label="会话关系"
      onBeforeToggle={e => setOpen(e.newState === 'open')}>
      {open && <Connections {...props} menu={setMenu} close={() => panel.current?.hidePopover()} />}
    </div>
    {menu && <ThreadMenu menu={menu} store={store} dismiss={() => setMenu(undefined)} />}
  </>
}
