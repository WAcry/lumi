import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowUp, ListOrdered, Paperclip, X } from 'lucide-react'
import type { EditorState, Text } from '@codemirror/state'
import type { Settings, Summary } from '../../shared/messages'
import { byActivity, color } from '../../shared/sidebar'
import type { ProjectRef } from '../../shared/library'
import type { IndexStore } from '../indexStore'
import { mount, type Editor } from './editor'
import { inProject, destinationIndex, type Destination, type DraftSession, type Prefill } from './drafts'
import { flags, ImageChip, read, refreshLabels, replace, type Target } from './parts'
import { Choices, type Menu } from './suggest'
import { ComposerFrame } from './ComposerFrame'
import { SendControls } from './SendControls'
import './composer.css'

interface Props {
  store: IndexStore
  host: string
  thread?: Summary
  autoFocus?: boolean
  onColor?(color: string): void
  onDestination?(destination: Destination): void
  prefill?: Prefill
  project?: ProjectRef
  onCreated?(host: string, id: string, machine: string): void
}
const steerKey = 'composer.steer'

export function Composer(props: Props) {
  return <LoadDraft key={JSON.stringify([props.host, props.thread?.id, props.project?.id])} {...props} />
}

function LoadDraft(props: Props) {
  const { store, host, thread, project } = props
  const [draft, setDraft] = useState<DraftSession>()
  const [failed, setFailed] = useState(false)
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const online = machines.find(m => m.host === (thread ? host : ''))?.connection.state === 'online'
  useEffect(() => {
    if (!online || draft || failed) return
    let live = true
    store.drafts.open(host, thread?.id, project).then(result => {
      if (live) setDraft(result)
    }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [store, host, thread?.id, project, online, draft, failed])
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

function Input({ store, thread, draft, host: paneHost, autoFocus, onColor, onCreated, onDestination, prefill }: Props & { draft: DraftSession }) {
  const { bridge } = store
  const machines = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [where, setWhere] = useState<Destination>(() => thread
    ? { ...draft.data, host: paneHost, machine: draft.owner.machine } : draft.data)
  const machine = destinationIndex(machines, where)
  const host = machine?.host ?? where.host
  const machineID = where.machine
  const named = machines.find(m => m.host === host)
  const wrongMachine = !machine && (!named || named.connection.state === 'online')
  const online = machine?.connection.state === 'online'
  const status = machine?.status
  const [steer, setSteer] = useState(true)
  const { images, uploads, sending } = useSyncExternalStore(draft.subscribe, draft.snapshot)
  const [menu, setMenu] = useState<Menu>()
  const [error, setError] = useState('')
  const [doc, setDoc] = useState<EditorState>()
  const editor = useRef<Editor>(null)
  const root = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const timer = useRef<number>(undefined)
  const recent = useMemo(() => {
    const directories = new Set<string>()
    if (!thread && machine) for (const t of byActivity(machine)) {
      if (t.cwd && !t.parent && !t.sideOf && !t.nativeAgent) directories.add(t.cwd)
    }
    return [...directories]
  }, [machine, thread])
  const cwd = thread ? thread.cwd : where.cwd || machine?.connection.machine?.home || recent[0] || ''
  // Pin the initial choice. Index activity must not change the destination of a draft.
  useEffect(() => {
    if (!thread && !where.cwd && cwd) setWhere(prev => prev.machine === machineID && !prev.cwd ? { ...prev, cwd } : prev)
  }, [cwd, thread, where.cwd, machineID])
  const instance = thread ? thread.instance : where.instance || status?.default || ''
  useLayoutEffect(() => { onColor?.(color({ instance }, status)) }, [onColor, instance, status])
  const settings = thread ? thread.settings ?? {} : where.settings
  useLayoutEffect(() => {
    if (!thread) onDestination?.({ host, machine: machineID, cwd, instance, settings })
  }, [onDestination, thread, host, machineID, cwd, instance, settings])
  const target: Target = { store, thread, host, machine: machineID, cwd, instance, status,
    threads: machine?.threads ?? new Map() }
  const info = doc && flags(doc)
  useEffect(() => {
    if (root.current) refreshLabels(root.current, target)
  }, [machine?.threads, status, cwd, instance, host, machineID, thread?.loaded])
  useEffect(() => {
    if (online) editor.current?.refreshCapabilities()
  }, [online, thread?.loaded, cwd, instance, machineID])
  const running = thread?.state === 'running'
  const queue = thread?.queue
  const empty = !!info?.empty && !images.length && !uploads
  const blocked = !online || !machineID || sending || !doc || info?.invalid || empty
  const ready = !uploads && !!(thread || instance && cwd)
  // Enter can come a moment early, while an image is on its way or the machine
  // is still introducing itself. The message then leaves as soon as it can,
  // unless the user does something else with it or an image is lost.
  const soon = !blocked && !ready && (!!uploads || !status)
  const delivery = running && steer ? { steer, turn: thread.turn } : {}
  const [early, setEarly] = useState<{ text: Text, images: number, delivery: typeof delivery }>()
  useEffect(() => {
    if (!early) return
    const same = early.text === doc?.doc && early.images <= images.length + uploads
    if (same && soon) return
    setEarly(undefined)
    if (same && ready && !blocked) void send(early.delivery)
  }, [early, doc, images, uploads, blocked, ready, soon])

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

  const destination = { host, machine: machineID, cwd, instance, settings }
  function flush() {
    if (!doc || timer.current === undefined) return
    clearTimeout(timer.current)
    timer.current = undefined
    // A slash choice can edit and unmount in the same React commit.
    draft.save(destination, read(editor.current?.view.state ?? doc))
  }
  function schedule() {
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => latest.current.flush(), 500)
  }

  async function attach(file: File) {
    if (wrongMachine) return
    setEarly(undefined)
    if (!online || !machineID) return setError('请先连接目标机器')
    flush()
    try {
      await draft.attach(bridge.upload(host, file, machineID).then(async ({ id }) => {
        await preview(file, id).catch(() => {})
        return { kind: 'image', name: file.name, id }
      }), destination)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(message.includes('matching extension')
        ? '图片上传失败：仅支持 PNG、JPEG、GIF 和 WebP，且扩展名要与实际格式一致'
        : '图片上传失败：' + message)
    }
  }

  function change(field: 'host' | 'cwd' | 'instance', value: string) {
    setEarly(undefined)
    if (field === 'host') {
      const next = machines.find(m => m.host === value)?.connection.machine?.id
      if (!next) return setError('请先连接目标机器')
      if (next === machineID) {
        setWhere({ ...where, host: value })
      } else {
        if (info?.reference || uploads || images.length) return setError('请先移除引用和图片，再切换机器')
        // Undo must not restore a reference from another machine.
        if (doc) editor.current?.reset(read(doc))
        setWhere({ host: value, machine: next, settings: wrongMachine ? { permission: 'ask' } : {}, instance: '', cwd: '' })
      }
    } else if (field === 'instance' && value !== instance) {
      // Permission belongs to this task. Model and effort belong to the instance.
      setWhere({ ...where, instance: value, settings: { permission: where.settings.permission } })
    } else setWhere({ ...where, [field]: value })
    schedule()
  }
  function configure(patch: Settings) {
    if (thread) {
      bridge.command(host, 'thread.configure', { thread: thread.id, settings: patch }, { machine: machineID })
        .catch(() => setError('设置更新失败'))
    } else {
      setWhere({ ...where, settings: { ...settings, ...patch } })
      schedule()
    }
  }

  // A steer is meant for the turn that the user saw.
  async function send(how = delivery) {
    const edit = editor.current
    if (!edit || edit.blocked()) return
    const state = edit.view.state
    if (soon) setEarly({ text: state.doc, images: images.length + uploads, delivery })
    if (blocked || !ready) return
    const parts = [...read(state), ...images]
    if (!parts.some(p => p.kind !== 'text' || p.text.trim())) return
    const id = await draft.submit(destination, () => thread
      ? bridge.command<string>(host, 'thread.send', {
        to: thread.id, parts, ...how,
      }, { machine: machineID })
      : bridge.command<string>(host, 'thread.create', { harness: instance, cwd, ...settings, parts }, { machine: machineID }))
    if (id && !thread && editor.current === edit && !draft.data.parts.length) onCreated?.(host, id, machineID)
  }

  const latest = useRef({ target, attach, send, flush })
  latest.current = { target, attach, send, flush }
  useLayoutEffect(() => {
    const edit = mount(root.current!, draft.owner.project?.id, draft.data.parts.filter(p => p.kind !== 'image'), () => latest.current.target, {
      send: () => void latest.current.send(), attach: file => void latest.current.attach(file),
      error: setError, menu: setMenu, changed(state) { setDoc(state); schedule() },
    })
    editor.current = edit
    setDoc(edit.view.state)
    // The pane holds the focus while its draft is being read.
    if (autoFocus || document.activeElement === root.current!.closest('.pane')) edit.view.focus()
    const persist = () => latest.current.flush()
    const unbind = draft.bind({
      flush: persist,
      error: setError,
      clear() {
        edit.reset()
        clearTimeout(timer.current)
        timer.current = undefined
      },
    })
    window.addEventListener('pagehide', persist)
    window.addEventListener('lumi-flush', persist)
    return () => {
      window.removeEventListener('pagehide', persist)
      window.removeEventListener('lumi-flush', persist)
      persist()
      unbind()
      edit.destroy()
      editor.current = null
    }
  }, [])

  useLayoutEffect(() => {
    if (!prefill || !editor.current) return
    const { view } = editor.current
    const end = view.state.doc.length
    if (prefill.project?.id !== draft.owner.project?.id) return
    setEarly(undefined)
    // A draft already belongs somewhere. An empty one follows the user.
    const empty = !end && !images.length && !uploads
    if (prefill.apart && !empty && prefill.from && prefill.from.machine !== where.machine) return prefill.apart()
    if (prefill.from && (empty || prefill.move && prefill.from.machine === where.machine)) {
      setWhere(inProject(where, prefill.from))
      schedule()
    }
    // Preserve a draft (including its chips and images) when handing off.
    if (prefill.text) replace(view, end, end, [
      { kind: 'text', text: (end ? '\n' : '') + prefill.text },
    ])
    if (!prefill.quietly) view.focus()
    prefill.done()
  }, [prefill])

  return <div className="composer" data-thread={thread?.id} onBlur={e => {
    // A project picker or draft filter opened right after typing should
    // already see this draft. Keep normal typing and IME edits debounced.
    if (e.relatedTarget instanceof HTMLElement && !e.currentTarget.contains(e.relatedTarget) && !editor.current?.blocked()) flush()
  }}>
    {wrongMachine ? <div role="alert">{images.length || info?.reference
      ? '请连接原机器，或移除图片和引用后重新选择机器' : '机器已更换，请重新选择目标机器'}</div>
      : (info?.invalid || error) && <div role="alert">{info?.invalid ? '请把一个技能放在消息开头' : error}</div>}
    {thread && queue && <div className="composer-queue" role="status">
      <ListOrdered size={14} />
      <span>{queue.steering ? '等待接收' : '已排队'}{queue.count > 1 && ' · ' + queue.count}</span>
      <bdi title={queue.text}>{queue.text}</bdi>
      {running && !queue.steering && <button disabled={!online} title="在当前回合送出这条消息"
        onClick={() => bridge.command(host, 'thread.steer', { thread: thread.id, message: queue.id, turn: thread.turn }, { machine: machineID })
          .catch(() => setError('无法插话，请查看最新的发送状态'))}><ArrowUp size={13} />改为插话</button>}
    </div>}
    <ComposerFrame target={target} wrongMachine={wrongMachine} recent={recent} settings={settings} change={change} configure={configure}>
      <div className="composer-card">
        {(!!images.length || !!uploads) && <div className="composer-images">
          {images.map(image => <ImageChip key={image.id} image={image}>
            <button aria-label="移除图片" onClick={() => {
              sessionStorage.removeItem(image.id)
              draft.remove(image.id)
            }}><X size={12} /></button>
          </ImageChip>)}
          {!!uploads && <small>{early ? '上传完成后自动发送' : '正在上传…'}</small>}
        </div>}
        <div ref={root} className="composer-editor" />
        <input type="file" multiple hidden ref={picker} onChange={e => {
          if (e.target.files) editor.current?.addFiles(e.target.files)
          e.target.value = ''
        }} />
        <div className="composer-actions">
          <button className="composer-attach" aria-label="添加附件" title="添加文件或图片" disabled={!!wrongMachine} onClick={() => picker.current?.click()}>
            <Paperclip size={16} />
          </button>
          <SendControls empty={empty} disabled={blocked || !ready && (!soon || !!early)} online={online} steer={steer} send={() => void send()}
            choose={value => {
              setSteer(value)
              editor.current?.view.focus()
              bridge.command('', 'prefs.put', { key: steerKey, value }).catch(() => setError('发送偏好保存失败'))
            }}
            stop={running ? () => bridge.command(host, 'thread.interrupt', { thread: thread.id, turn: thread.turn }, { machine: machineID })
              .catch(() => setError('无法停止，当前回合可能已经结束')) : undefined} />
        </div>
      </div>
    </ComposerFrame>
    {menu && <Choices menu={menu} />}
  </div>
}
