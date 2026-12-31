import { createHash, randomUUID } from 'node:crypto'
import type { CommandTarget, Machine, Snapshot, Update } from '../shared/messages'
import { control, Decoder, frame } from './frames'
import type { Transport } from './transport'

const protocolVersion = 3

// A disconnected request may have committed before its reply was lost.
export class Unconfirmed extends Error {}

type Packet =
  | (Exclude<Update, { t: 'connection' }> & { gen: number })
  | { t: 'welcome', protocol: number, machine: Machine }
  | { t: 'ping' }
  | { t: 'res', id: string, ok: boolean, result?: unknown, error?: { message: string } }
  | { t: 'error', error: { code?: string, message: string } }
  | { t: 'error', error: { message: string }, topic: string, gen: number }

interface Pending {
  frames: Buffer[]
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
  private idle?: NodeJS.Timeout
  private retry?: NodeJS.Timeout
  private delay = 250

  constructor(private dial: () => Transport, private emit: (update: Update) => void, private device: string) {}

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

  views(machine: string, views: string[]) {
    if (this.online && machine === this.machine?.id) this.transport!.output.write(control({ t: 'views', views }))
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
    this.transport!.output.write(control({ t: 'sub', topic, gen: sub.gen, since: sub.seq, tail: sub.tail,
      includePending: topic.startsWith('thread/') || undefined }))
  }

  unsubscribe(topic: string) {
    if (!this.topics.delete(topic)) return
    if (this.online) this.transport!.output.write(control({ t: 'unsub', topic }))
  }

  async upload(name: string, data: ArrayBuffer, machine: string) {
    // The selected host can reconnect to a different ledger while the
    // renderer is still reading a file. Check before sending any bytes.
    if (!machine || machine !== this.machine?.id) throw new Error('目标机器已变化，请重新选择图片')
    if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > 20 << 20) {
      throw new Error('图片大小应在 1 字节到 20 MiB 之间')
    }
    const bytes = Buffer.from(data)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return this.command('blob.put', { name, size: bytes.length, sha256 }, bytes)
  }

  command(op: string, args: object, upload?: Buffer, target?: CommandTarget): Promise<unknown> {
    // An alias can change after the user confirms a destination and
    // before this process sees the command. Validate before framing it.
    const ticket = target?.id
    if (!this.online) return Promise.reject(ticket ? new Unconfirmed('尚未连接') : new Error('尚未连接'))
    if ((target || op === 'thread.create') && (!target?.machine || target.machine !== this.machine?.id)) {
      return Promise.reject(ticket ? new Unconfirmed('无法确认草稿的目标机器') : new Error('目标机器已变化，请重新选择机器'))
    }
    if (ticket !== undefined && ((op !== 'draft.put' && op !== 'prefs.put') || !/^[0-9a-f-]{36}$/.test(ticket))) {
      return Promise.reject(new Error('草稿写入标识无效'))
    }
    const id = ticket ? 'draft:' + ticket : randomUUID()
    if (this.pending.has(id)) return Promise.reject(new Unconfirmed('草稿正在保存'))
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
        if (error) reject(error)
        else resolve(result)
      }
      const timer = setTimeout(() => finish(new Unconfirmed('操作超时，不确定是否已生效')), 120_000)
      this.pending.set(id, { frames, finish })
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
    for (const command of this.pending.values()) command.finish(new Unconfirmed('连接已关闭'))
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
          if (channel !== 0) throw new Error('unexpected frame channel')
          armDeadline()
          this.receive(JSON.parse(payload.toString('utf8')))
        })
      } catch (err) {
        lost(err as Error)
      }
    })
    transport.output.write(control({
      t: 'hello', protocol: [protocolVersion, protocolVersion], client: 'lumi/0.1.0', device: this.device,
    }))
  }

  private reconnect(error?: string) {
    this.online = false
    for (const sub of this.topics.values()) {
      // Only completed snapshots advance seq. lumid replays the entire
      // transient prefix (off=0) even when resuming from a retained cursor.
      sub.pages = undefined
      sub.offsets.clear()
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
      if ('code' in m.error && m.error.code === 'protocol') throw new Error('协议版本不匹配，请更新并重启目标机器的 lumid')
      throw new Error(m.error.message)
    }
    if (!this.online) {
      if (m.t !== 'welcome' || m.protocol !== protocolVersion || !m.machine?.id) throw new Error('invalid welcome')
      if (this.machine && this.machine.id !== m.machine.id) {
        // A host alias can point to a different ledger after reconnecting.
        for (const command of this.pending.values()) command.finish(new Unconfirmed('目标 Lumi 已重置或更换，原操作的结果未知'))
        for (const topic of this.topics.keys()) this.reset(topic)
      }
      this.machine = m.machine
      this.online = true
      this.delay = 250
      this.emit({ t: 'connection', state: 'online', machine: m.machine })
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
        break
      case 'ev':
        if (sub.seq === undefined) return
        if (m.seq > sub.seq + 1) return this.reset(m.topic)
        if (m.seq <= sub.seq) return
        sub.seq = m.seq
        if ('kind' in m.ev) {
          if ((m.ev.kind === 'message' || m.ev.kind === 'reasoning' || m.ev.kind === 'request') && m.ev.item) sub.offsets.delete(m.ev.item)
          if (m.ev.kind === 'turn.completed' || m.ev.kind === 'exited') sub.offsets.clear()
        }
        this.emit(m)
        break
      case 'pending':
        if (sub.seq !== undefined) this.emit(m)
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
