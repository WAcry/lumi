// A workday on an isolated desktop, driven over CDP. Nothing opens on the
// user's screen. Start it from app/, after npm run build:
//   pwsh -File tests/demo/quiet.ps1 -Log demo.log -Cwd . -Command "node tests/demo/host.cjs" -Detach
// PORT picks the CDP port and its scratch directory, SIZE the window. Create
// <scratch>/stop to end it. See drive.cjs for the other half.
const { execFileSync, spawn } = require('node:child_process')
const fs = require('node:fs'), { join, resolve } = require('node:path')
process.chdir(join(__dirname, '../..'))
const { daemon } = require('../fixture.cjs')
const port = process.env.PORT || '9377'
const dir = join(require('node:os').tmpdir(), 'lumi-demo-' + port)

async function main() {
  fs.rmSync(dir, { recursive: true, force: true })
  for (const name of ['profile', 'home', 'shots']) fs.mkdirSync(join(dir, name), { recursive: true })
  const [width, height] = (process.env.SIZE || '1480x900').split('x').map(Number)
  fs.writeFileSync(join(dir, 'profile/window.json'), JSON.stringify({ width, height }))
  fs.writeFileSync(join(dir, 'config.json'), JSON.stringify({ default: 'claude', idleUnloadSeconds: 0, instances: [
    { id: 'claude', harness: 'fake', name: 'Claude Code', color: '#d97a4a' },
    { id: 'codex', harness: 'fake', name: 'Codex', color: '#4a7fd9' },
  ] }))
  const bin = resolve('resources/lumid' + (process.platform === 'win32' ? '.exe' : ''))
  const env = { ...process.env, LUMI_FAKE: '1', LUMI_HOME: dir, LUMI_BIN: bin }
  delete env.ELECTRON_RUN_AS_NODE
  fs.writeFileSync(join(dir, 'day.json'), JSON.stringify(require('./workday.cjs')))
  const ids = JSON.parse(execFileSync('go', ['run', './tests/demo', join(dir, 'day.json')], { env }))
  fs.writeFileSync(join(dir, 'ids.json'), JSON.stringify(ids))
  const home = join(dir, 'home')
  const service = daemon({ ...env, HOME: home, USERPROFILE: home, CODEX_HOME: join(dir, 'codex'), CLAUDE_CONFIG_DIR: join(dir, 'claude') })
  await service.start()
  const send = (key, text) => execFileSync(bin, ['send', ids[key], text], { env, timeout: 10000 })
  for (const key of ['pip-snap', 'search', 'checkout']) send(key, 'script:work')
  send('migrate', 'script:approve')
  send('map-layout', 'script:approve')
  send('coupon', 'script:ask')
  const electron = spawn(require('electron'), ['--remote-debugging-port=' + port, '--force-device-scale-factor=1',
    '--user-data-dir=' + join(dir, 'profile'), '.'], { env, stdio: 'inherit' })
  console.log('ready', dir)
  const stop = async () => { electron.kill(); await service.stop(); process.exit() }
  electron.on('exit', stop)
  setInterval(() => { if (fs.existsSync(join(dir, 'stop'))) stop() }, 300)
}
main().catch(e => { console.error(e); process.exit(1) })
