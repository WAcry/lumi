import type { PendingWrite } from './drafts'

export interface DraftJournal {
  restore(): PendingWrite[]
  update(key: string, draft?: PendingWrite): void
  flush(): Promise<void>
}

// Persist only unacknowledged snapshots. IndexedDB serializes these
// transactions in creation order and keeps them outside the Web Storage
// quota. No image bytes are copied here.
export async function openJournal(): Promise<DraftJournal> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('lumi-drafts', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('drafts')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  const entries = await new Promise<PendingWrite[]>((resolve, reject) => {
    const read = db.transaction('drafts').objectStore('drafts').getAll()
    read.onsuccess = () => resolve(read.result)
    read.onerror = () => reject(read.error)
  })
  const failed = new Set<string>()
  let latest: Promise<void> | undefined
  return {
    restore: () => entries.splice(0),
    update(key, draft) {
      try {
        const tx = db.transaction('drafts', 'readwrite', { durability: 'strict' })
        const records = tx.objectStore('drafts')
        if (draft) records.put(draft, key)
        else records.delete(key)
        latest = new Promise<void>(resolve => {
          tx.oncomplete = () => { failed.delete(key); resolve() }
          tx.onabort = () => { failed.add(key); resolve() }
        })
      } catch {
        failed.add(key)
      }
    },
    async flush() {
      let transaction
      do {
        transaction = latest
        await transaction
      } while (transaction !== latest)
      if (failed.size) throw new Error('未能将草稿写入本机')
    },
  }
}
