import type { Summary } from '../shared/messages'
import type { ThreadRef } from '../shared/sidebar'

// How the daemon answers a change, and what takes it back: the place that the
// conversation had before, and the version it has now.
export interface Receipt {
  thread: string, expected: number
  archived: boolean, pinned: boolean, order: number, snoozedUntil: string
}
interface Move { target: ThreadRef, receipt: Receipt }

export interface Step {
  id: number
  label: string
  // The conversations it was meant for.
  targets: ThreadRef[]
  ready?: Promise<void>
  done: boolean
  // Whether there is still something to take back.
  valid(): boolean
  undo(machine?: string): void | Promise<void>
}

interface Host {
  find(target: ThreadRef): Summary | undefined
  command<T>(target: ThreadRef, op: string, args: object): Promise<T>
  fail(message: string): void
  changed(): void
}

// What one machine can answer in a single command.
export function batches<T>(list: T[], ref: (item: T) => ThreadRef) {
  const out: T[][] = []
  for (const group of Map.groupBy(list, item => ref(item).machine).values()) {
    for (let i = 0; i < group.length; i += 512) out.push(group.slice(i, i + 512))
  }
  return out
}

// What the user did to the list, and how to take it back. The notice about
// the last step goes away by itself, but the key keeps working.
export function undoHistory({ find, command, fail, changed }: Host) {
  let next = 1
  const steps: Step[] = []
  let notice: Step | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  function announce(step?: Step) {
    clearTimeout(timer)
    notice = step
    if (step) timer = setTimeout(announce, 6000)
    changed()
  }
  // Only a step that holds something may push an old one out.
  function keep(step: Step, quiet = false) {
    step.done = true
    if (!steps.includes(step)) return
    if (steps.filter(s => s.done).length > 30) steps.splice(steps.findIndex(s => s.done), 1)
    // The notice is about the last thing the user did.
    if (!steps.slice(steps.indexOf(step) + 1).some(later => later.done)) announce(quiet ? undefined : step)
  }
  // Going back gives a new version to a place that had one before. The step
  // that led there finds it here, even if its own receipt comes later.
  const again = new Map<string, number>()
  const at = (thread: string, version: number) => thread + '/' + version
  function latest({ thread, expected }: Receipt) {
    for (let now; (now = again.get(at(thread, expected))) !== undefined;) expected = now
    return expected
  }
  // A conversation goes back unless someone has moved it since.
  async function restore(moves: Move[], machine?: string) {
    let missed = 0, unsure = 0
    await Promise.all(batches(moves.filter(move => move.target.machine === machine), move => move.target).map(async list => {
      const items = list.map(({ receipt }) => ({ ...receipt, expected: latest(receipt) }))
      try {
        const versions = await command<Record<string, number>>(list[0].target, 'thread.restoreTriage', { items })
        for (const { target: { thread, expected } } of list) {
          if (thread in versions) again.set(at(thread, expected), versions[thread])
          else missed++
        }
      } catch (error) {
        if ((error as { uncertain?: boolean }).uncertain) unsure += list.length
        else missed += list.length
      }
    }))
    if (unsure) fail('连接中断，不确定是否已撤销，请核对列表')
    else if (missed) fail((moves.length > 1 ? missed + ' 个会话未能撤销' : '未能撤销') + '，状态已更新或机器离线')
    return !unsure && !missed
  }
  // Each machine takes back its part of one step after the other, and doesn't
  // wait for the rest.
  const turns = new Map<string | undefined, Promise<unknown>>()
  return {
    notice: () => notice,
    // A small change that is plain to see only needs the key.
    offer(step: Pick<Step, 'label' | 'valid' | 'undo'>, quiet = false) {
      const added = { ...step, id: next++, targets: [], done: false }
      steps.push(added)
      keep(added, quiet)
    },
    // A step takes its turn when the user acts, and learns from the receipts
    // what has really changed. Once they are back, also takes back what went
    // with them on this device.
    track(targets: ThreadRef[], label: (count: number) => string, receipts: Promise<Receipt[]>, also?: () => void) {
      const moves: Move[] = []
      const step: Step = {
        id: next++, label: '', targets, done: false,
        undo: async machine => { if (await restore(moves, machine)) also?.() },
        // The index may not show the change yet.
        valid: () => moves.some(({ target, receipt }) => {
          const thread = find(target)
          return !!thread && (thread.triageVersion ?? 0) <= latest(receipt)
        }),
      }
      steps.push(step)
      return step.ready = receipts.then(list => {
        for (const receipt of list) {
          const target = targets.find(t => t.thread === receipt.thread)
          if (target) moves.push({ target, receipt })
        }
        step.label = label(moves.length)
        if (moves.length) keep(step)
        else if (steps.includes(step)) steps.splice(steps.indexOf(step), 1)
      })
    },
    // One press, one step.
    undo(step = steps.at(-1)) {
      if (!step || !steps.includes(step)) return
      steps.splice(steps.indexOf(step), 1)
      announce()
      if (!step.targets.length) return void step.undo()
      for (const machine of new Set(step.targets.map(target => target.machine))) {
        turns.set(machine, Promise.all([turns.get(machine), step.ready]).then(() => step.undo(machine)))
      }
    },
  }
}
