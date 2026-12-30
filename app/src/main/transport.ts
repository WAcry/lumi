import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import { homedir, userInfo } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import type { Readable, Writable } from 'node:stream'

export interface Transport {
  input: Readable
  output: Writable
  close(): void
}

const defaultHome = join(homedir(), '.lumi')
export const home = resolve(process.env.LUMI_HOME || defaultHome)

export function pipeName(path: string, username: string, standard = defaultHome) {
  const pipe = '\\\\.\\pipe\\lumid-' + win32.basename(username)
  if (path.toLowerCase() === standard.toLowerCase()) return pipe
  const suffix = createHash('sha256').update(path.toLowerCase()).digest('hex').slice(0, 16)
  return pipe + '-' + suffix
}

export function address(path = home) {
  return process.platform === 'win32'
    ? pipeName(path, userInfo().username)
    : join(path, 'lumid.sock')
}

export function validHost(value: unknown): value is string {
  return typeof value === 'string' && !!value && !/^-|[\s\0]/.test(value)
}

// Empty host is always local.
export function hosts(remotes: string[]) {
  return ['', ...new Set(remotes.filter(validHost))]
}

// Keep these arguments and the numeric sort in sync with internal/remote.Dial.
const binDir = '"${LUMI_HOME:-$HOME/.lumi}/bin"'
export const attach = `v=$(for bin in ${binDir}/*/lumid; do
 if test -x "$bin"; then v=$(basename "$(dirname "$bin")"); printf '%s\\n' "$v"; fi
done | grep -E '^[0-9]+\\.[0-9]+\\.[0-9]+$' | sort -t. -k1,1nr -k2,2nr -k3,3nr | head -n1)
exec ${binDir}/"\${v:-0.1.0}/lumid" attach`

export function sshArgs(host: string) {
  if (!validHost(host)) throw new Error('invalid SSH host')
  return ['-T', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', host, attach]
}

export function dial(host: string, binary: string) {
  let started = false
  return (): Transport => {
    if (host) {
      const ssh = spawn(process.env.LUMI_SSH || 'ssh', sshArgs(host), {
        windowsHide: true,
      })
      // stdout EOF can precede the last diagnostic. Wait for both streams.
      const input = new PassThrough()
      let error = ''
      ssh.stderr.setEncoding('utf8').on('data', chunk => { error = (error + chunk).slice(-4096) })
      ssh.stdout.pipe(input, { end: false })
      ssh.stdout.on('error', err => input.destroy(err))
      ssh.on('error', err => input.destroy(err))
      ssh.once('close', code => {
        if (code && error.trim()) input.destroy(new Error(error.trim()))
        else input.end()
      })
      return {
        input, output: ssh.stdin,
        close() { input.destroy(); ssh.stdin.destroy(); ssh.stdout.destroy(); ssh.kill() },
      }
    }

    const socket = createConnection(address())
    // One launch per outage. The normal reconnect timer also covers the
    // interval between --detach starting and the daemon accepting clients.
    let connected = false
    socket.once('connect', () => {
      connected = true
      started = false
    })
    socket.once('error', () => {
      if (connected || started) return
      started = true
      const serve = spawn(binary, ['serve', '--detach'], {
        stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true, env: { ...process.env, LUMI_HOME: home },
      })
      serve.on('error', err => console.error('lumid:', err.message))
    })
    return { input: socket, output: socket, close: () => socket.destroy() }
  }
}
