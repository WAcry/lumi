import { useLayoutEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import type { IndexStore } from '../indexStore'
import { key } from '../strip/layout'
import '@xterm/xterm/css/xterm.css'

const retained = new Map<string, ReturnType<typeof screen>>()
const encoder = new TextEncoder()
type Overlay = { message: string, failed?: boolean }

function screen(store: IndexStore, host: string, thread: string, node: HTMLElement) {
  const { bridge } = store
  const id = key({ host, thread })
  const dark = matchMedia('(prefers-color-scheme: dark)')
  function theme() {
    const css = getComputedStyle(document.documentElement)
    const background = css.getPropertyValue('--paper').trim()
    const foreground = css.getPropertyValue('--ink').trim()
    return { background, foreground, cursor: foreground, cursorAccent: background,
      selectionBackground: dark.matches ? '#ffffff40' : '#22222230' }
  }
  const xterm = new Terminal({ theme: theme(), fontSize: 14, lineHeight: 1.2,
    fontFamily: getComputedStyle(node).getPropertyValue('--mono').trim() })
  const fit = new FitAddon()
  xterm.loadAddon(fit)
  xterm.open(node)
  try {
    const gl = new WebglAddon()
    gl.onContextLoss(() => gl.dispose())
    xterm.loadAddon(gl)
  } catch { /* The default renderer works without WebGL. */ }
  function repaint() { xterm.options.theme = theme() }
  dark.addEventListener('change', repaint)

  let channel: number | undefined
  let generation = 0, loading = false, opening = false, disposed = false
  let expire: number | undefined, resize: number | undefined
  let unlisten: (() => void) | undefined
  let notify: ((state: Overlay) => void) | undefined
  let state: Overlay = { message: '正在启动…' }
  let pending = ''
  const machine = () => store.getSnapshot().find(m => m.host === host)!
  function show(message: string, failed = false) {
    if (state.message === message && state.failed === failed) return
    state = { message, failed }
    notify?.(state)
  }
  function input(bytes: Uint8Array) {
    if (channel !== undefined) bridge.input(host, channel, bytes)
  }
  xterm.onData(data => input(encoder.encode(data)))
  xterm.onBinary(data => input(Uint8Array.from(data, ch => ch.charCodeAt(0))))
  function flush() {
    if (channel !== undefined && pending) {
      input(encoder.encode(pending))
      pending = ''
    }
  }
  function report() {
    clearTimeout(resize)
    resize = window.setTimeout(() => {
      if (channel === undefined) return
      const token = generation
      bridge.command(host, 'term.resize', { channel, cols: xterm.cols, rows: xterm.rows })
        .catch(e => { if (token === generation) fail(e.message) })
    }, 90)
  }
  xterm.onResize(report)
  const observer = new ResizeObserver(() => fit.fit())

  function release(close: boolean) {
    generation++
    unlisten?.()
    clearTimeout(resize)
    if (close && channel !== undefined) void bridge.command(host, 'term.close', { channel }).catch(() => {})
    channel = undefined
    opening = loading = false
  }
  function fail(message: string) {
    const exited = message === 'terminal exited'
    release(!exited)
    show(exited ? '终端已退出' : '终端连接失败 · ' + message, true)
  }
  // Use the raw connection notification even if two index updates coalesce
  // in a frame. Channel numbers can be reused by a new connection.
  const disconnect = bridge.subscribe(host, 'index', update => {
    if (update.t === 'connection' && update.state !== 'online') {
      release(false)
      show('重连中…')
    }
  })
  const watch = store.subscribe(sync)
  function sync() {
    if (disposed || state.failed) return
    const index = machine(), summary = index.threads.get(thread)
    if (index.connection.state !== 'online') return show('重连中…')
    if (!summary) return
    if (summary.state === 'stopped') return fail('线程已停止')
    if (channel !== undefined) {
      if (!summary.loaded) fail('会话已退出')
      return
    }
    if (opening || !notify) return
    const token = generation
    if (!summary.loaded || summary.state === 'starting') {
      show('正在启动…')
      if (loading && summary.state === 'failed') return fail(summary.status)
      if (loading || summary.loaded || summary.state === 'starting') return
      loading = true
      bridge.command(host, 'thread.load', { thread }).catch(e => {
        if (generation === token) fail(e.message)
      })
      return
    }
    opening = true
    xterm.reset()
    bridge.command<number>(host, 'term.open', { thread }).then(value => {
      if (disposed || token !== generation) {
        if (disposed && token + 1 === generation) void bridge.command(host, 'term.close', { channel: value }).catch(() => {})
        return
      }
      opening = false
      channel = value
      unlisten = bridge.listen(host, value, frame => {
        if ('error' in frame) fail(frame.error)
        else xterm.write(frame.bytes)
      })
      show('')
      report()
      flush()
    }, e => {
      if (generation !== token) return
      // A daemon restart may replace a previously loaded process before
      // the resumed index has caught up with the new connection.
      if (!loading && e.message === 'session not loaded') {
        opening = false
        loading = true
        show('正在启动…')
        bridge.command(host, 'thread.load', { thread }).catch(err => {
          if (generation === token) fail(err.message)
        })
      } else fail(e.message)
    })
  }
  return {
    attach(parent: HTMLElement, update: (state: Overlay) => void) {
      clearTimeout(expire)
      notify = update
      update(state)
      parent.append(xterm.element!)
      observer.observe(parent)
      fit.fit()
      sync()
      if (parent.closest('[data-focused=true]') && !document.querySelector('dialog[open]')) xterm.focus()
    },
    write(command: string) { pending = command; flush(); xterm.focus() },
    retry() { release(true); show('正在启动…'); sync(); xterm.focus() },
    detach() {
      notify = undefined
      observer.disconnect()
      xterm.element!.remove()
      expire = window.setTimeout(() => {
        disposed = true
        retained.delete(id)
        watch()
        disconnect()
        dark.removeEventListener('change', repaint)
        release(true)
        xterm.dispose()
      }, 30_000)
    },
  }
}

export function TerminalView({ store, host, thread, command }: {
  store: IndexStore, host: string, thread: string, command?: { text: string }
}) {
  const root = useRef<HTMLDivElement>(null)
  const session = useRef<ReturnType<typeof screen>>(undefined)
  const [{ message, failed }, setOverlay] = useState<Overlay>({ message: '正在启动…' })
  useLayoutEffect(() => {
    const id = key({ host, thread })
    const viewer = retained.get(id) ?? screen(store, host, thread, root.current!)
    retained.set(id, viewer)
    session.current = viewer
    viewer.attach(root.current!, setOverlay)
    return viewer.detach
  }, [store, host, thread])
  useLayoutEffect(() => {
    if (command) session.current?.write(command.text)
  }, [command])
  return <div className="terminal-view">
    <div ref={root} className="terminal-host" />
    {message && <div className="terminal-overlay" role="status">{message}
      {failed && <button onClick={() => session.current?.retry()}>{message === '终端已退出' ? '重新打开' : '重新连接'}</button>}
    </div>}
  </div>
}
