import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'

if (!process.env.LUMI_BIN) {
  mkdirSync('resources', { recursive: true })
  const binary = process.platform === 'win32' ? 'lumid.exe' : 'lumid'
  execFileSync('go', ['build', '-o', 'resources/' + binary, '../cmd/lumid'], { stdio: 'inherit' })
}
