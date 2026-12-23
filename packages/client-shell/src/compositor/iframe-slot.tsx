import React, { useEffect, useRef } from 'react'
import { AlertTriangle, RotateCcw, Trash2, Wand2 } from 'lucide-react'
import type {
  HostToIframeMessage,
  IframeToHostMessage,
  PluginRuntimeState,
  ThemeTokens,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { subscribeThemeBroadcast } from './theme-engine'

interface IframeSlotProps {
  plugin: PluginRuntimeState
  props: Record<string, unknown>
  theme: ThemeTokens
  rpc: HostRpcService
  pointerEventsBlocked?: boolean
  onAiRepair: (pluginId: string, errorMessage: string) => void
  onRestart: (pluginId: string) => void
  onDestroy: (pluginId: string) => void
}

export const IframeSlot: React.FC<IframeSlotProps> = ({
  plugin,
  props,
  theme,
  rpc,
  pointerEventsBlocked = false,
  onAiRepair,
  onRestart,
  onDestroy,
}) => {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const propsRef = useRef(props)
  const themeRef = useRef(theme)
  const busUnsubsRef = useRef<Map<string, () => void>>(new Map())

  propsRef.current = props
  themeRef.current = theme

  const postToFrame = (msg: HostToIframeMessage) => {
    try {
      iframeRef.current?.contentWindow?.postMessage(msg, '*')
    } catch {
      // ignore detached iframe
    }
  }

  useEffect(() => {
    postToFrame({ source: 'superagent-host', type: 'props:update', props })
  }, [props])

  useEffect(() => {
    postToFrame({ source: 'superagent-host', type: 'theme:update', tokens: theme })
  }, [theme])

  useEffect(() => {
    return subscribeThemeBroadcast((tokens) => {
      postToFrame({ source: 'superagent-host', type: 'theme:update', tokens })
    })
  }, [])

  useEffect(() => {
    const pluginId = plugin.manifest.id
    const handler = (event: MessageEvent) => {
      // Validate sender strictly matches this slot's iframe contentWindow
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return
      const data = event.data as IframeToHostMessage | undefined
      if (!data || data.source !== 'superagent-plugin' || data.pluginId !== pluginId) return

      if (data.type === 'plugin:mounted') {
        postToFrame({ source: 'superagent-host', type: 'theme:update', tokens: themeRef.current })
        postToFrame({ source: 'superagent-host', type: 'props:update', props: propsRef.current })
        void rpc.invoke('sandbox.reportMounted', pluginId).catch(() => undefined)
        return
      }

      if (data.type === 'plugin:error') {
        void rpc
          .invoke('sandbox.reportError', pluginId, { message: data.message, stack: data.stack })
          .catch(() => undefined)
        return
      }

      if (data.type === 'bus:subscribe') {
        if (!plugin.manifest.permissions.includes('bus.sub')) return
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

    window.addEventListener('message', handler)
    return () => {
      window.removeEventListener('message', handler)
      for (const unsub of busUnsubsRef.current.values()) {
        unsub()
      }
      busUnsubsRef.current.clear()
    }
  }, [plugin.manifest.id, plugin.manifest.permissions, rpc])

  if (plugin.status === 'error' || plugin.status === 'circuit-broken') {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center p-4 gap-3 text-center text-xs bg-red-950/35">
        <AlertTriangle size={24} className="text-red-400" />
        <div className="font-semibold text-red-200">
          {plugin.status === 'circuit-broken' ? '插件已熔断隔离' : '插件渲染出错'}
        </div>
        <div className="text-[11px] opacity-80 max-w-full break-words line-clamp-3">
          {plugin.lastError || plugin.circuitBrokenReason || '未知错误'}
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-center">
          <button
            onClick={() => onAiRepair(plugin.manifest.id, plugin.lastError || '插件异常')}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-500/25 text-sky-200 border border-sky-400/40 cursor-pointer"
          >
            <Wand2 size={12} /> AI 修复
          </button>
          <button
            onClick={() => onRestart(plugin.manifest.id)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 border border-white/20 cursor-pointer"
          >
            <RotateCcw size={12} /> 重启
          </button>
          <button
            onClick={() => onDestroy(plugin.manifest.id)}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-500/25 text-red-200 border border-red-400/40 cursor-pointer"
          >
            <Trash2 size={12} /> 销毁
          </button>
        </div>
      </div>
    )
  }

  return (
    <iframe
      ref={iframeRef}
      title={plugin.manifest.name}
      sandbox="allow-scripts"
      src={`plugin://${plugin.manifest.id}/index.html?v=${plugin.bundleNonce}`}
      className="w-full h-full border-0 bg-transparent block"
      style={{
        pointerEvents: pointerEventsBlocked ? 'none' : 'auto',
      }}
    />
  )
}
