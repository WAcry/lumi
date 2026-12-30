import { useState, type ReactNode } from 'react'

export function useActions() {
  const [errors, setErrors] = useState<Record<string, string>>({})
  async function run(id: string, apply: () => Promise<void>) {
    setErrors(prev => ({ ...prev, [id]: '' }))
    try {
      await apply()
      return true
    } catch (e) {
      setErrors(prev => ({ ...prev, [id]: (e as Error).message }))
      return false
    }
  }
  return { errors, run }
}

export function Row({ label, description, error, children }: {
  label: ReactNode, description?: ReactNode, error?: string, children?: ReactNode
}) {
  return <div className="setting-row">
    <div className="setting-line">
      <div className="setting-label">{label}{description && <small>{description}</small>}</div>
      {children}
    </div>
    {error && <small role="alert">{error}</small>}
  </div>
}

export function Segments<T extends string>({ label, options, value, change }: {
  label: string, options: Record<T, string>, value: T, change(value: T): void
}) {
  const values = Object.keys(options) as T[]
  return <div className="segments" role="group" aria-label={label}>
    {values.map((key, i) => <button key={key} type="button" aria-pressed={value === key}
      tabIndex={value === key ? 0 : -1} onClick={() => change(key)}
      onKeyDown={e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        const next = (i + (e.key === 'ArrowLeft' ? -1 : 1) + values.length) % values.length
        const button = e.currentTarget.parentElement!.children[next] as HTMLButtonElement
        button.focus()
        button.click()
      }}>{options[key]}</button>)}
  </div>
}
