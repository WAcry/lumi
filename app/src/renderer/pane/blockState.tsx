import { createContext, useContext, useMemo, useReducer, useState, type ReactNode } from 'react'
import { Reading } from '../density'

// The virtual list can unmount a record at any time. Keep only the values
// the reader changed, scoped to this pane, without retaining content or DOM.
interface Options {
  group: boolean
  tool: boolean
  diff: boolean
  full: boolean
  thinking?: boolean
  page: number
  wrap: boolean
}

type Choices = Map<string, boolean | number>
const Memory = createContext<{ flags: Choices, wrapping: Choices } | null>(null)
export const RecordKey = createContext('')

export function BlockMemory({ children }: { children: ReactNode }) {
  const [flags] = useState<Choices>(() => new Map())
  const { typography: { wrap } } = useContext(Reading)
  // A global wrap change also clears overrides on unmounted records.
  const memory = useMemo(() => ({ flags, wrapping: new Map<string, boolean>() }), [flags, wrap])
  return <Memory value={memory}>{children}</Memory>
}

export function Part({ index, children }: { index: number, children: ReactNode }) {
  return <RecordKey value={useContext(RecordKey) + '/' + index}>{children}</RecordKey>
}

// Each slot belongs to exactly one mounted control. Changing it need
// only repaint that control, even in a group containing many files.
export function useBlockState<K extends keyof Options>(slot: K, initial: Options[K]) {
  const memory = useContext(Memory)!
  const choices = slot === 'wrap' ? memory.wrapping : memory.flags
  const key = useContext(RecordKey) + '/' + slot
  const [, refresh] = useReducer(n => n + 1, 0)
  function set(value: Options[K]) {
    if (value === initial || value === undefined) choices.delete(key)
    else choices.set(key, value)
    refresh()
  }
  return [(choices.get(key) ?? initial) as Options[K], set] as const
}
