import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowUp, Paperclip, Square, X } from 'lucide-react'
import type { EditorState } from '@codemirror/state'
import type { Settings, Summary } from '../../shared/messages'
import { byActivity, color } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { mount, type Editor } from './editor'
import { flags, ImageChip, read, refreshLabels, replace, type Part, type Target } from './parts'
import { Choices, type Menu } from './suggest'
import { SettingsRow } from './SettingsRow'
import './composer.css'

interface Props {
  store: IndexStore
  host: string
  thread?: Summary
  autoFocus?: boolean
  onColor?(color: string): void
  onDestination?(destination: Destination): void
  prefill?: { text: string, done(): void }
  onCreated?(host: string, id: string): void
}
export interface Destination {
  host: string
  cwd: string
  instance: string
  settings: Settings
}
interface Draft extends Destination { parts: Part[] }

export const draftKey = 'composer.new'
const steerKey = 'composer.steer'

export function Composer(props: Props) {
  return <LoadDraft key={JSON.stringify([props.host, props.thread?.id])} {...props} />
}

function LoadDraft(props: Props) {
  const { store, host, thread } = props
  const [draft, setDraft] = useState<Draft>()
  const [failed, setFailed] = useState(false)
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const online = machines.find(m => m.host === (thread ? host : ''))?.connection.state === 'online'
  useEffect(() => {
    if (!online || draft || failed) return
    let live = true
    const empty: Draft = { host, cwd: '', instance: '', settings: {}, parts: [] }
    const load = thread
      ? store.bridge.command<Part[]>(host, 'draft.get', { thread: thread.id }).then(parts => ({ ...empty, parts }))
      : store.bridge.command<Draft | null>('', 'prefs.get', { key: draftKey })
    load.then(result => { if (live) setDraft(result ?? empty) }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [store, host, thread?.id, online, draft, failed])
  if (draft) return <Input {...props} draft={draft} />
  return <div className="composer composer-hint">{failed
    ? <button onClick={() => setFailed(false)}>草稿读取失败，点此重试</button> : '正在读取草稿…'}</div>
}

// Cache only a small preview in the renderer. The draft and the message use the blob id.
async function preview(file: File, id: string) {
  const image = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 120 / Math.max(image.width, image.height))
  canvas.width = Math.max(1, Math.round(image.width * scale))
  canvas.height = Math.max(1, Math.round(image.height * scale))
  canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
  image.close()
  sessionStorage.setItem(id, canvas.toDataURL('image/webp'))
}

function Input({ store, thread, draft, autoFocus, onColor, onCreated, onDestination, prefill }: Props & { draft: Draft }) {
  const { bridge } = store
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [where, setWhere] = useState(draft)
  const { host } = where
  const machine = machines.find(m => m.host === host)
  const online = machine?.connection.state === 'online'
  const status = machine?.status
  const [steer, setSteer] = useState(true)
  const [images, setImages] = useState(() => draft.parts.filter(p => p.kind === 'image'))
  const [uploads, setUploads] = useState(0)
  const remoteImages = useRef(false)
  const [menu, setMenu] = useState<Menu>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [doc, setDoc] = useState<EditorState>()
  const editor = useRef<Editor>(null)
  const root = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const timer = useRef<number>(undefined)
  const recent = useMemo(() => {
    const directories = new Set<string>()
    if (!thread && machine) for (const t of byActivity(machine)) {
      if (t.cwd) directories.add(t.cwd)
      if (directories.size >= 12) break
    }
    return [...directories]
  }, [machine, thread])
  const cwd = thread ? thread.cwd : where.cwd || recent[0] || ''
  // Pin the initial choice. Index activity must not change the destination of a draft.
  useEffect(() => {
    if (!thread && !where.cwd && cwd) setWhere(prev => ({ ...prev, cwd }))
  }, [cwd, thread, where.cwd])
  const instance = thread ? thread.instance : where.instance || status?.default || ''
  useLayoutEffect(() => { onColor?.(color({ instance }, status)) }, [onColor, instance, status])
  const settings = thread ? thread.settings ?? {} : where.settings
  useLayoutEffect(() => {
    if (!thread) onDestination?.({ host, cwd, instance, settings })
  }, [onDestination, thread, host, cwd, instance, settings])
  const target: Target = { store, thread, host, cwd, instance, status,
    threads: machine?.threads ?? new Map() }
  const info = doc && flags(doc)
  useEffect(() => {
    if (root.current) refreshLabels(root.current, target)
  }, [machine?.threads, status, cwd])
  const running = thread?.state === 'running'
  const disabled = !online || busy || !!uploads || !doc || info?.invalid ||
    (info?.empty && !images.length) || (!thread && !(instance && cwd))

  useEffect(() => {
    if (!running) return
    let live = true
    bridge.command<boolean | null>('', 'prefs.get', { key: steerKey }).then(value => {
      if (live) setSteer(value ?? true)
    }, () => {})
    return () => { live = false }
  }, [running])
  useEffect(() => {
    if (!error) return
    const id = window.setTimeout(() => setError(''), 4500)
    return () => clearTimeout(id)
  }, [error])

  // A new conversation's draft is local, even when its uploads live on
  // another machine. Mirror only image IDs until sent or removed.
  useEffect(() => {
    if (thread || !host || !images.length && !remoteImages.current) return
    remoteImages.current = !!images.length
    const parts = images.map(({ id, kind }) => ({ id, kind }))
    bridge.command(host, 'prefs.put', { key: 'composer.uploads', value: { parts } })
      .catch(() => setError('无法保存远程图片引用，请检查连接'))
  }, [bridge, thread, host, images])

  function save(parts: Part[]) {
    const write = thread
      ? bridge.command(host, 'draft.put', { thread: thread.id, parts })
      : bridge.command('', 'prefs.put', { key: draftKey, value: { host, cwd, instance, settings, parts } })
    write.catch(() => setError('草稿保存失败，请检查连接和大小（上限 256 KiB）'))
  }
  function flush() {
    if (!doc || timer.current === undefined) return
    clearTimeout(timer.current)
    timer.current = undefined
    // A slash choice can edit and unmount in the same React commit.
    save([...read(editor.current?.view.state ?? doc), ...images])
  }
  function schedule() {
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => latest.current.flush(), 500)
  }

  async function attach(file: File) {
    setUploads(n => n + 1)
    try {
      const { id } = await bridge.upload(host, file)
      await preview(file, id).catch(() => {})
      setImages(prev => [...prev, { kind: 'image', name: file.name, id }])
      schedule()
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(message.includes('matching extension')
        ? '图片上传失败：仅支持 PNG、JPEG、GIF 和 WebP，且扩展名要与实际格式一致'
        : '图片上传失败：' + message)
    } finally { setUploads(n => n - 1) }
  }

  function change(field: 'host' | 'cwd' | 'instance', value: string) {
    if (field === 'host' && value !== host) {
      if (info?.reference || uploads || images.length) return setError('请先移除引用和图片，再切换机器')
      // Undo must not restore a reference from another machine.
      if (doc) editor.current?.reset(read(doc))
      setWhere({ ...where, host: value, settings: {}, instance: '', cwd: '' })
    } else if (field === 'instance' && value !== instance) {
      setWhere({ ...where, instance: value, settings: {} })
    } else setWhere({ ...where, [field]: value })
    schedule()
  }
  function configure(patch: Settings) {
    if (thread) {
      bridge.command(host, 'thread.configure', { thread: thread.id, settings: patch })
        .catch(() => setError('设置更新失败'))
    } else {
      setWhere({ ...where, settings: { ...settings, ...patch } })
      schedule()
    }
  }

  async function send() {
    const edit = editor.current
    if (!edit || edit.blocked() || disabled || !doc) return
    const state = edit.view.state
    const parts = [...read(state), ...images]
    if (!parts.some(p => p.kind !== 'text' || p.text.trim())) return
    setBusy(true)
    try {
      const id = thread
        ? await bridge.command<string>(host, 'thread.send', { to: thread.id, parts, steer: running && steer })
        : await bridge.command<string>(host, 'thread.create', { harness: instance, cwd, ...settings, parts })
      // A slow remote reply must not erase anything typed in the meantime.
      if (editor.current === edit && edit.view.state.doc === state.doc && latest.current.images === images) {
        edit.reset()
        setImages([])
        clearTimeout(timer.current)
        timer.current = undefined
        save([])
      }
      if (!thread && editor.current === edit) onCreated?.(host, id)
    } catch (e) {
      setError('发送失败，' + (e as Error).message)
    } finally { setBusy(false) }
  }

  const latest = useRef({ target, attach, send, flush, images })
  latest.current = { target, attach, send, flush, images }
  useLayoutEffect(() => {
    const edit = mount(root.current!, draft.parts.filter(p => p.kind !== 'image'), () => latest.current.target, {
      send: () => void latest.current.send(), attach: file => void latest.current.attach(file),
      error: setError, menu: setMenu, changed(state) { setDoc(state); schedule() },
    })
    editor.current = edit
    setDoc(edit.view.state)
    if (autoFocus) edit.view.focus()
    const persist = () => latest.current.flush()
    window.addEventListener('pagehide', persist)
    return () => {
      window.removeEventListener('pagehide', persist)
      persist()
      edit.destroy()
      editor.current = null
    }
  }, [])

  useLayoutEffect(() => {
    if (!prefill || !editor.current) return
    const { view } = editor.current
    const end = view.state.doc.length
    // Preserve a draft (including its chips and images) when handing off.
    replace(view, () => latest.current.target, end, end, [
      { kind: 'text', text: (end ? '\n' : '') + prefill.text },
    ])
    view.focus()
    prefill.done()
  }, [prefill])

  return <div className="composer" data-thread={thread?.id}>
    {(info?.invalid || error) && <div role="alert">{info?.invalid ? '技能或命令只能有一个，且必须放在消息开头' : error}</div>}
    <div className="composer-card">
      {(!!images.length || !!uploads) && <div className="composer-images">
        {images.map(image => <ImageChip key={image.id} image={image}>
          <button aria-label="移除图片" onClick={() => {
            sessionStorage.removeItem(image.id)
            setImages(images.filter(i => i.id !== image.id))
            schedule()
          }}><X size={12} /></button>
        </ImageChip>)}
        {!!uploads && <small>正在上传…</small>}
      </div>}
      <div ref={root} className="composer-editor" />
      <input type="file" multiple hidden ref={picker} onChange={e => {
        if (e.target.files) editor.current?.addFiles(e.target.files)
        e.target.value = ''
      }} />
      <button className="composer-attach" aria-label="添加附件" onClick={() => picker.current?.click()}><Paperclip /></button>
    </div>
    <SettingsRow target={target} recent={recent} settings={settings} change={change} configure={configure}>
      {running &&
        <button className="composer-steer" role="switch" aria-checked={steer} onClick={() => {
          setSteer(!steer)
          bridge.command('', 'prefs.put', { key: steerKey, value: !steer }).catch(() => setError('插话偏好保存失败'))
        }}>插话<i /></button>}
      {running ? <button className="composer-send" aria-label="停止" title="停止当前回合" disabled={!online}
        onClick={() => bridge.command(host, 'thread.interrupt', { thread: thread.id, turn: thread.turn })
          .catch(() => setError('无法停止，当前回合可能已经结束'))}><Square fill="currentColor" size={12} /></button>
        : <button className="composer-send" aria-label="发送" title="发送（Enter）" disabled={disabled}
          onClick={send}><ArrowUp size={18} /></button>}
    </SettingsRow>
    {menu && <Choices menu={menu} />}
  </div>
}
