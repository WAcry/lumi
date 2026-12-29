import { spawn } from 'node:child_process'
import { createServer } from 'vite'
import electron from 'electron'

const server = await createServer({ server: { host: '127.0.0.1', port: 0 } })
await server.listen()
server.printUrls()
const child = spawn(electron, ['.'], {
  stdio: 'inherit',
  env: { ...process.env, LUMI_DEV_URL: server.resolvedUrls.local[0] },
})
child.on('exit', async code => {
  await server.close()
  process.exitCode = code ?? 1
})
