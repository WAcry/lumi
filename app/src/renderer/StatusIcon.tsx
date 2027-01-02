import type { ReactNode } from 'react'
import { Bell, CircleAlert, CircleDashed, CirclePause, LoaderCircle } from 'lucide-react'

const icons = {
  attention: Bell, error: CircleAlert, running: LoaderCircle, interrupted: CirclePause, starting: CircleDashed,
}

// One mark for the state of a conversation, the same everywhere. A dot always
// means something new to read. Without news there is no mark at all.
export function StatusIcon({ icon, size = 13, rest }: { icon: string, size?: number, rest?: ReactNode }) {
  const Icon = icons[icon as keyof typeof icons]
  return Icon ? <Icon className="status-icon" data-icon={icon} size={size} strokeWidth={2.1} />
    : icon === 'unread' ? <span className="status-icon new" data-icon={icon} /> : rest
}
