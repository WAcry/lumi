import { useEffect, useMemo, useReducer } from 'react'
import type { MachineIndex } from '../shared/sidebar'
import { reminderTime } from '../shared/reminders'

// A single timer for the whole list. Even the currently collapsed groups
// can have a reminder due. Do not ask a sleeping provider to wake up.
export function useReminderClock(machines?: MachineIndex[]) {
  const [tick, refresh] = useReducer(n => n + 1, 0)
  const { now, next } = useMemo(() => {
    // The command bar can be closed for hours between two searches.
    const now = Date.now()
    if (!machines) return { now }
    let wake = now + 30_000
    for (const machine of machines) for (const thread of machine.threads.values()) {
      if (!thread.snoozedUntil) continue
      const at = reminderTime(thread.snoozedUntil)
      if (at > now && at < wake) wake = at
    }
    return { now, next: wake }
  }, [machines, tick])
  useEffect(() => {
    if (!next) return
    const timer = window.setTimeout(refresh, Math.max(1, next - Date.now()))
    window.addEventListener('focus', refresh)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [next])
  return now
}
