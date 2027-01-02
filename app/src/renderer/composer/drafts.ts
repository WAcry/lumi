import type { Settings } from '../../shared/messages'
import type { ProjectRef } from '../../shared/library'
import type { MachineIndex } from '../../shared/sidebar'
import type { Bridge } from '../bridge'
import type { DraftJournal } from './journal'
import type { ImagePart, Part } from './parts'

export interface Destination {
  host: string
  machine: string
  cwd: string
  instance: string
  settings: Settings
}
export type Place = Pick<Destination, 'host' | 'machine' | 'cwd'>
export interface Prefill {
  text?: string
  // Where the user was when they asked for a new conversation.
  from?: Place
  // They named the place themselves, so the draft moves there as well.
  move?: boolean
  project?: ProjectRef
  quietly?: boolean // leave the keyboard where it is
  apart?(): void // the draft stays where it is, start another one there
  done(): void
}

export interface Start {
  text?: string
  split?: boolean
  tab?: boolean
  // Undefined means the one the sidebar shows.
  project?: ProjectRef | null
  // A directory to start in without leaving the list of all projects.
  at?: ProjectRef
  quietly?: boolean
}

// A project only supplies a destination for new work. Never transport
// another machine's instance or full-access choice with it.
export function inProject(where: Destination, project?: Place): Destination {
  if (!project) return where
  const { host, machine, cwd } = project
  return machine === where.machine ? { ...where, host, cwd: cwd || where.cwd } :
    { host, machine, cwd, instance: '', settings: { permission: 'ask' } }
}

interface Draft extends Destination { parts: Part[] }

// An SSH alias is a route. Only an identity match carries a working
// directory, references and permission choice to another connection.
export function destinationIndex(machines: MachineIndex[], where: Pick<Destination, 'host' | 'machine'>) {
  if (!where.machine) return
  const matches = machines.filter(m => m.connection.machine?.id === where.machine)
  const named = matches.find(m => m.host === where.host)
  if (named?.connection.state === 'online') return named
  return matches.find(m => m.connection.state === 'online') ?? named ?? matches[0]
}

interface Saved { version: string, parts: Part[] }

const prefKey = (name: string, project?: ProjectRef) => project ? name + ':' + project.id : name

interface Write<T> { id: string, value: T }
interface Queue<T> { current?: Write<T>, latest?: Write<T> }
// The editor is addressed by alias and thread. Two panes on one ledger
// can branch from the same saved version and must journal independently.
interface Owner { host: string, machine: string, thread?: string, project?: ProjectRef }
interface PendingDraft extends Owner { version: string, queue: Queue<Draft> }
type References = Pick<ImagePart, 'kind' | 'id'>[]
export type PendingWrite = PendingDraft | { machine: string, project?: ProjectRef, refs: Queue<References> }
const keyOf = ({ host, machine, thread, project }: Owner) => project
  ? JSON.stringify([machine, 'new', project.id]) : JSON.stringify([machine, thread, host])

interface MountedEditor {
  flush(): void
  clear(): void
  error(message: string): void
}

export interface DraftSession {
  readonly owner: Owner
  readonly data: Draft
  save(destination: Destination, parts: Part[], images?: ImagePart[]): void
  retry(): void
  saved(): Promise<void>
  subscribe(fn: () => void): () => void
  bind(editor: MountedEditor): () => void
  submit(destination: Destination, deliver: () => Promise<string>): Promise<string | undefined>
  snapshot(): { images: ImagePart[], uploads: number, sending: boolean }
  remove(id: string): void
  attach(image: Promise<ImagePart>, destination?: Destination): Promise<void>
}

// A retry uses the exact original payload and command id. New edits can
// coalesce behind it, but cannot replace a write whose outcome is unknown.
function writer<T>(save: (value: T, id: string) => Promise<unknown>,
  changed: (queue: Queue<T>) => void, failed: () => void, initial?: Queue<T>) {
  let { current, latest } = initial ?? {}
  let writing = false, retryRequested = false
  let draining = Promise.resolve()
  function notify() { changed({ current, latest }) }
  async function drain() {
    if (!current && !latest) return
    writing = true
    try {
      while (current || latest) {
        const replay = !!current
        if (!current) {
          current = latest!
          latest = undefined
        }
        retryRequested = false
        notify()
        const attempt = current
        try {
          await save(attempt.value, attempt.id)
          current = undefined
        } catch (error) {
          // Only a definitive refusal can retire a submitted command.
          // A failed attempt to reconnect says nothing about the first one.
          const uncertain = (error as { uncertain?: boolean })?.uncertain ?? replay
          if (uncertain) {
            if (retryRequested) continue
          } else {
            current = undefined
            if (latest) continue
            latest = attempt
          }
          failed()
          break
        }
      }
    } finally {
      writing = false
      notify()
    }
  }
  return {
    set(value: T, defer = false) {
      latest = { id: crypto.randomUUID(), value }
      if (writing || defer) notify()
      else draining = drain()
    },
    retry() {
      if (writing) retryRequested = true
      else draining = drain()
    },
    saved: () => draining,
    get pending() { return !!(current || latest) },
  }
}

// The upload belongs to the draft, not to a particular editor mount.
// Keep unfinished work reachable while the user switches to another pane.
export function draftStore(bridge: Bridge, onError: (message: string) => void, journal?: DraftJournal,
  onDraft?: (owner: Owner, present: boolean) => void) {
  const starters = new Map<string, Promise<DraftSession>>()
  const started = new Map<string, DraftSession>()
  const machines = new Map<string, string>()
  const offline = new Set<string>()
  const recovery = new Map<string, PendingDraft>()
  const uploads = new Set<Promise<void>>()
  const submissions = new Set<Promise<string>>()
  let failedUploads = 0
  const pending = new Map<string, DraftSession>()
  const mirrors = new Map<string, { machine: string, writer: ReturnType<typeof writer<References>> }>()

  // A remote new-thread draft lives in local preferences. Retain only
  // the blob ids remotely. Both updates and clears must reach the original
  // ledger even if the network, the app or the SSH alias changes.
  function route(machine: string, preferred?: string) {
    if (preferred !== undefined && machines.get(preferred) === machine && !offline.has(preferred)) return preferred
    for (const [host, id] of machines) if (machine === id && !offline.has(host)) return host
  }

  function retry(machine: string) {
    for (const session of pending.values()) {
      if (session.owner.machine === machine) session.retry()
    }
    for (const entry of mirrors.values()) if (entry.machine === machine) entry.writer.retry()
  }
  function disconnected(host: string) {
    const machine = machines.get(host)
    if (offline.has(host)) return
    offline.add(host)
    if (machine && route(machine) !== undefined) retry(machine)
  }

  function mirrorKey(machine: string, project?: ProjectRef) {
    return JSON.stringify([prefKey('composer.uploads', project), machine])
  }
  function mirror(machine: string, project?: ProjectRef, initial?: Queue<References>) {
    const key = mirrorKey(machine, project)
    const existing = mirrors.get(key)
    if (existing) return existing.writer
    const entry = writer<References>(async (parts, id) => {
      const host = route(machine)
      if (host === undefined) throw new Error('未连接')
      await bridge.command(host, 'prefs.put', { key: prefKey('composer.uploads', project), value: { parts } }, { machine, id })
    }, refs => {
      journal?.update(key, entry.pending ? { machine, project, refs } : undefined)
      if (!entry.pending) mirrors.delete(key)
    }, () => onError('远程图片引用尚未保存，将在重连后重试'), initial)
    mirrors.set(key, { writer: entry, machine })
    return entry
  }

  function retain(machine: string, images: ImagePart[], project?: ProjectRef) {
    mirror(machine, project).set(images.map(({ id, kind }) => ({ id, kind })), route(machine) === undefined)
  }
  for (const entry of journal?.restore() ?? []) {
    if ('refs' in entry) mirror(entry.machine, entry.project, entry.refs)
    else recovery.set(keyOf(entry), entry)
  }

  function create(owner: Owner, data: Draft, version: string, queue?: Queue<Draft>): DraftSession {
    const { machine, thread, project } = owner
    const key = keyOf(owner)
    const listeners = new Set<() => void>()
    let editor: MountedEditor | undefined
    let snapshot = { images: data.parts.filter(p => p.kind === 'image'), uploads: 0, sending: false }
    const write = writer<Draft>(async (value, id) => {
      const host = route(machine, owner.host)
      if (host === undefined) throw new Error('未连接')
      const target = { machine, id }
      if (thread) version = await bridge.command<string>(host, 'draft.put', { thread, version, parts: value.parts }, target)
      else await bridge.command('', 'prefs.put', { key: prefKey('composer.new', project), value }, target)
    }, queue => {
      journal?.update(key, write.pending ? { ...owner, version, queue } : undefined)
      track()
    }, () => onError('草稿尚未同步，请检查连接和大小（上限 256 KiB）'), queue)

    function track() {
      onDraft?.(owner, !!data.parts.length || !!snapshot.uploads)
      if (snapshot.uploads || snapshot.sending || write.pending) pending.set(key, session)
      else if (pending.get(key) === session) pending.delete(key)
    }
    function update(images: ImagePart[], uploads: number, sending = snapshot.sending) {
      snapshot = { images, uploads, sending }
      track()
      listeners.forEach(notify => notify())
    }
    function save(destination: Destination, parts: Part[], images = snapshot.images) {
      data = { ...destination, parts: [...parts, ...images] }
      if (images !== snapshot.images) {
        if (!thread && data.machine !== machine && (images.length || snapshot.images.length)) retain(data.machine, images, project)
        update(images, snapshot.uploads)
      }
      write.set(data, route(machine) === undefined)
    }
    function changeImages(images: ImagePart[]) {
      save(data, data.parts.filter(p => p.kind !== 'image'), images)
    }
    if (!thread && data.machine !== machine && snapshot.images.length && !mirrors.has(mirrorKey(data.machine, project))) {
      retain(data.machine, snapshot.images, project)
    }
    const session: DraftSession = {
      owner,
      get data() { return data },
      save,
      retry: write.retry,
      saved: write.saved,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      snapshot: () => snapshot,
      bind(view) {
        editor = view
        return () => { if (editor === view) editor = undefined }
      },
      async submit(destination, deliver) {
        if (snapshot.sending || snapshot.uploads) return
        // The editor can be stowed, remounted or switched to another project
        // while the daemon accepts the message. Compare immutable drafts,
        // including any edits that are still inside the debounce interval.
        editor?.flush()
        const submitted = data
        update(snapshot.images, 0, true)
        let receipt: Promise<string> | undefined
        try {
          receipt = deliver()
          submissions.add(receipt)
          const id = await receipt
          editor?.flush()
          if (data === submitted) {
            editor?.clear()
            save(destination, [], [])
          }
          return id
        } catch (error) {
          const message = '发送失败，' + (error as Error).message
          if (editor) editor.error(message)
          else onError(message)
        } finally {
          if (receipt) submissions.delete(receipt)
          update(snapshot.images, snapshot.uploads, false)
        }
      },
      remove(id) { changeImages(snapshot.images.filter(p => p.id !== id)) },
      async attach(image, destination) {
        // Keep the destination even if an image-only editor has since closed.
        if (destination) data = { ...data, ...destination }
        const target = data.machine
        update(snapshot.images, snapshot.uploads + 1)
        const job = image.then(part => {
          if (data.machine !== target) throw new Error('图片来自不同的机器')
          changeImages([...snapshot.images, part])
        })
        uploads.add(job)
        try { await job } catch (error) {
          failedUploads++
          throw error
        } finally {
          uploads.delete(job)
          update(snapshot.images, snapshot.uploads - 1)
        }
      },
    }
    return session
  }

  async function load(host: string, thread?: string, project?: ProjectRef) {
    const machine = machines.get(host)
    if (!machine) throw new Error('未连接')
    const owner = { host, machine, thread, project }
    const key = keyOf(owner)
    const existing = pending.get(key)
    if (existing) return existing
    let data: Draft = { host, machine, cwd: '', instance: '', settings: {}, parts: [] }
    let version = ''
    if (thread) {
      // A newly named connection may be replaying two queued writes for
      // the old alias. Read its acknowledged version before editing it.
      for (const session of pending.values()) {
        const prior = session.owner
        if (prior.machine !== machine || prior.thread !== thread || prior.host === host) continue
        if (session.snapshot().sending || session.snapshot().uploads) return session
        if (machines.get(prior.host) !== machine || offline.has(prior.host)) await session.saved()
      }
      const saved = await bridge.command<Saved>(host, 'draft.get', { thread }, { machine })
      data.parts = saved.parts
      version = saved.version
    } else {
      const saved = await bridge.command<Draft | null>('', 'prefs.get', { key: prefKey('composer.new', project) }, { machine })
      data = saved ?? { ...inProject(data, project), parts: [] }
    }
    if (!pending.has(key)) onDraft?.(owner, !!data.parts.length)
    return pending.get(key) ?? create(owner, data, version)
  }

  return {
    open(host: string, thread?: string, project?: ProjectRef) {
      if (thread) return load(host, thread)
      // One starter per project plus an independent general-purpose draft.
      // Pending saves and uploads stay reachable through the pending map.
      const id = project?.id ?? ''
      const active = starters.get(id)
      if (active) return active
      const session = load('', undefined, project).catch(error => {
        if (starters.get(id) === session) starters.delete(id)
        throw error
      })
      starters.set(id, session)
      session.then(draft => { if (starters.get(id) === session) started.set(id, draft) }, () => {})
      if (starters.size > 12) starters.delete(starters.keys().next().value!)
      return session
    },
    // Whether a message to a new conversation has been started there.
    unfinished(project?: ProjectRef) {
      const draft = started.get(project?.id ?? '')
      return !!draft && (!!draft.data.parts.length || !!draft.snapshot().uploads)
    },
    offline: disconnected,
    online(host: string, machine = '') {
      if (machines.get(host) !== machine) {
        disconnected(host)
        if (!host) starters.clear()
      }
      offline.delete(host)
      machines.set(host, machine)
      for (const [key, record] of recovery) {
        if (record.machine !== machine) continue
        const { version, queue, ...owner } = record
        pending.set(key, create(owner, (queue.latest ?? queue.current)!.value, version, queue))
        recovery.delete(key)
      }
      retry(machine)
    },
    async prepareClose(flush: () => void = () => {}) {
      const failures = failedUploads
      flush()
      const deadline = Date.now() + 4000
      do {
        if (uploads.size || submissions.size) {
          let timeout: ReturnType<typeof setTimeout> | undefined
          try {
            const expired = new Promise<never>((_, reject) => { timeout = setTimeout(reject, deadline - Date.now()) })
            // Let an accepted send clear its own saved draft before the
            // journal closes, even if its editor is no longer mounted.
            while (uploads.size || submissions.size) await Promise.race([Promise.all([...uploads, ...submissions]), expired])
            flush()
          } catch {
            return uploads.size || failedUploads !== failures
              ? '还有图片未上传完成。' : '消息尚未确认送达，重新打开后请先检查发送状态。'
          } finally { clearTimeout(timeout) }
        }
        if (journal) await journal.flush()
        else if (pending.size || mirrors.size) return '草稿暂时无法保存到本机。'
        // An already dispatched file selection can start while IndexedDB
        // is committing the text. Wait for its reference to be durable too.
      } while (uploads.size || submissions.size)
      if (failedUploads !== failures) return '部分图片上传失败。'
      return undefined
    },
  }
}
