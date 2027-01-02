import { contextBridge, ipcRenderer } from 'electron'
import type { DeskHostBridge, RpcEventFrame, WindowRole } from '@superagent/shared'

function resolveWindowRole(): WindowRole {
  const loc = (globalThis as { location?: { hash?: string } }).location
  const hash = (loc?.hash || '').replace(/^#\/?/, '').toLowerCase()
  if (hash.startsWith('topbar')) return 'topbar'
  if (hash.startsWith('overlay-dock')) return 'overlay-dock'
  if (hash.startsWith('overlay')) return 'overlay'
  if (hash.startsWith('widget-window')) return 'widget-window'
  if (hash.startsWith('agent-settings')) return 'agent-settings'
  if (hash.startsWith('agent-home')) return 'agent-home'
  if (hash.startsWith('explorer')) return 'explorer'
  if (hash.startsWith('edge-dock')) return 'edge-dock'
  if (hash.startsWith('parked-window')) return 'parked-window'
  if (hash.startsWith('tray-popup')) return 'tray-popup'
  if (hash.startsWith('recovery')) return 'recovery'
  return 'desktop'
}

const bridge: DeskHostBridge = {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    return ipcRenderer.invoke('cordis:rpc', method, args) as Promise<T>
  },
  onEvent(handler: (frame: RpcEventFrame) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, frame: RpcEventFrame) => {
      handler(frame)
    }
    ipcRenderer.on('cordis:event', listener)
    return () => {
      ipcRenderer.removeListener('cordis:event', listener)
    }
  },
  sendHeartbeat(): void {
    ipcRenderer.send('cordis:heartbeat')
  },
  getWindowRole(): WindowRole {
    return resolveWindowRole()
  },
  setOverlayInteractive(interactive: boolean): Promise<void> {
    return ipcRenderer.invoke('overlay:set-interactive', interactive)
  },
  setSubscribedEvents(events: string[]): void {
    ipcRenderer.send('cordis:set-subs', events)
  },
}

contextBridge.exposeInMainWorld('deskHost', bridge)
