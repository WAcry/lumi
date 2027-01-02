import { createContext, useContext } from 'react'
import { PictureInPicture2 } from 'lucide-react'
import type { ThreadRef } from '../../shared/sidebar'

// Take a conversation out of its column, to a small window or just its tag.
export const Lift = createContext<(item: ThreadRef, folded?: boolean) => void>(() => {})

export function LiftButton({ item }: { item: ThreadRef }) {
  const lift = useContext(Lift)
  return <button className="pane-lift" title="画中画 · Shift + 点击直接缩起" aria-label="画中画"
    onMouseDown={e => e.preventDefault()} onClick={e => lift(item, e.shiftKey)}><PictureInPicture2 size={15} /></button>
}
