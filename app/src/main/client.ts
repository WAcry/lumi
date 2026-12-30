import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { Machine, Snapshot, TerminalFrame, Update } from '../shared/messages'
import { control, Decoder, frame } from './frames'
import type { Transport } from './transport'

type Packet =
  | (Exclude<Update, { t: 'connection' }> & { gen: number })
  | { t: 'welcome', protocol: number, machine: Machine }
  | { t: 'ping' }
  | { t: 'res', id: string, ok: boolean, result?: unknown, error?: { message: string } }
  | { t: 'error', error: { message: string }, channel?: number }
  | { t: 'error', error: { message: string }, topic: string, gen: number }

interface Pending {
  frames: Buffer[]
  terminal: boolean
  finish(error?: Error, result?: unknown): void
}

interface Topic {
  gen?: number
  tail?: number
  seq?: number
  first?: number
  pages?: Snapshot['data']
  offsets: Map<string, number>
}

function merge(first: Topic['pages'], page: Snapshot['data']) {
  if (!first) return page
  if (Array.isArray(first) && Array.isArray(page)) {
    for (const event of page) first.push(event)
  } else if (!Array.isArray(first) && !Array.isArray(page)) {
    first.threads.push(...page.threads)
    first.inbox.push(...page.inbox)
  } else {
    throw new Error('inconsistent snapshot pages')
  }
  return first
}

export class Client {
  private topics = new Map<string, Topic>()
  private generation = 0
  private pending = new Map<string, Pending>()
  private machine?: Machine
  private transport?: Transport
  private online = false
  private channels = new Set<number>()
  private refreshing = false
  private idle?: NodeJS.Timeout
  private retry?: NodeJS.Timeout
  private delay = 250

  constructor(private dial: () => Transport, private emit: (update: Update) => void,
    private terminal?: (frame: TerminalFrame) => void) {}

  input(channel: number, bytes: Uint8Array) {
    if (!this.online || !Number.isInteger(channel) || channel <= 0 || channel >= 0xffffffff ||
      !(bytes instanceof Uint8Array)) return
    const chunk = (1 << 20) - 4
    for (let i = 0; i < bytes.length; i += chunk) {
      this.transport!.output.write(frame(channel, Buffer.from(bytes.subarray(i, i + chunk))))
    }
  }

  // A single read can contain the open reply and its first repaint. Post
  // the reply's Promise callback first, before handing bytes to the port.
  private output(data: TerminalFrame) {
    const transport = this.transport
    queueMicrotask(() => { if (this.transport === transport) this.terminal?.(data) })
  }

  reconnectNow() {
    if (this.transport) {
      this.transport.close()
      this.transport = undefined
      this.reconnect()
    }
    clearTimeout(this.retry)
    this.delay = 250
    this.start()
  }

  start() {
    this.emit({ t: 'connection', state: 'connecting' })
    this.connect()
  }

  // tail limits a thread snapshot to its last events. Resubscribing after a
  // reconnect resumes from the cursor; tail only matters for fresh snapshots.
  subscribe(topic: string, tail?: number) {
    if (this.topics.has(topic)) return
    const sub: Topic = { tail, offsets: new Map() }
    this.topics.set(topic, sub)
    this.sendSubscription(topic, sub)
  }

  private sendSubscription(topic: string, sub: Topic) {
    if (!this.online) return
    sub.gen = ++this.generation
    this.transport!.output.write(control({ t: 'sub', topic, gen: sub.gen, since: sub.seq, tail: sub.tail }))
  }

  unsubscribe(topic: string) {
    if (!this.topics.delete(topic)) return
    if (this.online) this.transport!.output.write(control({ t: 'unsub', topic }))
  }

  async upload(name: string, data: ArrayBuffer) {
    if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > 20 << 20) {
      throw new Error('图片大小应在 1 字节到 20 MiB 之间')
    }
    const bytes = Buffer.from(data)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return this.command('blob.put', { name, size: bytes.length, sha256 }, bytes)
  }

  command(op: string, args: object, upload?: Buffer): Promise<unknown> {
    if (!this.online) return Promise.reject(new Error('尚未连接'))
    const id = randomUUID()
    const frames: Buffer[] = []
    try { frames.push(control({ t: 'cmd', id, op, args })) } catch (err) { return Promise.reject(err) }
    // Queue the whole upload synchronously. Reconnect replays the same id and frames.
    const chunk = (1 << 20) - 4
    if (upload) for (let i = 0; i < upload.length; i += chunk) {
      frames.push(frame(0xffffffff, upload.subarray(i, i + chunk)))
    }
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, result?: unknown) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (!error && op === 'term.open' && typeof result === 'number') this.channels.add(result)
        if (op === 'term.close' && 'channel' in args) this.channels.delete(Number(args.channel))
        if (error) reject(error)
        else resolve(result)
      }
      const timer = setTimeout(() => finish(new Error('操作超时，不确定是否已生效')), 120_000)
      this.pending.set(id, { frames, finish, terminal: op.startsWith('term.') })
      for (const bytes of frames) this.transport!.output.write(bytes)
    })
  }

  close() {
    clearTimeout(this.retry)
    clearTimeout(this.idle)
    const old = this.transport
    this.transport = undefined
    this.online = false
    old?.close()
    for (const command of this.pending.values()) command.finish(new Error('连接已关闭'))
  }

  private connect() {
    let transport: Transport
    try {
      transport = this.dial()
    } catch (err) {
      this.reconnect(String(err))
      return
    }
    this.transport = transport
    const lost = (err?: Error) => {
      if (this.transport !== transport) return
      this.transport = undefined
      clearTimeout(this.idle)
      transport.close()
      this.reconnect(err?.message)
    }
    const decoder = new Decoder()
    const armDeadline = () => {
      clearTimeout(this.idle)
      this.idle = setTimeout(() => lost(new Error('连接 30 秒没有响应')), 30_000)
    }
    armDeadline()
    transport.input.on('error', lost).once('end', lost).once('close', lost)
    transport.output.on('error', lost)
    transport.input.on('data', (chunk: Buffer) => {
      if (this.transport !== transport) return
      try {
        decoder.push(chunk, (channel, payload) => {
          armDeadline()
          if (channel === 0) this.receive(JSON.parse(payload.toString('utf8')))
          else if (!this.online) throw new Error('expected welcome')
          else if (channel !== 0xffffffff) this.output({ channel, bytes: new Uint8Array(payload) })
        })
      } catch (err) {
        lost(err as Error)
      }
    })
    transport.output.write(control({
      t: 'hello', protocol: [1, 1], client: 'lumi/0.1.0', device: hostname(),
    }))
  }

  private reconnect(error?: string) {
    this.online = false
    // Cursor replay has no end marker. When live channels were lost, get
    // an authoritative loaded/starting state before reopening any of them.
    const index = this.topics.get('index')
    if (index && this.channels.size) {
      index.seq = undefined
      this.refreshing = true
    }
    this.channels.clear()
    for (const sub of this.topics.values()) {
      // Only completed snapshots advance seq. lumid replays the entire
      // transient prefix (off=0) even when resuming from a retained cursor.
      sub.pages = undefined
      sub.offsets.clear()
    }
    for (const command of this.pending.values()) {
      if (command.terminal) command.finish(new Error('终端已断开'))
    }
    this.emit({ t: 'connection', state: 'reconnecting', machine: this.machine, error })
    this.retry = setTimeout(() => this.connect(), this.delay)
    this.delay = Math.min(15_000, this.delay * 2)
  }

  private receive(m: Packet) {
    const out = this.transport!.output
    const sub = 'topic' in m ? this.topics.get(m.topic) : undefined
    // Pages and errors from a previous subscription can still be in flight.
    if ('topic' in m && (!sub || m.gen !== sub.gen)) return
    if (m.t === 'error') {
      if (!('channel' in m) || !m.channel) throw new Error(m.error.message)
      this.channels.delete(m.channel)
      this.output({ channel: m.channel, error: m.error.message })
      return
    }
    if (!this.online) {
      if (m.t !== 'welcome' || m.protocol !== 1 || !m.machine?.id) throw new Error('invalid welcome')
      if (this.machine && this.machine.id !== m.machine.id) {
        // A host alias can point to a different ledger after reconnecting.
        for (const command of this.pending.values()) command.finish(new Error('目标 Lumi 已重置或更换，原操作的结果未知'))
        for (const topic of this.topics.keys()) this.reset(topic)
      }
      this.machine = m.machine
      this.online = true
      this.delay = 250
      if (!this.refreshing) this.emit({ t: 'connection', state: 'online', machine: m.machine })
      for (const [topic, sub] of this.topics) this.sendSubscription(topic, sub)
      for (const command of this.pending.values()) {
        for (const bytes of command.frames) out.write(bytes)
      }
      return
    }
    if (m.t === 'ping') {
      out.write(control({ t: 'pong' }))
      return
    }
    if (m.t === 'res') {
      this.pending.get(m.id)?.finish(m.ok ? undefined : new Error(m.error?.message ?? '命令失败'), m.result)
      return
    }
    if (!sub) return
    switch (m.t) {
      case 'status': this.emit(m); break
      case 'snapshot':
        if (!sub.pages) sub.first = m.first
        sub.pages = merge(sub.pages, m.data)
        if (m.more) return
        sub.seq = m.seq
        sub.offsets.clear()
        this.emit({ ...m, first: sub.first, data: sub.pages })
        sub.pages = undefined
        if (m.topic === 'index' && this.refreshing) {
          this.refreshing = false
          this.emit({ t: 'connection', state: 'online', machine: this.machine })
        }
        break
      case 'ev':
        if (sub.seq === undefined) return
        if (m.seq > sub.seq + 1) return this.reset(m.topic)
        if (m.seq <= sub.seq) return
        sub.seq = m.seq
        if ('kind' in m.ev) {
          if (m.ev.kind === 'message' && m.ev.item) sub.offsets.delete(m.ev.item)
          if (m.ev.kind === 'turn.completed' || m.ev.kind === 'exited') sub.offsets.clear()
        }
        this.emit(m)
        break
      case 'delta': {
        if (sub.seq === undefined) return
        const offset = sub.offsets.get(m.item) ?? 0
        if (m.off < offset) return
        if (m.off > offset) return this.reset(m.topic)
        sub.offsets.set(m.item, offset + Buffer.byteLength(m.text))
        this.emit(m)
        break
      }
      case 'reset':
        this.reset(m.topic)
    }
  }

  private reset(topic: string) {
    const sub: Topic = { tail: this.topics.get(topic)?.tail, offsets: new Map() }
    this.topics.set(topic, sub)
    this.emit({ t: 'reset', topic })
    this.sendSubscription(topic, sub)
  }
}
