import { createRoot } from 'react-dom/client'
import { LucideProvider } from 'lucide-react'
import { App } from './App'
import { bridge } from './bridge'
import { indexStore } from './indexStore'
import { libraryStore, openLibrary } from './library/store'
import { openJournal } from './composer/journal'
import { reportLeaving } from './pointer'
import { watchDrags } from './strip/drag'
import { connectWindows } from './windows'
import type { MainMessage } from '../shared/messages'
import './style.css'
import './composer/chips.css'

async function receivePort(event: MessageEvent) {
  if (event.source !== window || event.data !== 'lumi' || !event.ports[0]) return
  window.removeEventListener('message', receivePort)
  const port = event.ports[0]
  const [journal, library] = await Promise.all([
    openJournal().catch(() => undefined), openLibrary().catch(() => libraryStore()),
  ])
  port.onmessage = ({ data }: MessageEvent<MainMessage>) => {
    if (data.t !== 'init') return
    const client = bridge(port)
    const store = indexStore(client, data.preferences, data.info, message => {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: message }))
    }, library, journal)
    client.onClose(async () => {
      const reason = await store.drafts.prepareClose(() => window.dispatchEvent(new Event('lumi-flush')))
      return reason || library.flush()
    })
    connectWindows(client)
    reportLeaving(document)
    watchDrags(document)
    createRoot(document.getElementById('root')!).render(
      <LucideProvider size={16} strokeWidth={1.75}>
        <App store={store} mac={data.mac} />
      </LucideProvider>,
    )
  }
}
window.addEventListener('message', receivePort)
