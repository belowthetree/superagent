import { contextBridge, ipcRenderer } from 'electron'
import type { LlmMessage, SandboxBridge, ThemeTokens } from '@superagent/shared'

// Resolve pluginId from plugin://<pluginId>/... URL
function getPluginId(): string {
  try {
    const loc = (globalThis as { location?: { href?: string } }).location
    if (loc?.href) {
      const url = new URL(loc.href)
      if (url.protocol === 'plugin:') return url.hostname
    }
  } catch {
    // ignore
  }
  return 'unknown'
}

const pluginId = getPluginId()

// Immediately respond to main-process health pings on the renderer main thread.
// If the plugin executes `while (true) {}`, this listener cannot fire and the watchdog circuit-breaks it.
ipcRenderer.on('sandbox:ping', (_event, seq: number) => {
  ipcRenderer.send('sandbox:pong', { pluginId, seq, ts: Date.now() })
})

const propsHandlers = new Set<(props: Record<string, unknown>) => void>()
const themeHandlers = new Set<(tokens: ThemeTokens) => void>()
const busHandlers = new Map<string, Set<(payload: unknown) => void>>()

ipcRenderer.on('sandbox:props', (_event, props: Record<string, unknown>) => {
  for (const h of propsHandlers) {
    try {
      h(props)
    } catch {
      // swallow listener errors
    }
  }
})

ipcRenderer.on('sandbox:theme', (_event, tokens: ThemeTokens) => {
  applyThemeTokens(tokens)
  for (const h of themeHandlers) {
    try {
      h(tokens)
    } catch {
      // swallow listener errors
    }
  }
})

ipcRenderer.on('sandbox:bus-event', (_event, msg: { topic: string; payload: unknown }) => {
  const set = busHandlers.get(msg.topic)
  if (!set) return
  for (const h of set) {
    try {
      h(msg.payload)
    } catch {
      // swallow
    }
  }
})

function applyThemeTokens(tokens: ThemeTokens) {
  const doc = (globalThis as { document?: { documentElement?: { style: { setProperty(k: string, v: string): void } } } }).document
  const root = doc?.documentElement
  if (!root || !tokens) return
  for (const [k, v] of Object.entries(tokens)) {
    if (k.startsWith('--desk-') && typeof v === 'string') {
      root.style.setProperty(k, v)
    }
  }
}

function call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke('sandbox:rpc', pluginId, method, args) as Promise<T>
}

const sandboxBridge: SandboxBridge = {
  pluginId,
  call,
  storage: {
    get: (key: string) => call('storage.get', key),
    set: (key: string, value: unknown) => call('storage.set', key, value),
    remove: (key: string) => call('storage.remove', key),
    list: () => call('storage.list'),
  },
  fs: {
    read: (relPath: string) => call('fs.read', relPath),
    write: (relPath: string, content: string) => call('fs.write', relPath, content),
    list: (relDir?: string) => call('fs.list', relDir),
  },
  clipboard: {
    readText: () => call('clipboard.readText'),
    writeText: (text: string) => call('clipboard.writeText', text),
  },
  shell: {
    openExternal: (url: string) => call('shell.openExternal', url),
    launchApp: (target: string) => call('shell.launchApp', target),
  },
  os: {
    listWindows: () => call('os.listWindows'),
    focusWindow: (hwnd: string) => call('os.focusWindow', hwnd),
  },
  llm: {
    chat: (messages: LlmMessage[], options?: { temperature?: number }) =>
      call('llm.chat', messages, options),
  },
  bus: {
    publish: (topic: string, payload?: unknown) => call('bus.publish', topic, payload),
    subscribe: (topic: string, handler: (payload: unknown) => void) => {
      let set = busHandlers.get(topic)
      if (!set) {
        set = new Set()
        busHandlers.set(topic, set)
        void call('bus.subscribe', topic)
      }
      set.add(handler)
      return () => {
        set?.delete(handler)
        if (set && set.size === 0) {
          busHandlers.delete(topic)
          void call('bus.unsubscribe', topic)
        }
      }
    },
  },
  __notifyMounted() {
    ipcRenderer.send('sandbox:mounted', { pluginId, ts: Date.now() })
  },
  __reportError(error: { message: string; stack?: string; phase?: string }) {
    ipcRenderer.send('sandbox:error', { pluginId, ...error, ts: Date.now() })
  },
  __onPropsChange(handler: (props: Record<string, unknown>) => void) {
    propsHandlers.add(handler)
    return () => {
      propsHandlers.delete(handler)
    }
  },
  __onThemeChange(handler: (tokens: ThemeTokens) => void) {
    themeHandlers.add(handler)
    return () => {
      themeHandlers.delete(handler)
    }
  },
}

contextBridge.exposeInMainWorld('superagent', sandboxBridge)
