export interface Machine {
  id: string
  name: string
  os: string
  arch: string
}

export interface Attention {
  thread: string
  title: string
  request?: {
    id: string
    kind: 'permission' | 'trust' | 'question'
    title: string
    detail?: string
    questions?: { text: string }[]
  }
}

interface Settings {
  model?: string
  effort?: string
  permission?: string
}

export interface Summary {
  id: string
  parent?: string
  name: string
  harness: string
  instance?: string
  color?: string
  model?: string
  state: string
  loaded: boolean
  status: string
  inbox?: Attention[]
  turn: number
  activity?: string
  pinned?: boolean
  order?: number
  archived?: boolean
  unread?: boolean
  settings?: Settings
  effective?: Settings
}

export interface Index {
  threads: Summary[]
  inbox: Attention[]
}

export interface ThreadEvent {
  kind: string
  item?: string
  [key: string]: unknown
}

export type Snapshot = {
  t: 'snapshot'
  topic: string
  seq: number
  more?: boolean
  turn?: number
  data: Index | ThreadEvent[]
}

export type Update = Snapshot
  | { t: 'ev', topic: string, seq: number, ev: Summary | ThreadEvent }
  | { t: 'delta', topic: string, item: string, off: number, text: string }
  | { t: 'reset', topic: string }
  | { t: 'connection', state: 'connecting' | 'online' | 'reconnecting', machine?: Machine, error?: string }

export interface Appearance {
  accent: string
  colors: Record<string, string>
}

export type MainMessage =
  | { t: 'init', mac: boolean, appearance: Appearance, hosts: string[] }
  | { t: 'update', host: string, update: Update }
  | { t: 'error', message: string }

export type Action = { host: string } & (
  | { op: 'request.resolve', request: string, allow: boolean }
  | { op: 'thread.archive', thread: string, archived: boolean }
  | { op: 'thread.pin', thread: string, pinned: boolean, order: number }
  | { op: 'thread.rename', thread: string, name: string }
  | { op: 'thread.stop', thread: string }
)
