import { useRef, type PointerEvent } from 'react'

interface Props {
  className: string
  label: string
  min: number
  max?: number
  width?: number
  measure(handle: HTMLElement): (delta: number) => void
  reset(): void
  onDragging?(value: boolean): void
}

export function ResizeHandle({ className, label, min, max, width, measure, reset, onDragging }: Props) {
  // Measure once, preserving the exact grab point within the hit target.
  const drag = useRef<{ x: number, delta: number, apply(delta: number): void }>(undefined)
  function move(e: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (!start || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const delta = e.clientX - start.x
    if (delta === start.delta) return
    start.delta = delta
    start.apply(delta)
  }
  return <div className={className} role="separator" aria-label={label} tabIndex={0}
    aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    title="拖动调整宽度，双击还原"
    onPointerDown={e => {
      if (e.button !== 0 || !e.isPrimary) return
      e.currentTarget.setPointerCapture(e.pointerId)
      drag.current = { x: e.clientX, delta: 0, apply: measure(e.currentTarget) }
      onDragging?.(true)
    }}
    onPointerMove={move}
    onPointerUp={move}
    onLostPointerCapture={() => {
      drag.current = undefined
      onDragging?.(false)
    }}
    onKeyDown={e => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.nativeEvent.isComposing) return
      if (e.key === 'Enter') reset()
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        measure(e.currentTarget)((e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 48 : 12))
      } else return
      e.preventDefault()
    }}
    onDoubleClick={reset}
  />
}
