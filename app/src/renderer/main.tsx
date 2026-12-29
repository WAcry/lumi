import { createRoot } from 'react-dom/client'
import { useState, useSyncExternalStore, type CSSProperties } from 'react'
import { Composer } from './composer/Composer'
import { LucideProvider } from 'lucide-react'
import { App } from './App'
import { bridge } from './bridge'
import { indexStore } from './indexStore'
import type { MainMessage } from '../shared/messages'
import './style.css'

function Playground({ store, accent }: { store: ReturnType<typeof indexStore>, accent: string }) {
  const [local] = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [id, select] = useState(location.hash.split('/')[1])
  const threads = [...local.threads.values()]
  const current = id ? local.threads.get(id) : threads[0]
  return <div className="frame" style={{ '--accent': accent, paddingTop: 32 } as CSSProperties}>
    <section className="card" style={{ height: '100%', gridTemplateRows: 'auto 1fr', padding: 16 }}>
      <select style={{ font: 'inherit', color: 'var(--muted)', background: 'var(--paper)', border: 0 }}
        aria-label="选择线程" value={current?.id || 'new'} onChange={e => select(e.target.value)}>
        <option value="new">新建线程</option>
        {threads.map(t => <option key={t.id} value={t.id}>{t.name || t.id}</option>)}
      </select>
      {(current || id === 'new' || !id && local.connection.state === 'online') &&
        <Composer store={store} host="" thread={current} onCreated={select} />}
    </section>
  </div>
}

function receivePort(event: MessageEvent) {
  if (event.source !== window || event.data !== 'lumi' || !event.ports[0]) return
  window.removeEventListener('message', receivePort)
  const port = event.ports[0]
  port.onmessage = ({ data }: MessageEvent<MainMessage>) => {
    if (data.t !== 'init') return
    const store = indexStore(bridge(port), data.hosts, message => {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: message }))
    })
    const root = createRoot(document.getElementById('root')!)
    const render = () => root.render(
      <LucideProvider size={16} strokeWidth={1.75}>
        {location.hash.startsWith('#composer') ? <Playground store={store} accent={data.appearance.accent} />
          : <App store={store} appearance={data.appearance} mac={data.mac} />}
      </LucideProvider>,
    )
    window.addEventListener('hashchange', render)
    render()
  }
}
window.addEventListener('message', receivePort)
