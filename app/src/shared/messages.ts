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
    questions?: { id?: string, text: string }[]
  }
}

export interface Settings {
  model?: string
  effort?: string
  permission?: string
}

export interface Summary {
  id: string
  parent?: string
  name: string
  harness: string
  cwd: string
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
  // Thread snapshots: the first event's seq (0 when empty). With tail, history
  // before it is fetched with thread.page.
  first?: number
  more?: boolean
  turn?: number
  data: Index | ThreadEvent[]
}

export type Update = Snapshot
  | { t: 'ev', topic: string, seq: number, ev: Summary | ThreadEvent }
  | { t: 'delta', topic: string, item: string, off: number, text: string }
  | { t: 'reset', topic: string }
  | { t: 'connection', state: 'connecting' | 'online' | 'reconnecting', machine?: Machine, error?: string }

export interface Instance { id: string, harness: string, terminal: boolean, name?: string, color?: string }
export interface Status { instances: Instance[], default: string }

export type TerminalFrame = { channel: number } & ({ bytes: Uint8Array } | { error: string })

export type MainMessage =
  | { t: 'terminal', host: string, frame: TerminalFrame }
  | { t: 'init', mac: boolean, hosts: string[] }
  | { t: 'update', host: string, update: Update }
  | { t: 'res', id: number, ok: boolean, result?: unknown, error?: string }

// Renderer → main. Main forwards allowlisted ops; lumid validates arguments.
export type ToMain =
  | { t: 'terminal', host: string, channel: number, bytes: Uint8Array }
  | { t: 'cmd', id: number, host: string, op: string, args: object }
  | { t: 'upload', id: number, host: string, name: string, data: ArrayBuffer }
  | { t: 'sub', host: string, topic: string, tail?: number }
  | { t: 'unsub', host: string, topic: string }
  | { t: 'open', url: string } // http(s) links open in the system browser
