import { Bell, CircleAlert, CircleDashed, CirclePause, LoaderCircle } from 'lucide-react'

const icons = {
  attention: Bell, error: CircleAlert, running: LoaderCircle, interrupted: CirclePause, starting: CircleDashed,
}

// The instance's dot, replaced by a symbol when the state needs noticing.
export function StatusIcon({ icon, size = 13 }: { icon: string, size?: number }) {
  const Icon = icons[icon as keyof typeof icons]
  return Icon ? <Icon className="status-icon" data-icon={icon} size={size} /> : <span className="dot" />
}
