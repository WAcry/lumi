import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir, userInfo } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { Appearance } from '../shared/messages'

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

// Source of machine preferences until lumid exposes prefs. Empty host = local.
export function hosts(remotes = process.env.LUMI_REMOTES ?? '') {
  const remote = remotes.split(',').map(x => x.trim()).filter(x => x && !x.startsWith('-'))
  return ['', ...new Set(remote)]
}

// Do not pass config.json to the renderer. Instances may contain env secrets.
export function appearance(path = home): Appearance {
  const colors: Record<string, string> = { claude: '#d97a4a', codex: '#4a7fd9' }
  try {
    const config = JSON.parse(readFileSync(join(path, 'config.json'), 'utf8'))
    for (const inst of config.instances ?? []) {
      if (typeof inst.id !== 'string') continue
      const color = typeof inst.color === 'string' && /^#[a-f0-9]{6}$/i.test(inst.color)
        ? inst.color : colors[inst.harness]
      if (typeof color === 'string') colors[inst.id] = color
    }
    if (Object.hasOwn(colors, config.default)) return { colors, accent: colors[config.default] }
  } catch {
    // Missing config uses daemon defaults. Invalid config is reported by serve.
  }
  return { colors, accent: colors.claude }
}

// Keep these arguments and the numeric sort in sync with internal/remote.Dial.
const binDir = '"${LUMI_HOME:-$HOME/.lumi}/bin"'
export const attach = `v=$(for bin in ${binDir}/*/lumid; do
 if test -x "$bin"; then v=$(basename "$(dirname "$bin")"); printf '%s\\n' "$v"; fi
done | grep -E '^[0-9]+\\.[0-9]+\\.[0-9]+$' | sort -t. -k1,1nr -k2,2nr -k3,3nr | head -n1)
exec ${binDir}/"\${v:-0.1.0}/lumid" attach`

export function sshArgs(host: string) {
  if (!host || host.startsWith('-')) throw new Error('invalid SSH host')
  return ['-T', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', host, attach]
}

export function dial(host: string, binary: string) {
  let started = false
  return (): Transport => {
    if (host) {
      const ssh = spawn(process.env.LUMI_SSH || 'ssh', sshArgs(host), {
        stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
      })
      ssh.on('error', err => ssh.stdout.destroy(err))
      return {
        input: ssh.stdout, output: ssh.stdin,
        close() { ssh.stdin.destroy(); ssh.stdout.destroy(); ssh.kill() },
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
