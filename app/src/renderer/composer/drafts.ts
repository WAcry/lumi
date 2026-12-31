import type { Settings } from '../../shared/messages'
import type { Bridge } from '../bridge'
import type { ImagePart, Part } from './parts'

export interface Destination {
  host: string
  cwd: string
  instance: string
  settings: Settings
}
interface Draft extends Destination { parts: Part[] }
interface Saved { version: string, parts: Part[] }

const draftKey = 'composer.new'

// Only one write at a time. New edits replace the queued snapshot. If a
// machine is offline, retain the latest value for the next connection.
function writer<T>(save: (value: T) => Promise<unknown>, changed: () => void, failed: () => void) {
  let queued: T | undefined
  let writing = false
  async function drain() {
    if (writing || queued === undefined) return
    const value = queued
    queued = undefined
    writing = true
    changed()
    let retry = false
    try {
      await save(value)
    } catch {
      if (queued === undefined) {
        queued = value
        retry = true
        failed()
      }
    } finally {
      writing = false
      if (!retry && queued !== undefined) void drain()
      else changed()
    }
  }
  return {
    set(value: T) { queued = value; void drain() },
    retry: () => void drain(),
    get pending() { return writing || queued !== undefined },
  }
}

// The upload belongs to the draft, not to a particular editor mount.
// Keep unfinished work reachable while the user switches to another pane.
export function draftStore(bridge: Bridge, onError: (message: string) => void) {
  let newThread: Promise<DraftSession> | undefined
  const pending = new Map<string, DraftSession>()
  const mirrors = new Map<string, ReturnType<typeof writer<ImagePart[]>>>()

  function mirror(host: string, images: ImagePart[]) {
    if (!host) return
    let entry = mirrors.get(host)
    if (!entry) {
      entry = writer<ImagePart[]>(items => bridge.command(host, 'prefs.put', {
        key: 'composer.uploads', value: { parts: items.map(({ id, kind }) => ({ id, kind })) },
      }), () => { if (!entry!.pending) mirrors.delete(host) },
      () => onError('远程图片引用尚未保存，将在重连后重试'))
      mirrors.set(host, entry)
    }
    entry.set(images)
  }

  async function load(host: string, thread?: string) {
    const key = thread ? JSON.stringify([host, thread]) : draftKey
    const existing = pending.get(key)
    if (existing) return existing
    const empty: Draft = { host, cwd: '', instance: '', settings: {}, parts: [] }
    let data = empty
    let version = ''
    if (thread) {
      const saved = await bridge.command<Saved>(host, 'draft.get', { thread })
      data = { ...empty, parts: saved.parts }
      version = saved.version
    } else {
      data = await bridge.command<Draft | null>('', 'prefs.get', { key: draftKey }) ?? empty
    }
    const session = draftSession(data, thread ? host : '', async value => {
      if (thread) version = await bridge.command<string>(host, 'draft.put', { thread, version, parts: value.parts })
      else await bridge.command('', 'prefs.put', { key: draftKey, value })
    }, thread ? undefined : mirror, active => {
      if (active) pending.set(key, session)
      else if (pending.get(key) === session) pending.delete(key)
    }, onError)
    return pending.get(key) ?? session
  }

  return {
    open(host: string, thread?: string) {
      if (thread) return load(host, thread)
      // The command bar and the new pane share one local draft. Restore
      // remote image retention on startup even if the pane stays closed.
      return newThread ??= load(host).catch(error => { newThread = undefined; throw error })
    },
    online(host: string) {
      for (const session of pending.values()) if (session.host === host) session.retry()
      mirrors.get(host)?.retry()
    },
  }
}

export type DraftSession = ReturnType<typeof draftSession>

function draftSession(data: Draft, host: string, persist: (draft: Draft) => Promise<void>,
  mirror: ((host: string, images: ImagePart[]) => void) | undefined,
  retain: (active: boolean) => void, onError: (message: string) => void) {
  const listeners = new Set<() => void>()
  let snapshot = { images: data.parts.filter(p => p.kind === 'image'), uploads: 0 }
  const write = writer(persist, track, () => onError('草稿尚未保存，请检查连接和大小（上限 256 KiB）'))
  function track() { retain(!!snapshot.uploads || write.pending) }
  function update(images: ImagePart[], uploads: number) {
    snapshot = { images, uploads }
    track()
    listeners.forEach(notify => notify())
  }
  function save(destination: Destination, parts: Part[], images = snapshot.images) {
    data = { ...destination, parts: [...parts, ...images] }
    if (images !== snapshot.images) {
      update(images, snapshot.uploads)
      mirror?.(data.host, images)
    }
    write.set(data)
  }
  function changeImages(images: ImagePart[]) {
    save(data, data.parts.filter(p => p.kind !== 'image'), images)
  }
  if (snapshot.images.length) mirror?.(data.host, snapshot.images)
  return {
    host,
    get data() { return data },
    save,
    retry: write.retry,
    subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn) },
    snapshot: () => snapshot,
    remove(id: string) { changeImages(snapshot.images.filter(p => p.id !== id)) },
    async attach(image: Promise<ImagePart>, destination?: Destination) {
      // Capture implicit defaults for a new image-only draft before the
      // editor can disappear, without reverting any subsequent edits.
      if (destination) data = { ...destination, parts: data.parts }
      update(snapshot.images, snapshot.uploads + 1)
      try {
        const part = await image
        changeImages([...snapshot.images, part])
      } finally { update(snapshot.images, snapshot.uploads - 1) }
    },
  }
}
