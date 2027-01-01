import { emptyLibrary, type Library, type ProjectRef } from '../../shared/library'

// A cross-machine group belongs to this desktop. Keep its layout in this
// profile even when the local or a remote daemon is unavailable.
export async function openLibrary() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('lumi-library', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('library')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const state = await new Promise<Library>((resolve, reject) => {
    const tx = db.transaction('library')
    const table = tx.objectStore('library')
    const layout = table.get('layout')
    const placements = table.get('placements')
    const read = table.get('read')
    tx.oncomplete = () => resolve({ ...emptyLibrary(), ...layout.result, read: read.result ?? new Map(), placements: placements.result ?? new Map() })
    tx.onabort = () => reject(tx.error)
  })
  return libraryStore(state, db)
}

export function libraryStore(initial = emptyLibrary(), db?: IDBDatabase) {
  let state = initial
  const listeners = new Set<() => void>()
  let pending: Promise<boolean> | undefined
  let committed = initial
  let saving = false
  const fail = () => window.dispatchEvent(new CustomEvent('lumi-error', {
    detail: '侧栏布局未能保存到此设备',
  }))
  function save(next: Library) {
    if (next === state) return
    state = next
    listeners.forEach(fn => fn())
    if (!db) return void fail()
    // Coalesce rapid changes behind one committed snapshot. In particular
    // an undo may restore the same Map while the previous update is in flight.
    if (saving) return
    saving = true
    pending = (async () => {
      while (state !== committed) {
        const snapshot = state
        const success = await new Promise<boolean>(resolve => {
          try {
            const tx = db.transaction('library', 'readwrite', { durability: 'strict' })
            const table = tx.objectStore('library')
            const { placements, read, ...layout } = snapshot
            if (placements !== committed.placements) table.put(placements, 'placements')
            if (read !== committed.read) table.put(read, 'read')
            table.put(layout, 'layout')
            tx.oncomplete = () => resolve(true)
            tx.onabort = () => resolve(false)
          } catch { resolve(false) }
        })
        if (success) committed = snapshot
        else if (state === snapshot) break
      }
      saving = false
      return state === committed
    })()
    pending.then(ok => { if (!ok) fail() })
  }
  return {
    getSnapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    draft(owner: { project?: ProjectRef, thread?: string, machine: string }, present: boolean) {
      const { project, thread, machine } = owner
      if (thread) {
        const key = machine + '/' + thread
        if (state.threadDrafts.has(key) === present) return
        const threadDrafts = new Set(state.threadDrafts)
        if (present) threadDrafts.add(key)
        else threadDrafts.delete(key)
        save({ ...state, threadDrafts })
      }
      if (!project) return
      if (state.drafts.has(project.id) === present) return
      const drafts = new Map(state.drafts)
      if (present) drafts.set(project.id, project)
      else drafts.delete(project.id)
      save({ ...state, drafts })
    },
    // An empty time makes the latest reply unread again.
    markRead(items: Iterable<readonly [key: string, at: string]>) {
      const read = new Map(state.read)
      let changed = false
      for (const [key, at] of items) {
        if (read.get(key) === at) continue
        read.set(key, at)
        changed = true
      }
      if (changed) save({ ...state, read })
    },
    update(change: (current: Library) => Library) { save(change(state)) },
    async flush() {
      let last
      do { last = pending; await last } while (pending !== last)
      if (last && !await last) return '侧栏布局未能保存到此设备。'
    },
  }
}

export type LibraryStore = ReturnType<typeof libraryStore>
