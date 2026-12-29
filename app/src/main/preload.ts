import { ipcRenderer } from 'electron'

// Only transfer the dedicated port. No Node or generic IPC API crosses worlds.
ipcRenderer.once('lumi', event => {
  window.postMessage('lumi', '*', event.ports)
})
