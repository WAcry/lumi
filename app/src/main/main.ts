import { app, BrowserWindow, Menu, MessageChannelMain, nativeTheme } from 'electron'
import { join } from 'node:path'
import { Client } from './client'
import { appearance, dial, hosts } from './transport'
import type { Action, MainMessage } from '../shared/messages'

const mac = process.platform === 'darwin'
const overlay = () => ({
  height: 32, color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#f3edef' : '#1f1d22',
})

// Explicit allowlist, including arguments. Renderer messages are untrusted.
async function dispatch(clients: Map<string, Client>, action: Action) {
  const client = clients.get(action.host)
  if (!client) throw new Error('未知机器')
  if (action.op === 'request.resolve') {
    if (typeof action.request === 'string' && typeof action.allow === 'boolean') {
      return client.command(action.op, { request: action.request, resolution: { allow: action.allow } })
    }
  } else if (typeof action.thread === 'string') {
    const thread = action.thread
    switch (action.op) {
      case 'thread.archive':
        if (typeof action.archived === 'boolean') return client.command(action.op, { thread, archived: action.archived })
        break
      case 'thread.pin':
        if (typeof action.pinned === 'boolean' && Number.isSafeInteger(action.order)) {
          return client.command(action.op, { thread, pinned: action.pinned, order: action.order })
        }
        break
      case 'thread.rename':
        if (typeof action.name === 'string') return client.command(action.op, { thread, name: action.name })
        break
      case 'thread.stop':
        return client.command(action.op, { thread })
    }
  }
  throw new Error('无效操作')
}

function connect(win: BrowserWindow) {
  const { port1, port2 } = new MessageChannelMain()
  const clients = new Map<string, Client>()
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const binary = process.env.LUMI_BIN || join(resources, process.platform === 'win32' ? 'lumid.exe' : 'lumid')
  const machines = hosts()
  let closed = false
  function send(message: MainMessage) {
    if (!closed) port1.postMessage(message)
  }
  function close() {
    if (closed) return
    closed = true
    for (const client of clients.values()) client.close()
    port1.close()
  }
  port1.on('close', close)
  port1.on('message', ({ data }) => {
    dispatch(clients, data).catch(error => send({ t: 'error', message: error.message }))
  })
  port1.start()
  win.webContents.postMessage('lumi', null, [port2])
  send({ t: 'init', mac, appearance: appearance(), hosts: machines })
  for (const host of machines) {
    const client = new Client(dial(host, binary), update => send({ t: 'update', host, update }))
    clients.set(host, client)
    client.subscribe('index')
    client.start()
  }
  return close
}

function openWindow() {
  const win = new BrowserWindow({
    width: 1200, height: 720, minWidth: 640, minHeight: 400, show: false,
    frame: mac, titleBarStyle: mac ? 'hiddenInset' : 'hidden',
    titleBarOverlay: mac ? false : overlay(),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#272126' : '#f6d8c6',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  })
  const themeChanged = () => { if (!mac) win.setTitleBarOverlay(overlay()) }
  nativeTheme.on('updated', themeChanged)
  let disconnect: (() => void) | undefined
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.webContents.on('did-finish-load', () => {
    disconnect?.()
    disconnect = connect(win)
  })
  win.on('closed', () => {
    nativeTheme.off('updated', themeChanged)
    disconnect?.()
  })
  win.once('ready-to-show', () => win.show())
  const dev = !app.isPackaged && process.env.LUMI_DEV_URL
  if (dev && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(dev)) void win.loadURL(dev)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(() => {
  if (!mac) Menu.setApplicationMenu(null)
  openWindow()
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) openWindow()
  })
})
app.on('window-all-closed', () => { if (!mac) app.quit() })
