import { useState } from 'react'
import { ArrowUp, Square } from 'lucide-react'
import type { Summary } from '../../shared/messages'
import type { Bridge } from '../bridge'

export function Composer({ bridge, host, thread }: { bridge: Bridge, host: string, thread: Summary }) {
  const [text, setText] = useState('')
  const [pending, setPending] = useState(false)
  const running = thread.state === 'running'
  async function submit(stop: boolean) {
    if (pending || !stop && !text.trim()) return
    setPending(true)
    try {
      if (stop) await bridge.command(host, 'thread.interrupt', { thread: thread.id, turn: thread.turn })
      else {
        await bridge.command(host, 'thread.send', { to: thread.id, message: text })
        setText(value => value === text ? '' : value)
      }
    } catch (error) {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: (error as Error).message }))
    } finally {
      setPending(false)
    }
  }
  return <div className="plain-composer">
    <textarea rows={1} aria-label="消息" placeholder="发送消息…" value={text}
      onChange={e => setText(e.target.value)}
      onKeyDown={e => {
        if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
        e.preventDefault()
        submit(false)
      }} />
    <button disabled={pending || !running && !text.trim()} aria-label={running ? '停止' : '发送'}
      title={running ? '停止' : '发送'} onClick={() => submit(running)}>
      {running ? <Square size={12} fill="currentColor" /> : <ArrowUp />}
    </button>
  </div>
}
