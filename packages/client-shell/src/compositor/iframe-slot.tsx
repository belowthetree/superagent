import React, { useEffect, useRef } from 'react'
import { AlertTriangle, RotateCcw, Trash2, Wand2 } from 'lucide-react'
import type {
  EdgeDockPluginState,
  HostToIframeMessage,
  IframeToHostMessage,
  PluginRuntimeState,
  SandboxTriggerCommand,
  ThemeTokens,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { useI18n } from '@superagent/builtin-plugins/client/core'
import { subscribeThemeBroadcast } from './theme-engine'

interface IframeSlotProps {
  plugin: PluginRuntimeState
  props: Record<string, unknown>
  theme: ThemeTokens
  rpc: HostRpcService
  pointerEventsBlocked?: boolean
  dockState?: EdgeDockPluginState | null
  mode?: 'widget' | 'router-detail'
  queryParams?: Record<string, string>
  onDetailError?: (message: string) => void
  onAiRepair: (pluginId: string, errorMessage: string) => void
  onRestart: (pluginId: string) => void
  onDestroy: (pluginId: string) => void
}

const iframeWindowDispatchMap = new WeakMap<Window, (event: MessageEvent) => void>()
const fallbackIframeHandlers = new Set<(event: MessageEvent) => void>()
let globalMessageListenerBound = false

function ensureGlobalIframeMessageDispatcher(): void {
  if (globalMessageListenerBound || typeof window === 'undefined') return
  globalMessageListenerBound = true
  window.addEventListener('message', (event: MessageEvent) => {
    const src = event.source
    if (src && typeof (src as Window).postMessage === 'function') {
      const direct = iframeWindowDispatchMap.get(src as Window)
      if (direct) {
        direct(event)
        return
      }
    }
    for (const fn of fallbackIframeHandlers) {
      fn(event)
    }
  })
}

export const IframeSlot: React.FC<IframeSlotProps> = ({
  plugin,
  props,
  theme,
  rpc,
  pointerEventsBlocked = false,
  dockState = null,
  mode = 'widget',
  queryParams,
  onDetailError,
  onAiRepair,
  onRestart,
  onDestroy,
}) => {
  const { l } = useI18n()
  const isDetailMode = mode === 'router-detail'
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const propsRef = useRef(props)
  const themeRef = useRef(theme)
  const permissionsRef = useRef(plugin.manifest.permissions)
  const dockStateRef = useRef<EdgeDockPluginState | null>(dockState)
  const onDetailErrorRef = useRef(onDetailError)
  const lRef = useRef(l)
  const busUnsubsRef = useRef<Map<string, () => void>>(new Map())
  const lastPostedThemeJsonRef = useRef<string>('')
  const bindContentWindowRef = useRef<(() => void) | null>(null)

  propsRef.current = props
  themeRef.current = theme
  permissionsRef.current = plugin.manifest.permissions
  dockStateRef.current = dockState
  onDetailErrorRef.current = onDetailError
  lRef.current = l

  const postToFrame = (msg: HostToIframeMessage) => {
    try {
      iframeRef.current?.contentWindow?.postMessage(msg, '*')
    } catch {
      // 忽略已卸载的 iframe
    }
  }

  const postThemeOnce = (tokens: ThemeTokens, force = false) => {
    const nextJson = JSON.stringify(tokens)
    if (!force && nextJson === lastPostedThemeJsonRef.current) return
    lastPostedThemeJsonRef.current = nextJson
    postToFrame({ source: 'superagent-host', type: 'theme:update', tokens })
  }

  useEffect(() => {
    postToFrame({ source: 'superagent-host', type: 'props:update', props })
  }, [props])

  useEffect(() => {
    postThemeOnce(theme)
  }, [theme])

  useEffect(() => {
    if (dockState) {
      postToFrame({ source: 'superagent-host', type: 'dock:state', state: dockState })
    }
  }, [dockState])

  useEffect(() => {
    return subscribeThemeBroadcast((tokens) => {
      postThemeOnce(tokens)
    })
  }, [])

  useEffect(() => {
    ensureGlobalIframeMessageDispatcher()
    const pluginId = plugin.manifest.id
    let mountedOk = false
    let boundWin: Window | null = null
    const mountTimer = isDetailMode
      ? window.setTimeout(() => {
          if (!mountedOk) {
            onDetailErrorRef.current?.(lRef.current('详情视图加载超时', 'Detail view timed out'))
          }
        }, 4000)
      : null

    const handler = (event: MessageEvent) => {
      // 严格校验消息发送方与当前插槽的 iframe contentWindow 一致
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return
      const data = event.data as IframeToHostMessage | undefined
      if (!data || data.source !== 'superagent-plugin' || data.pluginId !== pluginId) return

      if (data.type === 'plugin:mounted') {
        mountedOk = true
        if (mountTimer) window.clearTimeout(mountTimer)
        postThemeOnce(themeRef.current, true)
        postToFrame({ source: 'superagent-host', type: 'props:update', props: propsRef.current })
        if (!isDetailMode && dockStateRef.current) {
          postToFrame({ source: 'superagent-host', type: 'dock:state', state: dockStateRef.current })
        }
        // router-detail 模式隔离：跳过全局 reportMounted，避免污染主挂件状态
        if (!isDetailMode) {
          void rpc.invoke('sandbox.reportMounted', pluginId).catch(() => undefined)
        }
        return
      }

      if (data.type === 'plugin:error') {
        if (mountTimer) window.clearTimeout(mountTimer)
        // router-detail 模式本地拦截错误降级回 L1，严禁调用全局 sandbox.reportError 拖垮主插件或触发器
        if (isDetailMode) {
          onDetailErrorRef.current?.(
            data.message || lRef.current('详情视图渲染异常', 'Detail view render error')
          )
          return
        }
        void rpc
          .invoke('sandbox.reportError', pluginId, { message: data.message, stack: data.stack })
          .catch(() => undefined)
        return
      }

      if (data.type === 'bus:subscribe') {
        if (!permissionsRef.current.includes('bus.sub')) return
        if (busUnsubsRef.current.has(data.topic)) return
        const unsub = rpc.on<{ topic: string; payload: unknown }>('bus:event', (ev) => {
          if (ev.topic === data.topic) {
            postToFrame({
              source: 'superagent-host',
              type: 'bus:event',
              topic: ev.topic,
              payload: ev.payload,
            })
          }
        })
        busUnsubsRef.current.set(data.topic, unsub)
        return
      }

      if (data.type === 'bus:unsubscribe') {
        const unsub = busUnsubsRef.current.get(data.topic)
        if (unsub) {
          unsub()
          busUnsubsRef.current.delete(data.topic)
        }
        return
      }

      if (data.type === 'rpc:call') {
        void rpc
          .invoke('sandbox.pluginCall', pluginId, data.method, data.args)
          .then((result) => {
            postToFrame({
              source: 'superagent-host',
              type: 'rpc:reply',
              reqId: data.reqId,
              ok: true,
              result,
            })
          })
          .catch((err) => {
            postToFrame({
              source: 'superagent-host',
              type: 'rpc:reply',
              reqId: data.reqId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          })
      }
    }

    const bindContentWindow = () => {
      const cw = iframeRef.current?.contentWindow ?? null
      if (cw) {
        if (boundWin && boundWin !== cw) {
          iframeWindowDispatchMap.delete(boundWin)
        }
        boundWin = cw
        iframeWindowDispatchMap.set(cw, handler)
        fallbackIframeHandlers.delete(handler)
      } else {
        fallbackIframeHandlers.add(handler)
      }
    }
    bindContentWindowRef.current = bindContentWindow
    bindContentWindow()

    const unsubTriggerCmd = isDetailMode
      ? () => undefined
      : rpc.on<{ pluginId: string; command: SandboxTriggerCommand }>(
          'sandbox:trigger-command',
          (ev) => {
            if (ev?.pluginId === pluginId && ev.command) {
              postToFrame({
                source: 'superagent-host',
                type: 'trigger:command',
                command: ev.command,
              })
            }
          }
        )
    return () => {
      if (mountTimer) window.clearTimeout(mountTimer)
      bindContentWindowRef.current = null
      if (boundWin) {
        iframeWindowDispatchMap.delete(boundWin)
        boundWin = null
      }
      fallbackIframeHandlers.delete(handler)
      unsubTriggerCmd()
      for (const unsub of busUnsubsRef.current.values()) {
        unsub()
      }
      busUnsubsRef.current.clear()
    }
  }, [plugin.manifest.id, rpc, isDetailMode])

  if (plugin.status === 'error' || plugin.status === 'circuit-broken') {
    return (
      <div
        className="w-full h-full flex flex-col items-center justify-center p-4 gap-3 text-center text-xs"
        style={{ background: 'var(--desk-danger-soft)' }}
      >
        <AlertTriangle size={24} style={{ color: 'var(--desk-danger)' }} />
        <div className="font-semibold" style={{ color: 'var(--desk-danger)' }}>
          {plugin.status === 'circuit-broken'
            ? l('插件已熔断隔离', 'Plugin circuit-broken')
            : l('插件渲染出错', 'Plugin render error')}
        </div>
        <div
          className="text-[11px] max-w-full break-words line-clamp-3"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          {plugin.lastError || plugin.circuitBrokenReason || l('未知错误', 'Unknown error')}
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-center">
          <button
            onClick={() => onAiRepair(plugin.manifest.id, plugin.lastError || l('插件异常', 'Plugin error'))}
            className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
          >
            <Wand2 size={12} /> {l('AI 修复', 'AI Repair')}
          </button>
          <button
            onClick={() => onRestart(plugin.manifest.id)}
            className="desk-btn desk-btn-sm desk-pressable"
          >
            <RotateCcw size={12} /> {l('重启', 'Restart')}
          </button>
          <button
            onClick={() => onDestroy(plugin.manifest.id)}
            className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
          >
            <Trash2 size={12} /> {l('销毁', 'Destroy')}
          </button>
        </div>
      </div>
    )
  }

  const extraQuery = queryParams
    ? Object.entries(queryParams)
        .filter(([, v]) => v !== undefined && v !== '')
        .map(([k, v]) => `&${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('')
    : ''

  return (
    <iframe
      ref={iframeRef}
      onLoad={() => bindContentWindowRef.current?.()}
      title={plugin.manifest.name}
      sandbox="allow-scripts"
      src={`plugin://${plugin.manifest.id}/index.html?v=${plugin.bundleNonce}${extraQuery}`}
      className="w-full h-full border-0 bg-transparent block"
      style={{
        pointerEvents: pointerEventsBlocked ? 'none' : 'auto',
      }}
    />
  )
}
