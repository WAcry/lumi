import { useId, useState } from 'react'
import { MessageCircleQuestion, ShieldQuestion } from 'lucide-react'
import { requestLabels } from '../../shared/sidebar'
import type { Prompt, Question } from '../threadStore'

export interface Resolution { allow: boolean, message?: string, answers?: Record<string, string> }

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
    <input type="text" placeholder={options?.length ? '其他回答…' : '输入回答…'} aria-label={text} value={custom}
      onChange={e => update(multi ? selected : [], e.target.value)} />
  </fieldset>
}

export function RequestCard({ prompt, resolve }: {
  prompt: Prompt, resolve: (resolution: Resolution, outcome: string) => Promise<void>
}) {
  const [message, setMessage] = useState('')
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [pending, setPending] = useState(false)
  const question = prompt.kind === 'question'
  const missing = question ? prompt.questions?.findIndex((q, i) => !answers[q.id || String(i)]) ?? -1 : -1
  const trust = prompt.kind === 'trust'
  const labels = requestLabels(prompt)
  async function send(allow: boolean) {
    setPending(true)
    try {
      await resolve(question ? { allow, answers } : { allow, message: !allow && message.trim() || undefined },
        !allow ? '已拒绝' : question ? '已回答' : labels.done)
    } finally {
      setPending(false)
    }
  }
  return <section className="decision">
    <div className="decision-title">
      {question ? <MessageCircleQuestion /> : <ShieldQuestion />}
      {question ? '等你回答' : labels.allow === '信任' ? '请求信任' : '等你批准'}
    </div>
    {question ? prompt.questions?.map((q, i) => {
      const id = q.id || String(i)
      return <Field key={id} question={q} change={value => setAnswers({ ...answers, [id]: value })} />
    })
      : <>
        <strong>{labels.text}</strong>
        {prompt.detail && <div className="detail">{prompt.detail}</div>}
      </>}
    <div className="decision-controls">
      {!question && <>
        {!trust && <input type="text" aria-label="拒绝原因" placeholder="拒绝原因（选填）" value={message}
          onChange={e => setMessage(e.target.value)} />}
        <button disabled={pending} onClick={() => send(false)}>拒绝</button>
      </>}
      <button className="confirm" disabled={pending} aria-disabled={missing >= 0 || undefined}
        onClick={e => {
          // Keep the command bar's focus target keyboard reachable.
          if (missing < 0) return void send(true)
          const fields = e.currentTarget.closest('.decision')?.querySelectorAll('fieldset')
          fields?.[missing]?.querySelector('input')?.focus()
        }}>{question ? '提交回答' : labels.allow}</button>
    </div>
  </section>
}
