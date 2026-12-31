import { useEffect, useRef, useState } from 'react'
import type { MachineIndex } from '../shared/sidebar'
import type { Summary } from '../shared/messages'
import type { IndexStore } from './indexStore'

export interface MenuState { index: Pick<MachineIndex, 'host' | 'connection'>, thread: Summary, x: number, y: number }

interface Props {
  menu: MenuState
  store: IndexStore
  dismiss(): void
}

export function ThreadMenu({ menu, store, dismiss }: Props) {
  const [rename, setRename] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const t = menu.thread
  const { host, connection } = menu.index
  const offline = connection.state !== 'online'
  const thread = t.id
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="menu" onClose={dismiss}
    style={{ left: Math.min(menu.x, innerWidth - 210), top: Math.min(menu.y, innerHeight - 260) }}
    onPointerDown={e => { if (e.target === dialog.current) dialog.current.close() }}>
    {rename ? <form method="dialog" onSubmit={e => {
      const name = String(new FormData(e.currentTarget).get('name')).trim()
      if (name) store.send({ host, thread, op: 'thread.rename', name })
    }}>
      <input name="name" aria-label="线程名" defaultValue={t.name} maxLength={100}
        autoFocus onFocus={e => e.target.select()} />
    </form> : <div onClick={e => {
      if ((e.target as HTMLElement).matches('button:not(.rename)')) dialog.current?.close()
    }}>
      <button disabled={offline} onClick={() => store.pin(host, thread, !t.pinned)}>
        {t.pinned ? '取消置顶' : '置顶'}
      </button>
      <button className="rename" disabled={offline}
        onClick={() => setRename(true)}>改名</button>
      {t.sideOf && <button disabled={offline}
        onClick={() => store.send({ host, thread, op: 'thread.promote' })}>转为独立会话</button>}
      {!t.nativeAgent && <button disabled={offline}
        onClick={() => void store.fork(host, thread, undefined, 'side')}>新建侧聊</button>}
      <button disabled={offline || !t.canFork}
        onClick={() => void store.fork(host, thread)}>从上个完整回合分叉</button>
      <button disabled={offline || t.nativeAgent || t.state === 'stopped'}
        onClick={() => store.send({ host, thread, op: 'thread.stop' })}>停止</button>
      <button onClick={() => void navigator.clipboard.writeText(thread)}>复制 ID</button>
      <button disabled={offline}
        onClick={() => store.send({ host, thread, op: 'thread.archive', archived: !t.archived })}>
        {t.archived ? '取消归档' : '归档'}
      </button>
    </div>}
  </dialog>
}
