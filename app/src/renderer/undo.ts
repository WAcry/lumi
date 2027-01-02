import type { Summary } from '../shared/messages'
import type { ThreadRef } from '../shared/sidebar'

// Where the user has put a conversation.
interface Triage { archived: boolean, pinned: boolean, order: number, snoozedUntil: string }

// A conversation that was put somewhere else, with the place it had before
// and the version it has now.
interface Move { target: ThreadRef, before: Triage, version: number }

export interface Step {
  label: string
  moves?: Move[]
  ready?: Promise<void>
  // Whether there is still something to take back.
  valid(): boolean
  undo(): void | Promise<void>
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
  for (const group of Map.groupBy(list, item => ref(item).machine ?? '@' + ref(item).host).values()) {
    for (let i = 0; i < group.length; i += 512) out.push(group.slice(i, i + 512))
  }
  return out
}

// What the user did to the list, and how to take it back. The notice about
// the last step goes away by itself, but the key keeps working.
export function undoHistory({ find, command, fail, changed }: Host) {
  const steps: Step[] = []
  // No longer in the list, and not back yet.
  const leaving = new Set<Step>()
  let undoing = Promise.resolve()
  let notice: Step | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  function announce(step?: Step) {
    clearTimeout(timer)
    notice = step
    if (step) timer = setTimeout(announce, 6000)
    changed()
  }
  function push(step: Step) {
    steps.push(step)
    if (steps.length > 30) steps.shift()
  }
  // A place has a version. A conversation goes back to where it was unless
  // someone has moved it since.
  async function restore(moves: Move[]) {
    let missed = 0
    for (const list of batches(moves, move => move.target)) {
      const items = list.map(({ target, before, version }) => ({ thread: target.thread, expected: version, ...before }))
      const versions = await command<Record<string, number>>(list[0].target, 'thread.restoreTriage', { items })
        .catch((): Record<string, number> => ({}))
      for (const { target } of list) {
        const now = versions[target.thread]
        if (now === undefined) missed++
        // The step before this one can be taken back next. It led to the
        // place that is here again, under a new version.
        else for (const step of [...steps, ...leaving]) for (const earlier of step.moves ?? []) {
          const { thread, machine } = earlier.target
          if (thread === target.thread && machine === target.machine && earlier.version === target.expected) earlier.version = now
        }
      }
    }
    if (missed) fail((moves.length > 1 ? missed + ' 个会话未能撤销' : '未能撤销') + '，状态已更新或机器离线')
  }
  return {
    notice: () => notice,
    // A small change that is plain to see only needs the key.
    offer(step: Step, quiet = false) {
      push(step)
      announce(quiet ? undefined : step)
    },
    // A step takes its turn when the user acts, and learns from the receipt
    // what has really changed. Each target answers with its new version.
    track(targets: ThreadRef[], label: (moves: Move[]) => string, receipt: Promise<(number | undefined)[]>) {
      const before = targets.map((target): Triage => {
        const { archived = false, pinned = false, order = 0, snoozedUntil = '' } = find(target) ?? {}
        return { archived, pinned, order, snoozedUntil }
      })
      const moves: Move[] = []
      const step: Step = {
        label: '', moves,
        undo: () => restore(moves),
        // The index may not show the change yet.
        valid: () => moves.some(({ target, version }) => {
          const thread = find(target)
          return !!thread && (thread.triageVersion ?? 0) <= version
        }),
        ready: receipt.then(versions => {
          versions.forEach((version, i) => {
            // Choosing what was already chosen leaves nothing to take back.
            if (version !== undefined && version !== targets[i].expected) moves.push({ target: targets[i], before: before[i], version })
          })
          step.label = label(moves)
          const at = steps.indexOf(step)
          if (at < 0) return
          if (moves.length) announce(step)
          else steps.splice(at, 1)
        }),
      }
      push(step)
      return step.ready!
    },
    // One press, one step. They go back in turn, each after its own receipt.
    undo(step = steps.at(-1)) {
      if (!step || !steps.includes(step)) return
      steps.splice(steps.indexOf(step), 1)
      leaving.add(step)
      announce()
      undoing = undoing.then(async () => {
        await step.ready
        await step.undo()
        leaving.delete(step)
      })
    },
  }
}
