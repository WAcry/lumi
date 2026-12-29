import { useEffect, useRef, useState } from 'react'
import type { Row } from '../shared/sidebar'
import type { IndexStore } from './indexStore'

export interface MenuState { row: Row, x: number, y: number }

interface Props {
  menu: MenuState
  store: IndexStore
  dismiss(): void
}

export function ThreadMenu({ menu, store, dismiss }: Props) {
  const [rename, setRename] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const t = menu.row.thread!
  const { host, connection } = menu.row.index!
  const offline = connection.state !== 'online'
  const thread = t.id
  function pin() {
    let order = 0
    if (!t.pinned) {
      for (const index of store.getSnapshot()) {
        for (const other of index.threads.values()) {
          if (other.pinned) order = Math.max(order, (other.order ?? 0) + 1)
        }
      }
    }
    store.send({ host, thread, op: 'thread.pin', pinned: !t.pinned, order })
  }
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="menu" onClose={dismiss}
    style={{ left: Math.min(menu.x, innerWidth - 210), top: Math.min(menu.y, innerHeight - 220) }}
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
      <button disabled={offline || t.pinned === undefined} onClick={pin}>
        {t.pinned ? '取消置顶' : '置顶'}
      </button>
      <button className="rename" disabled={offline || t.pinned === undefined}
        onClick={() => setRename(true)}>改名</button>
      <button disabled={offline || t.state === 'stopped'}
        onClick={() => store.send({ host, thread, op: 'thread.stop' })}>停止</button>
      {t.harness === 'claude' && <button disabled>在终端打开</button>}
      <button onClick={() => void navigator.clipboard.writeText(thread)}>复制 ID</button>
      <button disabled={offline || t.archived === undefined}
        onClick={() => store.send({ host, thread, op: 'thread.archive', archived: !t.archived })}>
        {t.archived ? '取消归档' : '归档'}
      </button>
    </div>}
  </dialog>
}
