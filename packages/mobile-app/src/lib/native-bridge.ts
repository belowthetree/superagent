import { Capacitor, registerPlugin } from '@capacitor/core'
import { App as CapApp } from '@capacitor/app'
import { Network as CapNetwork } from '@capacitor/network'
import type { NetworkType } from '@superagent/remote-client'

export interface KeystorePluginContract {
  getItem(opts: { key: string }): Promise<{ value: string | null }>
  setItem(opts: { key: string; value: string }): Promise<void>
  removeItem(opts: { key: string }): Promise<void>
  keys(): Promise<{ keys: string[] }>
}

export interface ForegroundBridgeEventMap {
  networkChanged: { type: NetworkType; connected: boolean }
  deepLink: { url: string; hostId?: string; sessionId?: string }
}

export interface NativeWindowInsets {
  imeOpen: boolean
  imeHeightDp: number
  cornerTopDp: number
  cornerBottomDp: number
  cornerHorizontalDp: number
}

export interface ForegroundBridgePluginContract {
  startForegroundService(opts: { title: string; text: string }): Promise<{ started: boolean }>
  stopForegroundService(): Promise<{ stopped: boolean }>
  updateForegroundStatus(opts: { title: string; text: string }): Promise<void>
  notifyHighPriority(opts: {
    id: number
    title: string
    body: string
    hostId?: string
    sessionId?: string
    deepLink?: string
  }): Promise<{ notified: boolean }>
  requestNotificationPermission(): Promise<{ granted: boolean }>
  requestCameraPermission(): Promise<{ granted: boolean; state?: string }>
  openAppSettings(): Promise<{ opened: boolean }>
  setSystemBarsStyle(opts: { isDark: boolean; backgroundColor: string }): Promise<{ applied: boolean }>
  getWindowInsets(): Promise<NativeWindowInsets>
  isIgnoringBatteryOptimizations(): Promise<{ ignoring: boolean }>
  requestIgnoreBatteryOptimizations(): Promise<{ requested: boolean }>
  getPendingDeepLink(): Promise<{ url: string | null }>
  addListener<K extends keyof ForegroundBridgeEventMap>(
    eventName: K,
    listener: (data: ForegroundBridgeEventMap[K]) => void
  ): Promise<{ remove: () => Promise<void> }>
}

interface NativeBarcodePlugin {
  isSupported?: () => Promise<{ supported: boolean }>
  scan?: () => Promise<{ barcodes?: Array<{ rawValue?: string }> }>
}

const NativeKeystore = registerPlugin<KeystorePluginContract>('SuperagentKeystore')
const NativeForegroundBridge = registerPlugin<ForegroundBridgePluginContract>(
  'SuperagentForegroundBridge'
)

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

export function getNativeKeystorePlugin(): KeystorePluginContract | null {
  return isNativeAndroid() ? NativeKeystore : null
}

export function getForegroundBridge(): ForegroundBridgePluginContract | null {
  return isNativeAndroid() ? NativeForegroundBridge : null
}

export async function startKeepAlive(hostName: string, channelLabel: string): Promise<boolean> {
  const bridge = getForegroundBridge()
  if (!bridge) return false
  try {
    const perm = await bridge.requestNotificationPermission()
    if (!perm.granted) return false
    const res = await bridge.startForegroundService({
      title: `已连接到 ${hostName}`,
      text: `通道：${channelLabel} · E2EE 已启用`,
    })
    return Boolean(res.started)
  } catch {
    return false
  }
}

export async function updateKeepAlive(hostName: string, channelLabel: string): Promise<void> {
  const bridge = getForegroundBridge()
  if (!bridge) return
  try {
    await bridge.updateForegroundStatus({
      title: `已连接到 ${hostName}`,
      text: `通道：${channelLabel} · E2EE 已启用`,
    })
  } catch {
    // ignore
  }
}

export async function stopKeepAlive(): Promise<void> {
  const bridge = getForegroundBridge()
  if (!bridge) return
  try {
    await bridge.stopForegroundService()
  } catch {
    // ignore
  }
}

export async function postHighPriorityNotification(params: {
  id: number
  title: string
  body: string
  hostId?: string
  sessionId?: string
}): Promise<boolean> {
  const bridge = getForegroundBridge()
  if (bridge) {
    try {
      const qs = new URLSearchParams()
      if (params.hostId) qs.set('hostId', params.hostId)
      if (params.sessionId) qs.set('sessionId', params.sessionId)
      const deepLink = qs.toString() ? `superagent://session?${qs.toString()}` : undefined
      const res = await bridge.notifyHighPriority({
        id: params.id,
        title: params.title,
        body: params.body,
        hostId: params.hostId,
        sessionId: params.sessionId,
        deepLink,
      })
      return Boolean(res.notified)
    } catch {
      return false
    }
  }
  // Browser Notification fallback when granted (never blocks).
  const NotifCtor = (globalThis as {
    Notification?: {
      new (title: string, opts?: { body?: string }): unknown
      permission?: string
      requestPermission?: () => Promise<string>
    }
  }).Notification
  if (NotifCtor && NotifCtor.permission === 'granted') {
    try {
      new NotifCtor(params.title, { body: params.body })
      return true
    } catch {
      return false
    }
  }
  return false
}

export async function requestBatteryOptimizationWhitelist(): Promise<boolean> {
  const bridge = getForegroundBridge()
  if (!bridge) return false
  try {
    const cur = await bridge.isIgnoringBatteryOptimizations()
    if (cur.ignoring) return true
    const req = await bridge.requestIgnoreBatteryOptimizations()
    return Boolean(req.requested)
  } catch {
    return false
  }
}

export async function checkIgnoringBatteryOptimizations(): Promise<boolean> {
  const bridge = getForegroundBridge()
  if (!bridge) return false
  try {
    return Boolean((await bridge.isIgnoringBatteryOptimizations()).ignoring)
  } catch {
    return false
  }
}

export async function requestAppNotificationPermission(): Promise<boolean> {
  const bridge = getForegroundBridge()
  if (bridge) {
    try {
      return Boolean((await bridge.requestNotificationPermission()).granted)
    } catch {
      return false
    }
  }
  const NotifCtor = (globalThis as {
    Notification?: { requestPermission?: () => Promise<string> }
  }).Notification
  if (NotifCtor && typeof NotifCtor.requestPermission === 'function') {
    try {
      const res = await NotifCtor.requestPermission()
      return res === 'granted'
    } catch {
      return false
    }
  }
  return false
}

export async function requestAppCameraPermission(): Promise<{
  granted: boolean
  state?: string
}> {
  const bridge = getForegroundBridge()
  if (bridge) {
    try {
      const res = await bridge.requestCameraPermission()
      return { granted: Boolean(res.granted), state: res.state }
    } catch {
      return { granted: false, state: 'error' }
    }
  }
  return { granted: true, state: 'web' }
}

export async function openAppSystemSettings(): Promise<boolean> {
  const bridge = getForegroundBridge()
  if (!bridge) return false
  try {
    return Boolean((await bridge.openAppSettings()).opened)
  } catch {
    return false
  }
}

export async function syncNativeSystemBars(
  isDark: boolean,
  backgroundColor: string
): Promise<boolean> {
  const bridge = getForegroundBridge()
  if (!bridge) return false
  try {
    return Boolean((await bridge.setSystemBarsStyle({ isDark, backgroundColor })).applied)
  } catch {
    return false
  }
}

export async function syncNativeWindowInsets(): Promise<NativeWindowInsets | null> {
  const bridge = getForegroundBridge()
  if (!bridge) return null
  try {
    const insets = await bridge.getWindowInsets()
    const g = globalThis as {
      document?: {
        documentElement?: {
          style: { setProperty: (name: string, value: string) => void }
          dataset: Record<string, string | undefined>
        }
      }
      window?: {
        dispatchEvent: (event: Event) => boolean
      }
    }
    const r = g.document?.documentElement
    if (r) {
      r.style.setProperty('--sa-corner-top', `${Number(insets.cornerTopDp || 0).toFixed(1)}px`)
      r.style.setProperty('--sa-corner-bottom', `${Number(insets.cornerBottomDp || 0).toFixed(1)}px`)
      r.style.setProperty('--sa-corner-x', `${Number(insets.cornerHorizontalDp || 0).toFixed(1)}px`)
      r.style.setProperty('--sa-ime-height', `${Math.max(0, Math.round(insets.imeHeightDp || 0))}px`)
      r.dataset.imeOpen = insets.imeOpen ? 'true' : 'false'
    }
    if (g.window && typeof CustomEvent === 'function') {
      g.window.dispatchEvent(new CustomEvent('superagent:insets', { detail: insets }))
    }
    return insets
  } catch {
    return null
  }
}

export function isNativeBarcodeScannerAvailable(): boolean {
  if (!isNativeAndroid()) return false
  return Capacitor.isPluginAvailable('BarcodeScanner')
}

export async function scanWithNativeBarcodeScanner(): Promise<string | null> {
  if (!isNativeBarcodeScannerAvailable()) return null
  try {
    const plugin = registerPlugin<NativeBarcodePlugin>('BarcodeScanner')
    if (typeof plugin.isSupported === 'function') {
      const sup = await plugin.isSupported()
      if (!sup.supported) return null
    }
    if (typeof plugin.scan !== 'function') return null
    const res = await plugin.scan()
    const value = res.barcodes?.find((b) => typeof b.rawValue === 'string' && b.rawValue.trim())?.rawValue
    return value?.trim() || null
  } catch {
    return null
  }
}

export type MobileBackAction =
  | 'close-pair-modal'
  | 'close-pane-image-preview'
  | 'close-pane-drawer'
  | 'exit-chat'
  | 'exit-router'
  | 'minimize-app'

export function resolveMobileBackAction(state: {
  pairModalOpen: boolean
  paneImagePreviewOpen?: boolean
  paneDrawerOpen?: boolean
  activeChatSessionId: string | null
  activeRouterId: string | null
}): MobileBackAction {
  if (state.pairModalOpen) return 'close-pair-modal'
  if (state.paneImagePreviewOpen) return 'close-pane-image-preview'
  if (state.paneDrawerOpen) return 'close-pane-drawer'
  if (state.activeChatSessionId) return 'exit-chat'
  if (state.activeRouterId) return 'exit-router'
  return 'minimize-app'
}

export async function minimizeApp(): Promise<void> {
  if (!isNativeAndroid()) return
  try {
    await CapApp.minimizeApp()
  } catch {
    // ignore minimize failures on non-Android/restricted environments
  }
}

export function subscribeAppLifecycle(handlers: {
  onForeground: () => void
  onBackground?: () => void
  onNetworkChange: (type: NetworkType) => void
  onDeepLink: (url: string) => void
  onBackButton?: () => void
}): () => void {
  const removers: Array<() => void> = []
  let disposed = false

  if (Capacitor.isNativePlatform()) {
    void CapApp.addListener('appStateChange', ({ isActive }) => {
      if (disposed) return
      if (isActive) handlers.onForeground()
      else handlers.onBackground?.()
    }).then((h) => {
      if (disposed) void h.remove()
      else removers.push(() => void h.remove())
    })

    void CapApp.addListener('appUrlOpen', ({ url }) => {
      if (!disposed && url) handlers.onDeepLink(url)
    }).then((h) => {
      if (disposed) void h.remove()
      else removers.push(() => void h.remove())
    })

    if (handlers.onBackButton) {
      void CapApp.addListener('backButton', () => {
        if (!disposed) handlers.onBackButton?.()
      }).then((h) => {
        if (disposed) void h.remove()
        else removers.push(() => void h.remove())
      })
    }

    void CapNetwork.addListener('networkStatusChange', (status) => {
      if (disposed) return
      const mapped: NetworkType =
        status.connectionType === 'wifi'
          ? 'wifi'
          : status.connectionType === 'cellular'
            ? 'cellular'
            : status.connected
              ? 'unknown'
              : 'none'
      handlers.onNetworkChange(mapped)
    }).then((h) => {
      if (disposed) void h.remove()
      else removers.push(() => void h.remove())
    })

    const bridge = getForegroundBridge()
    if (bridge) {
      void bridge.getPendingDeepLink().then(({ url }) => {
        if (!disposed && url) handlers.onDeepLink(url)
      }).catch(() => undefined)

      void bridge.addListener('networkChanged', ({ type }) => {
        if (!disposed) handlers.onNetworkChange(type)
      }).then((h) => {
        if (disposed) void h.remove()
        else removers.push(() => void h.remove())
      })

      void bridge.addListener('deepLink', ({ url }) => {
        if (!disposed && url) handlers.onDeepLink(url)
      }).then((h) => {
        if (disposed) void h.remove()
        else removers.push(() => void h.remove())
      })
    }
  } else {
    const doc = (globalThis as {
      document?: {
        visibilityState: string
        addEventListener: (ev: string, fn: () => void) => void
        removeEventListener: (ev: string, fn: () => void) => void
      }
    }).document
    const win = (globalThis as {
      window?: {
        addEventListener: (ev: string, fn: () => void) => void
        removeEventListener: (ev: string, fn: () => void) => void
      }
    }).window
    if (doc && win) {
      const onVis = () => {
        if (doc.visibilityState === 'visible') handlers.onForeground()
        else handlers.onBackground?.()
      }
      const onOnline = () => handlers.onNetworkChange('unknown')
      doc.addEventListener('visibilitychange', onVis)
      win.addEventListener('online', onOnline)
      removers.push(() => {
        doc.removeEventListener('visibilitychange', onVis)
        win.removeEventListener('online', onOnline)
      })
    }
  }

  return () => {
    disposed = true
    for (const r of removers) r()
  }
}

export function parseDeepLink(rawUrl: string):
  | { kind: 'pair'; uri: string }
  | { kind: 'session'; hostId?: string; sessionId: string }
  | null {
  const trimmed = rawUrl.trim()
  if (trimmed.startsWith('superagent://pair#')) {
    return { kind: 'pair', uri: trimmed }
  }
  if (trimmed.startsWith('superagent://session')) {
    try {
      const parsed = new URL(trimmed)
      const sessionId = parsed.searchParams.get('sessionId')?.trim()
      const hostId = parsed.searchParams.get('hostId')?.trim() || undefined
      if (sessionId) return { kind: 'session', hostId, sessionId }
    } catch {
      return null
    }
  }
  return null
}
