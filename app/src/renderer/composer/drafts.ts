import type { Settings } from '../../shared/messages'
import type { Bridge } from '../bridge'
import type { DraftJournal } from './journal'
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

interface Write<T> { id: string, value: T }
interface Queue<T> { current?: Write<T>, latest?: Write<T> }
interface Owner { host: string, machine: string, thread?: string }
export interface PendingDraft extends Owner { version: string, queue: Queue<Draft> }
const keyOf = ({ host, machine, thread }: Owner) => JSON.stringify([host, machine, thread])

export interface DraftSession {
  readonly owner: Owner
  readonly data: Draft
  save(destination: Destination, parts: Part[], images?: ImagePart[]): void
  retry(): void
  subscribe(fn: () => void): () => void
  snapshot(): { images: ImagePart[], uploads: number }
  remove(id: string): void
  attach(image: Promise<ImagePart>, destination?: Destination): Promise<void>
}

// A retry uses the exact original payload and command id. New edits can
// coalesce behind it, but cannot replace a write whose outcome is unknown.
function writer<T>(save: (value: T, id: string) => Promise<unknown>,
  changed: (queue: Queue<T>) => void, failed: () => void, initial?: Queue<T>) {
  let { current, latest } = initial ?? {}
  let writing = false
  function notify() { changed({ current, latest }) }
  async function drain() {
    if (writing) return
    const replay = !!current
    if (!current) {
      current = latest
      latest = undefined
    }
    if (!current) return
    writing = true
    notify()
    const attempt = current
    try {
      await save(attempt.value, attempt.id)
      current = undefined
    } catch (error) {
      // Only a definitive refusal can retire a previously submitted
      // command. A failed attempt to reconnect says nothing about it.
      const uncertain = (error as { uncertain?: boolean })?.uncertain ?? replay
      if (!uncertain) {
        latest ??= attempt
        current = undefined
      }
      if (current || latest === attempt) failed()
    } finally {
      writing = false
      if (!current && latest && latest !== attempt) void drain()
      else notify()
    }
  }
  return {
    set(value: T, defer = false) {
      latest = { id: crypto.randomUUID(), value }
      if (writing || defer) notify()
      else void drain()
    },
    retry: () => void drain(),
    get pending() { return !!(current || latest) },
  }
}

// The upload belongs to the draft, not to a particular editor mount.
// Keep unfinished work reachable while the user switches to another pane.
export function draftStore(bridge: Bridge, onError: (message: string) => void, journal?: DraftJournal) {
  let newThread: Promise<DraftSession> | undefined
  const machines = new Map<string, string>()
  const offline = new Set<string>()
  const recovery = new Map(journal?.restore().map(entry => [keyOf(entry), entry]))
  const uploads = new Set<Promise<void>>()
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
    entry.set(images, offline.has(host))
  }

  function create(owner: Owner, data: Draft, version: string, queue?: Queue<Draft>): DraftSession {
    const { host, machine, thread } = owner
    const key = keyOf(owner)
    const listeners = new Set<() => void>()
    let snapshot = { images: data.parts.filter(p => p.kind === 'image'), uploads: 0 }
    const write = writer<Draft>(async (value, id) => {
      const target = { machine, id }
      if (thread) version = await bridge.command<string>(host, 'draft.put', { thread, version, parts: value.parts }, target)
      else await bridge.command('', 'prefs.put', { key: draftKey, value }, target)
    }, queue => {
      journal?.update(key, write.pending ? { ...owner, version, queue } : undefined)
      track()
    }, () => onError('草稿尚未同步，请检查连接和大小（上限 256 KiB）'), queue)

    function track() {
      if (snapshot.uploads || write.pending) pending.set(key, session)
      else if (pending.get(key) === session) pending.delete(key)
    }
    function update(images: ImagePart[], uploads: number) {
      snapshot = { images, uploads }
      track()
      listeners.forEach(notify => notify())
    }
    function save(destination: Destination, parts: Part[], images = snapshot.images) {
      data = { ...destination, parts: [...parts, ...images] }
      if (images !== snapshot.images) {
        update(images, snapshot.uploads)
        if (!thread) mirror(data.host, images)
      }
      write.set(data, offline.has(host) || (machines.get(host) ?? machine) !== machine)
    }
    function changeImages(images: ImagePart[]) {
      save(data, data.parts.filter(p => p.kind !== 'image'), images)
    }
    if (!thread && snapshot.images.length) mirror(data.host, snapshot.images)
    const session: DraftSession = {
      owner,
      get data() { return data },
      save,
      retry: write.retry,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      snapshot: () => snapshot,
      remove(id) { changeImages(snapshot.images.filter(p => p.id !== id)) },
      async attach(image, destination) {
        // Keep the destination even if an image-only editor has since closed.
        if (destination) data = { ...destination, parts: data.parts }
        update(snapshot.images, snapshot.uploads + 1)
        const job = image.then(part => changeImages([...snapshot.images, part]))
        uploads.add(job)
        try { await job } finally {
          uploads.delete(job)
          update(snapshot.images, snapshot.uploads - 1)
        }
      },
    }
    return session
  }

  async function load(destination: string, thread?: string) {
    const host = thread ? destination : ''
    const owner = { host, machine: machines.get(host) ?? '', thread }
    const key = keyOf(owner)
    const existing = pending.get(key)
    if (existing) return existing
    let data: Draft = { host: destination, cwd: '', instance: '', settings: {}, parts: [] }
    let version = ''
    if (thread) {
      const saved = await bridge.command<Saved>(host, 'draft.get', { thread })
      data.parts = saved.parts
      version = saved.version
    } else {
      data = await bridge.command<Draft | null>('', 'prefs.get', { key: draftKey }) ?? data
    }
    return pending.get(key) ?? create(owner, data, version)
  }

  return {
    open(host: string, thread?: string) {
      if (thread) return load(host, thread)
      // The command bar and the new pane share one local draft.
      return newThread ??= load(host).catch(error => { newThread = undefined; throw error })
    },
    offline(host: string) { offline.add(host) },
    online(host: string, machine = '') {
      if (machines.get(host) !== machine && !host) newThread = undefined
      offline.delete(host)
      machines.set(host, machine)
      for (const [key, record] of recovery) {
        if (record.host !== host || record.machine !== machine) continue
        const { version, queue, ...owner } = record
        pending.set(key, create(owner, (queue.latest ?? queue.current)!.value, version, queue))
        recovery.delete(key)
      }
      for (const session of pending.values()) {
        if (session.owner.host === host && session.owner.machine === machine) session.retry()
      }
      mirrors.get(host)?.retry()
    },
    async prepareClose(flush: () => void = () => {}) {
      flush()
      if (uploads.size) {
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(reject, 4000) })
          while (uploads.size) await Promise.race([Promise.all(uploads), deadline])
          flush() // include any typing while the uploads were finishing
        } catch {
          return '还有图片未上传完成。'
        } finally { clearTimeout(timeout) }
      }
      if (journal) await journal.flush()
      else if (pending.size) return '草稿暂时无法保存到本机。'
      return undefined
    },
  }
}
