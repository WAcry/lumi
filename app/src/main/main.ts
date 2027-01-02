import { app, BrowserWindow, dialog, Menu, MessageChannelMain, nativeTheme, screen, shell } from 'electron'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { Client, Unconfirmed } from './client'
import { desks } from './desks'
import { rememberWindow, windowBounds } from './window'
import { profileID, readPreferences, savePreferences } from './preferences'
import { dial, home, hosts } from './transport'
import type { MainMessage, ToMain } from '../shared/messages'

const preferencesDir = app.getPath('userData')
const device = profileID(preferencesDir)
let preferences = readPreferences(preferencesDir)
nativeTheme.themeSource = preferences.theme
const background = () => nativeTheme.shouldUseDarkColors ? '#332d39' : '#f3e7f1'
const mac = process.platform === 'darwin'
const overlay = () => ({
  height: 32, color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#f3edef' : '#1f1d22',
})

// Only allowlisted operations can cross the renderer boundary.
const OPS = new Set([
  'status', 'config.get', 'config.set', 'thread.create', 'thread.fork', 'thread.promote', 'thread.send', 'thread.configure', 'thread.rename', 'thread.pin',
  'thread.archive', 'thread.archiveMany', 'thread.restoreTriage', 'thread.snooze', 'thread.page', 'thread.around', 'thread.userMessage', 'thread.preview', 'thread.search', 'thread.compact', 'thread.retry', 'thread.steer', 'thread.interrupt', 'thread.stop', 'budget.reset',
  'request.resolve', 'request.read', 'search', 'caps.list', 'fs.search', 'fs.directories', 'draft.get', 'draft.put', 'prefs.get', 'prefs.put',
])
const TOPIC = /^(index|thread\/thr_[0-9A-HJKMNP-TV-Z]{26})$/

let quitting = false
app.on('before-quit', () => { quitting = true })

function connect(win: BrowserWindow, small: ReturnType<typeof desks>) {
  const { port1, port2 } = new MessageChannelMain()
  const clients = new Map<string, Client>()
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const binary = process.env.LUMI_BIN || join(resources, process.platform === 'win32' ? 'lumid.exe' : 'lumid')
  let closed = false
  function send(message: MainMessage) {
    if (!closed) port1.postMessage(message)
  }
  // Keep the renderer and transports alive until every editor has flushed
  // to disk. No network acknowledgement is required to close offline.
  let closing: NodeJS.Timeout | undefined
  let closeAttempt = 0
  function requestClose(event: Electron.Event) {
    if (win.webContents.isCrashed()) return
    event.preventDefault()
    if (closing) return
    // Stop new edits while the renderer commits its final snapshots.
    win.setEnabled(false)
    small.enable(false)
    closing = setTimeout(() => finishClose('暂时无法确认草稿是否已保存。'), 10_000)
    send({ t: 'prepare-close', attempt: ++closeAttempt })
  }
  function finishClose(reason?: string) {
    if (!closing || closed) return
    clearTimeout(closing)
    closing = undefined
    if (reason) {
      win.setEnabled(true)
      small.enable(true)
    }
    if (reason && dialog.showMessageBoxSync(win, {
      type: 'warning', message: reason, detail: '现在关闭可能会丢失未保存的内容。',
      buttons: ['暂不关闭', '仍要关闭'], defaultId: 0, cancelId: 0,
    }) !== 1) {
      quitting = false
      return
    }
    win.off('close', requestClose)
    small.clear()
    if (quitting) app.quit()
    else win.close()
  }
  win.on('close', requestClose)
  function close() {
    if (closed) return
    if (closing && !win.isDestroyed()) win.setEnabled(true)
    clearTimeout(closing)
    win.off('close', requestClose)
    closed = true
    for (const client of clients.values()) client.close()
    port1.close()
  }
  function syncClients() {
    const machines = hosts(preferences.machines)
    for (const [host, client] of clients) {
      if (!machines.includes(host)) {
        client.close()
        clients.delete(host)
      }
    }
    for (const host of machines) {
      if (clients.has(host)) continue
      const client = new Client(dial(host, binary), update => send({ t: 'update', host, update }), device)
      clients.set(host, client)
      client.start()
    }
  }
  port1.on('close', close)
  port1.on('message', ({ data }: { data: ToMain }) => {
    if (data?.t === 'prepared') {
      if (data.attempt === closeAttempt) finishClose(data.reason)
      return
    }
    if (data?.t === 'desk') return small.change(data)
    if (data?.t === 'front') {
      if (win.isMinimized()) win.restore()
      win.show()
      return win.focus()
    }
    if (data?.t === 'open') {
      if (typeof data.url !== 'string') return
      try {
        const url = new URL(data.url)
        if (url.host && (url.protocol === 'http:' || url.protocol === 'https:')) {
          void shell.openExternal(url.href).catch(() => {})
        }
      } catch { /* Ignore malformed links. */ }
      return
    }
    if (data?.t === 'preferences' || data?.t === 'open-home' || data?.t === 'install') {
      const fail = (error: string) => send({ t: 'res', id: data.id, ok: false, error })
      const done = (result?: unknown) => send({ t: 'res', id: data.id, ok: true, result })
      if (data.t === 'open-home') {
        void shell.openPath(home).then(error => error ? fail(error) : done(), err => fail(err.message))
      } else if (data.t === 'install') {
        const client = clients.get(data.host)
        if (!client || !data.host) return fail('未知机器')
        execFile(binary, ['remote', 'install', data.host], {
          windowsHide: true, cwd: app.isPackaged ? resources : join(app.getAppPath(), '..'),
        }, (err, _, stderr) => {
          if (err) return fail(stderr.trim() || err.message)
          if (!closed && clients.get(data.host) === client) client.reconnectNow()
          done()
        }).stdin?.end()
      } else {
        try {
          const previous = preferences
          preferences = savePreferences(preferencesDir, previous, data.change)
          if (preferences.theme !== previous.theme) nativeTheme.themeSource = preferences.theme
          if (preferences.zoom !== previous.zoom) {
            win.webContents.setZoomFactor(preferences.zoom / 100)
            small.zoom(preferences.zoom / 100)
          }
          done(preferences)
          if (preferences.machines !== previous.machines) syncClients()
        } catch (err) { fail((err as Error).message) }
      }
      return
    }
    const client = clients.get(data?.host)
    if (data?.t === 'cmd' || data?.t === 'upload') {
      const fail = (error: string) => send({ t: 'res', id: data.id, ok: false, error })
      if (!client) return fail('未知机器')
      if (data.t === 'cmd' && (!OPS.has(data.op) || typeof data.args !== 'object' || !data.args)) return fail('不支持的操作')
      const result = data.t === 'upload' ? client.upload(data.name, data.data, data.machine) : client.command(data.op, data.args, undefined, data.target)
      result.then(
        result => send({ t: 'res', id: data.id, ok: true, result }),
        error => send({ t: 'res', id: data.id, ok: false, error: error.message, uncertain: error instanceof Unconfirmed }))
    } else if (data?.t === 'views' && client && Array.isArray(data.views)
      && data.views.every(id => typeof id === 'string' && TOPIC.test('thread/' + id))) {
      client.views(data.machine, data.views)
    } else if ((data?.t === 'sub' || data?.t === 'unsub') && client && TOPIC.test(data.topic)) {
      if (data.t === 'unsub') client.unsubscribe(data.topic)
      else client.subscribe(data.topic, Number.isSafeInteger(data.tail) && data.tail! > 0 ? data.tail : undefined)
    }
  })
  port1.start()
  win.webContents.postMessage('lumi', null, [port2])
  send({ t: 'init', mac, preferences: { ...preferences, machines: hosts(preferences.machines).slice(1) },
    info: { version: app.getVersion(), home, log: join(home, 'logs', 'lumid.log') } })
  small.connect(send)
  syncClients()
  return close
}

function openWindow() {
  const { maximized, ...bounds } = windowBounds(preferencesDir, screen.getPrimaryDisplay().workArea,
    screen.getAllDisplays().map(display => display.workArea))
  const win = new BrowserWindow({
    ...bounds, minWidth: 640, minHeight: 400, show: false,
    frame: mac, titleBarStyle: mac ? 'hiddenInset' : 'hidden',
    titleBarOverlay: mac ? false : overlay(),
    backgroundColor: background(),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  })
  const themeChanged = () => {
    win.setBackgroundColor(background())
    small.theme()
    if (!mac) win.setTitleBarOverlay(overlay())
  }
  nativeTheme.on('updated', themeChanged)
  let disconnect: (() => void) | undefined
  const small = desks(win, () => quitting)
  small.zoom(preferences.zoom / 100)
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.webContents.on('did-finish-load', () => {
    // Chromium also keeps a per-origin zoom. Restore this desktop profile's
    // choice on every navigation, including a reload of the local file.
    win.webContents.setZoomFactor(preferences.zoom / 100)
    disconnect?.()
    disconnect = connect(win, small)
  })
  win.on('closed', () => {
    nativeTheme.off('updated', themeChanged)
    small.clear()
    disconnect?.()
  })
  win.on('close', () => rememberWindow(preferencesDir, win))
  win.once('ready-to-show', () => {
    if (maximized) win.maximize()
    win.show()
  })
  const dev = !app.isPackaged && process.env.LUMI_DEV_URL
  if (dev && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(dev)) void win.loadURL(dev)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(() => {
  // Keep native editing and app roles, without the default File menu's
  // window-close accelerator. Pane shortcuts belong to the renderer.
  Menu.setApplicationMenu(mac ? Menu.buildFromTemplate([
    { role: 'appMenu' }, { role: 'editMenu' },
    { label: '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'front' }] },
  ]) : null)
  openWindow()
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) openWindow()
  })
})
app.on('window-all-closed', () => { if (!mac) app.quit() })
