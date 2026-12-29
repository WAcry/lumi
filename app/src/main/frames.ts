const maxFrame = 1 << 20

export function frame(channel: number, payload: Buffer) {
  if (payload.length + 4 > maxFrame) throw new Error('frame exceeds 1 MiB')
  const bytes = Buffer.allocUnsafe(8 + payload.length)
  bytes.writeUInt32BE(4 + payload.length)
  bytes.writeUInt32BE(channel, 4)
  payload.copy(bytes, 8)
  return bytes
}

export function control(packet: object) {
  return frame(0, Buffer.from(JSON.stringify(packet)))
}

// Read exactly one length and body at a time. A pipe read may contain any
// fraction or number of frames, including a split inside a UTF-8 character.
export class Decoder {
  private header = Buffer.alloc(4)
  private target = this.header
  private used = 0

  push(chunk: Buffer, receive: (channel: number, data: Buffer) => void) {
    let pos = 0
    while (pos < chunk.length) {
      const n = chunk.copy(this.target, this.used, pos)
      this.used += n
      pos += n
      if (this.used < this.target.length) continue
      this.used = 0
      if (this.target === this.header) {
        const size = this.header.readUInt32BE()
        if (size < 4 || size > maxFrame) throw new Error('invalid frame length: ' + size)
        this.target = Buffer.allocUnsafe(size)
      } else {
        const body = this.target
        this.target = this.header
        receive(body.readUInt32BE(), body.subarray(4))
      }
    }
  }
}
