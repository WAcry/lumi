import type { AppInfo, ForkMode, PreferenceChange, Preferences, Status } from '../shared/messages'
import { applyUpdate, type MachineIndex, type ThreadRef } from '../shared/sidebar'
import type { Bridge } from './bridge'
import type { Library } from '../shared/library'
import type { LibraryStore } from './library/store'
import { destinationIndex, draftStore } from './composer/drafts'
import type { DraftJournal } from './composer/journal'
import { batches, undoHistory, type Receipt } from './undo'

const stale = 'thread triage changed'

export type Action = { host: string, machine?: string } & (
  | { op: 'request.resolve', request: string, allow: boolean }
  | { op: 'thread.rename', thread: string, name: string }
  | { op: 'thread.stop', thread: string }
  | { op: 'thread.retry', thread: string, message: string, expected: number }
  | { op: 'thread.promote', thread: string, expected: number }
)

export function indexStore(bridge: Bridge, preferences: Preferences, info: AppInfo, onError: (message: string) => void,
  library: LibraryStore, journal?: DraftJournal) {
  const drafts = draftStore(bridge, onError, journal, library.draft)
  let snapshot: MachineIndex[] = []
  const subscriptions = new Map<string, () => void>()
  const listeners = new Set<() => void>()
  const dirty = new Map<string, MachineIndex>()
  // Two aliases can lead to one machine. Take one that is connected.
  const locate = ({ host, machine }: ThreadRef) => machine ? destinationIndex(snapshot, { host, machine }) : undefined
  // While an alias reconnects, nobody knows yet which machine it leads to.
  const command = <T>(target: ThreadRef, op: string, args: object) => target.machine
    ? bridge.command<T>(locate(target)?.host ?? target.host, op, args, { machine: target.machine })
    : Promise.reject<T>(new Error('尚未连接'))
  const find = (target: ThreadRef) => locate(target)?.threads.get(target.thread)
  const history = undoHistory({ find, command, fail: onError, changed: () => listeners.forEach(notify => notify()) })
  function put(target: ThreadRef, op: string, args: object) {
    const { thread, expected } = target
    return command<Receipt | null>(target, op, { thread, expected, ...args }).catch(report)
  }
  function move(target: ThreadRef, op: string, args: object, label: string) {
    const name = find(target)?.name || target.thread
    void history.track([target], () => label + ' ' + name, put(target, op, args).then(receipt => receipt ? [receipt] : []))
  }
  // Groups and their order live on this device and have no versions.
  function arranged(change: (current: Library) => Library) {
    const before = library.getSnapshot()
    library.update(change)
    const after = library.getSnapshot()
    const changed = (['groups', 'placements', 'pins'] as const).filter(key => after[key] !== before[key])
    if (!changed.length) return
    const back = Object.fromEntries(changed.map(key => [key, before[key]]))
    // Other groups may have been folded or opened since.
    const turned = [...new Set([...before.fold.keys(), ...after.fold.keys()])].filter(id => before.fold.get(id) !== after.fold.get(id))
    function folds(now: Library) {
      const fold = new Map(now.fold)
      for (const id of turned) if (fold.get(id) === after.fold.get(id)) {
        if (before.fold.has(id)) fold.set(id, before.fold.get(id)!)
        else fold.delete(id)
      }
      return fold
    }
    const valid = () => changed.every(key => library.getSnapshot()[key] === after[key])
    return { valid, undo() {
      if (valid()) library.update(now => ({ ...now, ...back, fold: folds(now) }))
      else onError('未能撤销，分组后来又有改动')
    } }
  }
  function report(error: Error) {
    onError(error.message === stale ? '会话状态已更新，请重新选择' : error.message)
  }
  function writable(host: string) {
    if (!dirty.size) requestAnimationFrame(() => {
      snapshot = snapshot.map(index => dirty.get(index.host) ?? index)
      dirty.clear()
      listeners.forEach(notify => notify())
    })
    if (!dirty.has(host)) {
      const index = snapshot.find(x => x.host === host)!
      dirty.set(host, { ...index, threads: new Map(index.threads), ordered: index.ordered?.slice() })
    }
    return dirty.get(host)!
  }
  function sync() {
    document.documentElement.dataset.density = preferences.density
    const hosts = ['', ...preferences.machines]
    if (hosts.length === snapshot.length && snapshot.every((m, i) => m.host === hosts[i])) {
      listeners.forEach(notify => notify())
      return
    }
    for (const [host, unsubscribe] of subscriptions) {
      if (hosts.includes(host)) continue
      unsubscribe()
      subscriptions.delete(host)
      drafts.offline(host)
      dirty.delete(host)
    }
    snapshot = hosts.map(host => {
      const existing = snapshot.find(index => index.host === host)
      if (existing) return existing
      subscriptions.set(host, bridge.subscribe(host, 'index', update => {
        const index = writable(host)
        applyUpdate(index, update)
        if (update.t === 'connection' && update.state !== 'online') drafts.offline(host)
        if (update.t === 'connection' && update.state === 'online') {
          drafts.online(host, update.machine?.id)
          const previous = index.status
          bridge.command<Status>(host, 'status').then(status => {
            if (!subscriptions.has(host)) return
            const current = writable(host)
            if (current.connection === update && current.status === previous) current.status = status
          }, () => { if (subscriptions.has(host)) onError('无法读取实例列表') })
        }
      }))
      return { host, connection: { t: 'connection', state: 'connecting' }, threads: new Map() }
    })
    listeners.forEach(notify => notify())
  }
  sync()
  return {
    bridge, info, drafts, library,
    getPreferences: () => preferences,
    async change(change: PreferenceChange) {
      preferences = await bridge.preferences(change)
      sync()
    },
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    pin(target: ThreadRef, pinned = true) {
      let order = 0
      if (pinned) {
        for (const index of snapshot) {
          for (const other of index.threads.values()) {
            if (other.pinned) order = Math.max(order, other.order + 1)
          }
        }
      }
      move(target, 'thread.pin', { pinned, order }, pinned ? '已置顶' : '已取消置顶')
    },
    snooze(target: ThreadRef, until: string) {
      move(target, 'thread.snooze', { until }, until ? '稍后处理' : '已取消稍后处理')
    },
    // Opening a conversation settles a reminder that has come due. Nobody
    // chose that, so a newer choice just stands.
    acknowledge(target: ThreadRef) {
      const { thread, expected } = target
      command(target, 'thread.snooze', { thread, expected, until: '' }).catch(error => { if (error.message !== stale) report(error) })
    },
    getUndo: history.notice,
    undo: history.undo,
    organize(label: string, change: (current: Library) => Library, quiet = false) {
      const step = arranged(change)
      if (step) history.offer({ label, ...step }, quiet)
    },
    // From the pins straight into a group. That is one step to take back.
    regroup(target: ThreadRef, label: string, change: (current: Library) => Library) {
      let step: ReturnType<typeof arranged>
      void history.track([target], () => label, put(target, 'thread.pin', { pinned: false, order: 0 }).then(receipt => {
        if (!receipt) return []
        step = arranged(change)
        return [receipt]
      }), () => step?.undo())
    },
    async fork({ host, machine, thread, expected }: ThreadRef, seq?: number, mode: ForkMode = 'branch') {
      try {
        const revise = mode === 'edit'
        const branch = await bridge.command<string>(host, 'thread.fork', {
          thread, seq, mode, expected: revise ? expected : undefined,
        }, machine ? { machine } : undefined)
        window.dispatchEvent(new CustomEvent('lumi-open', {
          detail: { host, thread: branch, newPane: !revise, replace: revise ? thread : undefined },
        }))
      } catch (error) { report(error as Error) }
    },
    archive(target: ThreadRef, archived: boolean, restored?: () => void) {
      // Only undo brings back the deadline. Restoring from the archive later
      // always returns an ordinary conversation.
      if (archived) move(target, 'thread.archive', { archived }, '已搞定')
      else void put(target, 'thread.archive', { archived }).then(receipt => { if (receipt) restored?.() })
    },
    // One atomic receipt per machine and chunk. A failure on one of them must
    // not conceal a success on another.
    async finish(targets: ThreadRef[]) {
      const receipts = Promise.all(batches(targets, target => target).map(batch => command<Receipt[]>(batch[0], 'thread.archiveMany', {
        items: batch.map(({ thread, expected }) => ({ thread, expected })),
      }).catch(() => []))).then(lists => lists.flat())
      await history.track(targets, count => '已搞定 ' + count + ' 个会话', receipts)
      const missed = targets.length - (await receipts).length
      if (missed) onError(missed + ' 个会话的状态已变化或机器离线，请核对后重试')
    },
    send({ host, machine, op, ...args }: Action) {
      const body = op === 'request.resolve' && 'allow' in args
        ? { request: args.request, resolution: { allow: args.allow } } : args
      bridge.command(host, op, body, machine ? { machine } : undefined).catch(report)
    },
  }
}

export type IndexStore = ReturnType<typeof indexStore>
