import type { Frame, Typography, ZoomStep, densities } from './appearance'
export interface Machine {
  id: string
  name: string
  os: string
  arch: string
  home: string
}

export interface Attention {
  truncated?: boolean
  thread: string
  title: string
  request?: {
    id: string
    kind: 'permission' | 'question'
    at?: string
    title: string
    detail?: string
    questions?: { id: string, text: string }[]
  }
}

export interface Settings {
  model?: string
  effort?: string
  permission?: string
}

export type ForkMode = 'branch' | 'side' | 'edit'

export interface Summary {
  id: string
  parent?: string
  sideOf?: string
  canRevise?: boolean
  nativeAgent?: boolean
  forkMode?: ForkMode
  canFork?: boolean
  forkedFrom?: string
  forkSeq?: number
  name: string
  harness: string
  cwd: string
  instance: string
  color?: string
  model: string
  state: string
  loaded: boolean
  status: string
  inbox?: Attention[]
  queue?: { id: string, text: string, count: number, steering?: boolean }
  turn: number
  activity: string
  // When the latest turn started or ended, or the thread was created.
  turnAt?: string
  pinned: boolean
  order: number
  archived: boolean
  archivedAt?: string
  snoozedUntil?: string
  triageVersion?: number
  replyAt?: string
  settings: Settings
  effective: Settings
}

export interface Index {
  threads: Summary[]
  inbox: Attention[]
}

export type ImagePart = { kind: 'image', id: string, name: string, path?: string }
export type Chip =
  | { kind: 'thread', id: string }
  | { kind: 'file' | 'directory', path: string }
  | { kind: 'skill', name: string, path: string }
  | { kind: 'tool', name: string, server: string }
export type Inline = { kind: 'text', text: string } | Chip
export type Part = Inline | ImagePart

export interface PendingInput {
  id: string
  text: string
  parts?: Part[]
  sentAt: string
  steer?: boolean
  truncated?: boolean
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
  | { t: 'status', topic: 'index', data: Status }
  | { t: 'ev', topic: string, seq: number, ev: Summary | ThreadEvent }
  | { t: 'pending', topic: string, data: PendingInput | null }
  | { t: 'delta', topic: string, item: string, off: number, text: string, reasoning?: boolean }
  | { t: 'reset', topic: string }
  | { t: 'connection', state: 'connecting' | 'online' | 'reconnecting', machine?: Machine, error?: string }

export interface Instance {
  id: string, harness: string, name?: string, color?: string
  defaults?: Settings, disabledModels?: string[]
}
export interface Status { version: string, instances: Instance[], default: string }

export interface Preferences {
  theme: 'system' | 'light' | 'dark'
  density: keyof typeof densities
  // Whether a click on a conversation keeps the one in view, as another tab.
  tabs: boolean
  frame: Frame
  zoom: number
  typography: Typography
  machines: string[]
}
export type PreferenceChange = { theme: Preferences['theme'] } | { density: Preferences['density'] } | { tabs: boolean }
  | { frame: Frame } | { zoomBy: ZoomStep } | { typography: Partial<Typography> }
  | { add: string } | { remove: string }
export interface AppInfo { version: string, home: string, log: string }
export interface ConfigInstance extends Instance {
  name: string, color: string, configDir: string, builtin: boolean, threads: number
  firstLineTitle?: boolean, titleModel?: string
}
export interface Config {
  home: string, path: string, version: string, instances: ConfigInstance[]
  default: string, wakeBudget: number, archiveAfterDays: number, idleUnloadSeconds: number
}

// Bind commands to a ledger across the renderer/main boundary. Draft saves
// also keep a stable id to replay an unacknowledged write after a restart.
export interface CommandTarget { machine: string, id?: string }

export interface Bounds { x: number, y: number, width: number, height: number }
// To a small window on the desktop, by the name it was opened with.
export interface DeskChange {
  name: string, bounds?: Bounds
  // How small the user can make it. Without this, it has one size.
  least?: { width: number, height: number }
  opacity?: number, show?: boolean, focus?: boolean, close?: boolean
}

export type MainMessage =
  | { t: 'prepare-close', attempt: number }
  | { t: 'init', mac: boolean, preferences: Preferences, info: AppInfo }
  | { t: 'update', host: string, update: Update }
  | { t: 'res', id: number, ok: boolean, result?: unknown, error?: string, uncertain?: boolean }
  // The user or the system has moved a small window, or wants it closed.
  | { t: 'desk', name: string, bounds?: Bounds, area?: Bounds }

// Renderer → main. Main forwards allowlisted ops; lumid validates arguments.
export type ToMain =
  | { t: 'prepared', attempt: number, reason?: string }
  | { t: 'preferences', id: number, change: PreferenceChange }
  | { t: 'install', id: number, host: string }
  | { t: 'open-home', id: number }
  | { t: 'cmd', id: number, host: string, op: string, args: object, target?: CommandTarget }
  | { t: 'upload', id: number, host: string, machine: string, name: string, data: ArrayBuffer }
  | { t: 'views', host: string, machine: string, views: string[] }
  | { t: 'sub', host: string, topic: string, tail?: number }
  | { t: 'unsub', host: string, topic: string }
  | { t: 'desk' } & DeskChange
  | { t: 'front' } // the main window
  | { t: 'open', url: string } // http(s) links open in the system browser
