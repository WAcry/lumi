import { createRoot } from 'react-dom/client'
import { LucideProvider } from 'lucide-react'
import { App } from './App'
import { bridge } from './bridge'
import { indexStore } from './indexStore'
import type { MainMessage } from '../shared/messages'
import './style.css'
import './composer/chips.css'

function receivePort(event: MessageEvent) {
  if (event.source !== window || event.data !== 'lumi' || !event.ports[0]) return
  window.removeEventListener('message', receivePort)
  const port = event.ports[0]
  port.onmessage = ({ data }: MessageEvent<MainMessage>) => {
    if (data.t !== 'init') return
    const store = indexStore(bridge(port), data.hosts, message => {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: message }))
    })
    createRoot(document.getElementById('root')!).render(
      <LucideProvider size={16} strokeWidth={1.75}>
        <App store={store} appearance={data.appearance} mac={data.mac} />
      </LucideProvider>,
    )
  }
}
window.addEventListener('message', receivePort)
