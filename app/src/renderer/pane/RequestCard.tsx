import type { Bridge } from '../bridge'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight, MessageCircleQuestion, ShieldQuestion } from 'lucide-react'
import type { Prompt, Question, Resolution } from '../threadStore'
import { inUse } from '../windows'

function Field({ question, change }: { question: Question, change: (value: string) => void }) {
  const group = useId()
  const [selected, setSelected] = useState<string[]>([])
  const [custom, setCustom] = useState('')
  const { text, header, options, multi } = question
  function update(next: string[], free: string) {
    setSelected(next)
    setCustom(free)
    change([...next, free.trim()].filter(Boolean).join(', '))
  }
  return <fieldset>
    <legend>{header && <small>{header} · </small>}{text}{multi && <small>（可多选）</small>}</legend>
    {options?.map(({ label, description }) => <label key={label}>
      <input type={multi ? 'checkbox' : 'radio'} name={group} checked={selected.includes(label)}
        onChange={e => {
          if (!multi) update([label], '')
          else update(e.target.checked ? [...selected, label] : selected.filter(x => x !== label), custom)
        }} />
      <span>{label}{description && <small>　{description}</small>}</span>
    </label>)}
    <input type={question.secret ? 'password' : 'text'} placeholder={options?.length ? '其他回答…' : '输入回答…'} aria-label={text} value={custom}
      onChange={e => update(multi ? selected : [], e.target.value)} />
  </fieldset>
}

// A single tool input can contain megabytes of unbroken JSON. Bound
// browser line layout, prefer line breaks and preserve exact copy text.
const detailLimit = 8192
function detailPages(text: string) {
  const pages: string[] = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + detailLimit, text.length)
    if (end < text.length) {
      const newline = text.slice(start, end).lastIndexOf('\n')
      if (newline > detailLimit / 2) end = start + newline + 1
      else if (text.codePointAt(end - 1)! > 0xffff) end--
    }
    pages.push(text.slice(start, end))
    start = end
  }
  return pages
}

function LargeDetail({ text }: { text: string }) {
  const pages = useMemo(() => detailPages(text), [text])
  const [position, setPosition] = useState({ index: 0, bottom: false })
  const [copy, setCopy] = useState('复制全文')
  const box = useRef<HTMLDivElement>(null)
  const last = pages.length - 1
  const { index } = position
  useLayoutEffect(() => {
    const el = box.current!
    el.scrollTop = position.bottom ? el.scrollHeight : 0
  }, [position])
  return <div className="approval-text">
    <div className="approval-actions">
      <button aria-label="开头" title="开头" onClick={() => setPosition({ index: 0, bottom: false })}><ChevronFirst /></button>
      <button aria-label="上一段" title="上一段" disabled={!index}
        onClick={() => setPosition({ index: index - 1, bottom: false })}><ChevronLeft /></button>
      <small aria-live="polite">{index + 1} / {pages.length}</small>
      <button aria-label="下一段" title="下一段" disabled={index === last}
        onClick={() => setPosition({ index: index + 1, bottom: false })}><ChevronRight /></button>
      <button aria-label="末尾" title="末尾" onClick={() => setPosition({ index: last, bottom: true })}><ChevronLast /></button>
      <button onClick={() => inUse().navigator.clipboard.writeText(text).then(
        () => setCopy('已复制'), () => setCopy('复制失败'))}>{copy}</button>
    </div>
    <div className="detail" tabIndex={0} ref={box} onKeyDown={e => {
      const el = e.currentTarget
      if (e.key === 'PageDown' && index < last && el.scrollTop + el.clientHeight >= el.scrollHeight - 1)
        setPosition({ index: index + 1, bottom: false })
      else if (e.key === 'PageUp' && index > 0 && !el.scrollTop)
        setPosition({ index: index - 1, bottom: true })
      else return
      e.stopPropagation()
      e.preventDefault()
    }}>{pages[index]}</div>
  </div>
}

interface Props {
  responders?: string
  resolve: (resolution: Resolution, outcome: string) => Promise<void>
}

export function PendingRequest({ bridge, host, request, kind, ...props }: Props & {
  bridge: Bridge, host: string, request: string, kind: Prompt['kind']
}) {
  const [prompt, setPrompt] = useState<Prompt>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    async function read() {
      const parts: string[] = []
      let offset = 0
      while (active) {
        const page = await bridge.command<{ request: Prompt, next?: number }>(host, 'request.read', { request, offset })
        if (!active) return
        const q = page.request
        if (q.kind !== kind || q.id !== request.slice(request.indexOf('/') + 1) || q.truncated) throw Error()
        parts.push(q.detail ?? '')
        if (!page.next) {
          setPrompt({ ...q, detail: parts.join('') })
          return
        }
        if (page.next <= offset) throw Error()
        offset = page.next
      }
    }
    read().catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [bridge, host, request, kind, attempt])
  if (prompt) return <RequestCard {...props} prompt={prompt} />
  return <div className="notice">{failed
    ? <button onClick={() => { setFailed(false); setAttempt(v => v + 1) }}>未能读取完整内容，重试</button>
    : '正在读取完整内容…'}</div>
}

export function RequestCard({ prompt, responders, resolve }: Props & { prompt: Prompt }) {
  const [message, setMessage] = useState('')
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [pending, setPending] = useState(false)
  const question = prompt.kind === 'question'
  const missing = question ? prompt.questions?.findIndex(q => !answers[q.id]) ?? -1 : -1
  async function send(allow: boolean) {
    setPending(true)
    try {
      await resolve(question ? { allow, answers } : { allow, message: !allow && message.trim() || undefined },
        !allow ? '已拒绝' : question ? '已回答' : '已允许')
    } finally {
      setPending(false)
    }
  }
  return <section className="decision" onKeyDown={e => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.repeat || e.nativeEvent.isComposing) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.querySelector<HTMLButtonElement>('.confirm')!.click()
  }}>
    <div className="decision-title">
      {question ? <MessageCircleQuestion /> : <ShieldQuestion />}
      {!question ? '等你批准' : responders ? '已转给 ' + responders : prompt.async ? '可以稍后回答' : '等你回答'}
    </div>
    {question && prompt.agent && <strong>{prompt.agent}</strong>}
    {question ? prompt.questions?.map(q =>
      <Field key={q.id} question={q} change={value => setAnswers({ ...answers, [q.id]: value })} />)
      : <>
        <strong>{prompt.title}</strong>
        {prompt.detail && (prompt.detail.length > detailLimit
          ? <LargeDetail text={prompt.detail} />
          : <div className="detail">{prompt.detail}</div>)}
      </>}
    <div className="decision-controls" data-ready={missing < 0 || undefined}>
      {!question && <>
        <input type="text" aria-label="拒绝原因" placeholder="拒绝原因（选填）" value={message}
          onChange={e => setMessage(e.target.value)} />
        <button disabled={pending} onClick={() => send(false)}>拒绝</button>
      </>}
      <button className="confirm" title="Ctrl / ⌘ + Enter" disabled={pending} aria-disabled={missing >= 0 || undefined}
        onClick={e => {
          // Keep the command bar's focus target keyboard reachable.
          if (missing < 0) return void send(true)
          const fields = e.currentTarget.closest('.decision')?.querySelectorAll('fieldset')
          fields?.[missing]?.querySelector('input')?.focus()
        }}>{question ? '提交回答' : '允许'}</button>
    </div>
  </section>
}
