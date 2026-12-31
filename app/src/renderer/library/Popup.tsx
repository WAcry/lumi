import { useLayoutEffect, useRef, type ReactNode } from 'react'

export type Point = { x: number, y: number }
export function at(button: HTMLElement): Point {
  const box = button.getBoundingClientRect()
  return { x: box.left, y: box.bottom + 4 }
}

export function Popup({ label, point, children, close, wide }: {
  label: string, point: Point, children: ReactNode, close(): void, wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    function fit() {
      const top = (document.querySelector('.drag-region')?.clientHeight ?? 0) + 5
      dialog.style.left = Math.max(8, Math.min(point.x, innerWidth - dialog.offsetWidth - 8)) + 'px'
      dialog.style.top = Math.max(top, Math.min(point.y, innerHeight - dialog.offsetHeight - 8)) + 'px'
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(dialog)
    window.addEventListener('resize', fit)
    dialog.querySelector<HTMLElement>('input,button:enabled')?.focus({ preventScroll: true })
    return () => { observer.disconnect(); window.removeEventListener('resize', fit) }
  }, [point, label])
  return <dialog ref={ref} className="library-popup" aria-label={label} data-wide={wide}
    onPointerDown={e => { if (e.target === ref.current) close() }}
    onCancel={e => { e.preventDefault(); close() }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.target instanceof HTMLInputElement || !['ArrowDown', 'ArrowUp'].includes(e.key)) return
      e.preventDefault()
      const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
      buttons[(i + buttons.length + (e.key === 'ArrowDown' ? 1 : -1)) % buttons.length]?.focus()
    }}>
    <div>{children}</div>
  </dialog>
}
