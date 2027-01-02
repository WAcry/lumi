// React learns from pointerout that the pointer has left something. Chromium
// sends none if the element under the pointer has just been removed, like a
// button that goes away when it is clicked. The element left first says it then.
export function reportLeaving(document: Document) {
  let over: Element | undefined
  document.addEventListener('pointerover', e => { over = e.target as Element }, true)
  document.addEventListener('pointerleave', e => {
    if (!over || over.isConnected) return
    over = undefined
    const { relatedTarget, buttons, pointerType } = e
    e.target!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget, buttons, pointerType }))
  }, true)
}
