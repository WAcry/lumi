import type { Attention, Summary } from './messages'

export function reminderTime(until?: string) {
  if (until === 'forever') return Infinity
  return until ? Date.parse(until) : NaN
}

export function canSnooze(thread: Summary) {
  return !thread.archived && !thread.inbox?.some(item => item.request?.kind === 'permission')
}

export function snoozed(thread: Summary, now: number) {
  return !!thread.snoozedUntil && reminderTime(thread.snoozedUntil) > now && canSnooze(thread)
}

export function due(thread: Summary, now: number) {
  return !!thread.snoozedUntil && !thread.archived && reminderTime(thread.snoozedUntil) <= now
}

// Keep real requests intact. An expired reminder only needs an extra
// attention row when there is nothing else to answer.
export function attentionItems(thread: Summary, now: number): readonly Attention[] {
  if (snoozed(thread, now)) return []
  if (thread.inbox?.length) return thread.inbox
  return due(thread, now) ? [{ thread: thread.id, title: thread.state === 'failed' ? '执行失败' : '提醒时间已到' }] : []
}

function two(n: number) { return String(n).padStart(2, '0') }
function time(date: Date) { return date.getHours() + ':' + two(date.getMinutes()) }

export function localDateTime(date: Date) {
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate()) +
    'T' + two(date.getHours()) + ':' + two(date.getMinutes())
}

export function reminderLabel(until: string, now: number) {
  if (until === 'forever') return '无限期'
  const date = new Date(until)
  const today = new Date(now)
  if (date.toDateString() === today.toDateString()) return time(date)
  today.setDate(today.getDate() + 1)
  if (date.toDateString() === today.toDateString()) return '明天 ' + time(date)
  return (date.getMonth() + 1) + '/' + date.getDate() + ' ' + time(date)
}

export function reminderOptions(now: number) {
  const today = new Date(now)
  // Hours are elapsed time. Tomorrow and Monday are local calendar days,
  // even on a weekend containing a daylight saving change.
  const at = (days: number, hour: number) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hour)
  const hour = 3600_000
  const choices: { label: string, detail: string, until: string }[] = []
  function add(label: string, when: Date, prefix = '') {
    const until = when.toISOString()
    if (when.getTime() > now && !choices.some(option => option.until === until))
      choices.push({ label, detail: prefix + time(when), until })
  }
  add('1 小时后', new Date(now + hour))
  add('3 小时后', new Date(now + 3 * hour))
  add('今天晚上', at(0, 18))
  add('明天', at(1, 9))
  add('下周', at(8 - (today.getDay() || 7), 9), '周一 ')
  return choices
}
