import { contextBridge, ipcRenderer, webUtils } from 'electron'

contextBridge.exposeInMainWorld('getPathForFile', (file: File) => webUtils.getPathForFile(file))

// Only transfer the dedicated port. No Node or generic IPC API crosses worlds.
ipcRenderer.once('lumi', event => {
  window.postMessage('lumi', '*', event.ports)
})
