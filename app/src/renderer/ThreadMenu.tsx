import { useLayoutEffect, useRef, useState } from 'react'
import { Check, Clock3, Columns2, Copy, FolderInput, GitFork, ListChecks, MailCheck, MailOpen, Maximize2, MessageSquare, MessageSquarePlus,
  PanelBottomClose, Pencil, PictureInPicture2, Pin, PinOff, Square, Undo2, Workflow } from 'lucide-react'
import { identity } from '../shared/library'
import { threadRef, type MachineIndex } from '../shared/sidebar'
import type { Summary } from '../shared/messages'
import { canSnooze, localDateTime, reminderOptions, snoozed } from '../shared/reminders'
import type { IndexStore } from './indexStore'

export interface MenuState {
  index: Pick<MachineIndex, 'host' | 'connection'>
  thread: Summary
  x: number
  y: number
  snooze?: boolean
  rowKey?: string
  beside?(): void
  // Where else this conversation can go from its current place.
  place?: { float?(): void, dock?(): void, stow(): void }
  // Opened on the map itself.
  map?: boolean
  organize?(): void
  select?(): void
}

interface Props {
  menu: MenuState
  store: IndexStore
  dismiss(): void
}

function CustomTime({ until, save }: { until?: string, save(until: string): void }) {
  const [error, setError] = useState(false)
  const now = Date.now()
  const previous = Date.parse(until ?? '')
  const initial = new Date(previous > now ? previous : now + 3600_000)
  return <form className="custom-reminder" onSubmit={e => {
    e.preventDefault()
    const value = String(new FormData(e.currentTarget).get('when'))
    const date = new Date(value)
    // Also reject a clock time that doesn't exist on the local DST jump.
    if (!(date.getTime() > Date.now()) || localDateTime(date) !== value) return setError(true)
    save(date.toISOString())
  }}>
    <label>提醒时间
      <input autoFocus required type="datetime-local" name="when" aria-invalid={error}
        defaultValue={localDateTime(initial)} onChange={() => setError(false)} />
    </label>
    {error && <span role="alert">请选择有效的未来时间</span>}
    <button type="submit">设置提醒</button>
  </form>
}

export function ThreadMenu({ menu, store, dismiss }: Props) {
  const [page, setPage] = useState<'menu' | 'rename' | 'snooze' | 'custom'>(menu.snooze ? 'snooze' : 'menu')
  const dialog = useRef<HTMLDialogElement>(null)
  const t = menu.thread
  const { host, connection } = menu.index
  const offline = connection.state !== 'online'
  const thread = t.id
  const target = threadRef(menu.index, t)
  const later = snoozed(t, Date.now())
  const key = identity(menu.index, thread)
  const unread = !!t.replyAt && store.library.getSnapshot().read.get(key) !== t.replyAt
  useLayoutEffect(() => {
    const panel = dialog.current!
    if (!panel.open) panel.showModal()
    function fit() {
      panel.style.left = Math.max(6, Math.min(menu.x, innerWidth - panel.offsetWidth - 6)) + 'px'
      const top = (document.querySelector('.drag-region')?.clientHeight ?? 0) + 5
      panel.style.top = Math.max(top, Math.min(menu.y, innerHeight - panel.offsetHeight - 6)) + 'px'
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(panel)
    window.addEventListener('resize', fit)
    panel.querySelector<HTMLElement>('input,button:enabled')?.focus({ preventScroll: true })
    return () => { observer.disconnect(); window.removeEventListener('resize', fit) }
  }, [menu, page])

  function choose(until: string) {
    store.send({ ...target, op: 'thread.snooze', until })
    dialog.current?.close()
  }

  return <dialog ref={dialog} className="menu" data-page={page}
    aria-label={page === 'snooze' || page === 'custom' ? '稍后处理' : '会话操作'} onClose={dismiss}
    onPointerDown={e => { if (e.target === dialog.current) dialog.current.close() }}
    onKeyDown={e => {
      if (page === 'custom' || page === 'rename' || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
      e.preventDefault()
      const buttons = Array.from(e.currentTarget.querySelectorAll('button:enabled')) as HTMLButtonElement[]
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const offset = e.key === 'ArrowDown' ? 1 : -1
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : (i + offset + buttons.length) % buttons.length
      buttons[next]?.focus()
    }}>
    {page === 'rename' && <form method="dialog" onSubmit={e => {
      const name = String(new FormData(e.currentTarget).get('name')).trim()
      if (name) store.send({ host, machine: target.machine, thread, op: 'thread.rename', name })
    }}>
      <input name="name" aria-label="会话名" defaultValue={t.name} maxLength={100}
        autoFocus onFocus={e => e.target.select()} />
    </form>}
    {page === 'custom' && <CustomTime until={t.snoozedUntil} save={choose} />}
    {page === 'snooze' && <div className="reminder-options">
      {later && <><button onClick={() => choose('')}>取消稍后处理</button><hr /></>}
      {reminderOptions(Date.now()).map(({ label, detail, until }) =>
        <button key={label} onClick={() => choose(until)}>{label}<span>{detail}</span></button>)}
      <button onClick={() => choose('forever')}>无限期</button>
      <hr />
      <button onClick={() => setPage('custom')}>自定义…</button>
    </div>}
    {page === 'menu' && <div onClick={e => {
      if ((e.target as Element).closest('button:not([aria-haspopup])')) dialog.current?.close()
    }}>
      {menu.beside && <button onClick={menu.beside}>在右侧打开<Columns2 size={14} /></button>}
      {menu.place?.dock
        ? <button onClick={menu.place.dock}>放回窗格<Maximize2 size={14} /></button>
        : <button onClick={menu.place?.float ?? (() => window.dispatchEvent(new CustomEvent('lumi-float', { detail: target })))}>
          画中画<PictureInPicture2 size={14} />
        </button>}
      {menu.place && <button onClick={menu.place.stow}>收纳到底部<PanelBottomClose size={14} /></button>}
      {!menu.map && <button onClick={() => window.dispatchEvent(new CustomEvent('lumi-map', { detail: target }))}>
        Agent 地图<Workflow size={14} />
      </button>}
      <hr />
      <button disabled={offline} onClick={() => store.pin(target, !t.pinned)}>
        {t.pinned ? <>取消置顶<PinOff size={14} /></> : <>置顶<Pin size={14} /></>}
      </button>
      {menu.organize && <button onClick={menu.organize}>移到任务组<FolderInput size={14} /></button>}
      <button aria-haspopup="dialog" disabled={offline} onClick={() => setPage('rename')}>改名<Pencil size={14} /></button>
      {t.replyAt && <button onClick={() => store.library.markRead([[key, unread ? t.replyAt! : '']])}>
        {unread ? <>标为已读<MailOpen size={14} /></> : <>标为未读<MailCheck size={14} /></>}
      </button>}
      {menu.select && <button onClick={menu.select}>多选整理<ListChecks size={14} /></button>}
      <button onClick={() => void navigator.clipboard.writeText(thread)}>复制 ID<Copy size={14} /></button>
      <hr />
      {!t.nativeAgent && <button disabled={offline}
        onClick={() => void store.fork(target, undefined, 'side')}>新建侧聊<MessageSquarePlus size={14} /></button>}
      {t.sideOf && <button disabled={offline}
        onClick={() => store.send({ ...target, op: 'thread.promote' })}>转为独立会话<MessageSquare size={14} /></button>}
      <button disabled={offline || !t.canFork}
        onClick={() => void store.fork(target)}>从上个完整回合分叉<GitFork size={14} /></button>
      <button disabled={offline || t.nativeAgent || t.state === 'stopped'}
        onClick={() => store.send({ host, machine: target.machine, thread, op: 'thread.stop' })}>停止<Square size={13} /></button>
      <hr />
      {!t.archived && <button disabled={offline || !canSnooze(t)} aria-haspopup="dialog"
        title={!canSnooze(t) ? '请先处理审批' : undefined} onClick={() => setPage('snooze')}>
        {later ? '调整提醒' : '稍后处理'}<Clock3 size={14} />
      </button>}
      <button disabled={offline} title={t.archived ? '恢复到会话列表' : '在 Lumi 中归档'}
        onClick={() => store.archive(target, !t.archived)}>
        {t.archived ? <>恢复<Undo2 size={14} /></> : <>搞定<Check size={14} /></>}
      </button>
    </div>}
  </dialog>
}
