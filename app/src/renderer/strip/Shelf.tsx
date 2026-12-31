import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { Bell, CircleAlert, LoaderCircle, PanelBottomClose, PencilLine, PictureInPicture2, X } from 'lucide-react'
import { identity } from '../../shared/library'
import { color, status, type MachineIndex, type ThreadRef } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { dragThread, dropped } from './drag'
import { anchorKey, key, same, type Layout, type Stowed } from './layout'
import { Progress } from './Progress'
import './shelf.css'

export const StowAction = createContext<(item: ThreadRef, picture?: boolean) => void>(() => {})

export function StowButton({ item }: { item: ThreadRef }) {
  const collect = useContext(StowAction)
  return <button className="pane-stow" title="收纳到底部 · Shift + 点击转为画中画" aria-label="收纳窗格"
    onMouseDown={e => e.preventDefault()} onClick={e => collect(item, e.shiftKey)}><PanelBottomClose size={15} /></button>
}

type Item = Pick<Stowed, 'host' | 'machine' | 'thread'>

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  layout: Layout
  dismiss(item: Stowed): void
  activate(item: Item, newPane: boolean): void
}

export function Shelf({ store, machines, layout, dismiss, activate }: Props) {
  const collect = useContext(StowAction)
  const library = useSyncExternalStore(store.library.subscribe, store.library.getSnapshot)
  const [preview, setPreview] = useState<Item>()
  const index = preview && machines.find(m => m.host === preview.host && m.connection.machine?.id === preview.machine)
  const thread = preview && index?.threads.get(preview.thread)
  const shelf = useRef<HTMLDivElement>(null)
  const items = layout.stowed
  const previous = useRef(items)
  useLayoutEffect(() => {
    const known = new Set(previous.current?.map(anchorKey))
    const added = items?.findIndex(p => !known.has(anchorKey(p))) ?? -1
    previous.current = items
    if (added >= 0) shelf.current?.children[added]?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [items])

  function toggle(item: Item, force = false) {
    const current = store.getSnapshot().find(m => m.host === item.host)
    const machine = current?.connection.machine?.id
    if (!machine || item.machine && machine !== item.machine || !current?.threads.has(item.thread)) return
    const next = { host: item.host, thread: item.thread, machine }
    setPreview(old => !force && old && same(old, next) ? undefined : next)
  }
  useEffect(() => {
    const show = (event: Event) => {
      const item = (event as CustomEvent<Item & { force?: boolean }>).detail
      toggle(item, item.force)
    }
    const opened = (event: Event) => {
      const item = (event as CustomEvent<Item>).detail
      setPreview(old => old && same(old, item) ? undefined : old)
    }
    window.addEventListener('lumi-preview', show)
    window.addEventListener('lumi-open', opened)
    return () => {
      window.removeEventListener('lumi-preview', show)
      window.removeEventListener('lumi-open', opened)
    }
  }, [store])
  useEffect(() => {
    if (preview && !index) setPreview(undefined)
  }, [preview, index])

  return <>
    <div className="stow-target" aria-hidden="true" onDragOver={e => e.preventDefault()} onDrop={e => {
      e.preventDefault()
      const item = dropped(e.dataTransfer, store)
      if (item) collect(item)
    }}><PanelBottomClose size={15} />收纳到底部</div>
    {!!items?.length && <div className="shelf" ref={shelf} role="group" aria-label="已收纳的窗格"
      onWheel={e => {
        if (!e.ctrlKey && !e.deltaX && !e.shiftKey) e.currentTarget.scrollLeft += e.deltaY
      }}>
      {items.map(item => {
        const { host, thread: id } = item
        const owner = machines.find(m => m.host === host)!
        const summary = owner.threads.get(id)
        const accent = color(summary, owner.status)
        const name = summary?.name || id
        const threadKey = identity(owner, id)
        const draft = library.threadDrafts.has(threadKey)
        const unread = !!summary?.replyAt && library.read.get(threadKey) !== summary.replyAt
        const current = summary && owner.connection.state === 'online'
          ? status(summary, Date.now(), unread) : { icon: '', text: '状态未知' }
        const active = preview && same(preview, item)
        const label = [name, host || '本机', draft && '有未发送的草稿', current.text].filter(Boolean).join(' · ')
        const running = current.icon === 'running' || current.icon === 'starting'
        return <div key={key(item)} className="shelf-item" data-host={host} data-thread={id}
          data-icon={current.icon} data-preview={active || undefined} style={{ '--accent': accent } as CSSProperties}>
          <button className="shelf-restore" title={label} aria-label={'还原 ' + name} aria-description={current.text}
            draggable={!!summary} onDragStart={e => dragThread(e.dataTransfer, store, host, id, name, accent)}
            onClick={e => e.shiftKey ? toggle(item) : activate(item, e.ctrlKey || e.metaKey)}>
            {running ? <LoaderCircle size={13} /> : current.icon === 'attention' ? <Bell size={13} />
              : current.icon === 'error' ? <CircleAlert size={13} /> : <span className="dot" />}
            <bdi>{name}</bdi>
            {draft && <PencilLine className="draft-flag" aria-label="有未发送的草稿" size={13} />}
            {current.icon === 'attention' && <small>{current.text}</small>}
          </button>
          <button className="shelf-preview" aria-pressed={!!active} aria-label={'预览 ' + name}
            title={active ? '关闭预览' : '浮窗预览'} disabled={!summary} onClick={() => toggle(item)}>
            <PictureInPicture2 size={14} />
          </button>
          <button className="shelf-close" title="关闭窗格" aria-label={'关闭 ' + name}
            onClick={() => {
              if (active) setPreview(undefined)
              dismiss(item)
            }}><X size={13} /></button>
        </div>
      })}
    </div>}
    {preview && index && thread && <Progress store={store} index={index} thread={thread}
      draft={library.threadDrafts.has(identity(index, thread.id))}
      close={() => setPreview(undefined)} open={beside => activate(preview, beside)} />}
  </>
}
