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
import { subscribeThemeBroadcast } from './theme-engine'

interface IframeSlotProps {
  plugin: PluginRuntimeState
  props: Record<string, unknown>
  theme: ThemeTokens
  rpc: HostRpcService
  pointerEventsBlocked?: boolean
  dockState?: EdgeDockPluginState | null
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
  dockState = null,
  onAiRepair,
  onRestart,
  onDestroy,
}) => {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const propsRef = useRef(props)
  const themeRef = useRef(theme)
  const dockStateRef = useRef<EdgeDockPluginState | null>(dockState)
  const busUnsubsRef = useRef<Map<string, () => void>>(new Map())

  propsRef.current = props
  themeRef.current = theme
  dockStateRef.current = dockState

  const postToFrame = (msg: HostToIframeMessage) => {
    try {
      iframeRef.current?.contentWindow?.postMessage(msg, '*')
    } catch {
      // 忽略已卸载的 iframe
    }
  }

  useEffect(() => {
    postToFrame({ source: 'superagent-host', type: 'props:update', props })
  }, [props])

  useEffect(() => {
    postToFrame({ source: 'superagent-host', type: 'theme:update', tokens: theme })
  }, [theme])

  useEffect(() => {
    if (dockState) {
      postToFrame({ source: 'superagent-host', type: 'dock:state', state: dockState })
    }
  }, [dockState])

  useEffect(() => {
    return subscribeThemeBroadcast((tokens) => {
      postToFrame({ source: 'superagent-host', type: 'theme:update', tokens })
    })
  }, [])

  useEffect(() => {
    const pluginId = plugin.manifest.id
    const handler = (event: MessageEvent) => {
      // 严格校验消息发送方与当前插槽的 iframe contentWindow 一致
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return
      const data = event.data as IframeToHostMessage | undefined
      if (!data || data.source !== 'superagent-plugin' || data.pluginId !== pluginId) return

      if (data.type === 'plugin:mounted') {
        postToFrame({ source: 'superagent-host', type: 'theme:update', tokens: themeRef.current })
        postToFrame({ source: 'superagent-host', type: 'props:update', props: propsRef.current })
        if (dockStateRef.current) {
          postToFrame({ source: 'superagent-host', type: 'dock:state', state: dockStateRef.current })
        }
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
    const unsubTriggerCmd = rpc.on<{ pluginId: string; command: SandboxTriggerCommand }>(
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
      window.removeEventListener('message', handler)
      unsubTriggerCmd()
      for (const unsub of busUnsubsRef.current.values()) {
        unsub()
      }
      busUnsubsRef.current.clear()
    }
  }, [plugin.manifest.id, plugin.manifest.permissions, rpc])

  if (plugin.status === 'error' || plugin.status === 'circuit-broken') {
    return (
      <div
        className="w-full h-full flex flex-col items-center justify-center p-4 gap-3 text-center text-xs"
        style={{ background: 'var(--desk-danger-soft)' }}
      >
        <AlertTriangle size={24} style={{ color: 'var(--desk-danger)' }} />
        <div className="font-semibold" style={{ color: 'var(--desk-danger)' }}>
          {plugin.status === 'circuit-broken' ? '插件已熔断隔离' : '插件渲染出错'}
        </div>
        <div
          className="text-[11px] max-w-full break-words line-clamp-3"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          {plugin.lastError || plugin.circuitBrokenReason || '未知错误'}
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-center">
          <button
            onClick={() => onAiRepair(plugin.manifest.id, plugin.lastError || '插件异常')}
            className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
          >
            <Wand2 size={12} /> AI 修复
          </button>
          <button
            onClick={() => onRestart(plugin.manifest.id)}
            className="desk-btn desk-btn-sm desk-pressable"
          >
            <RotateCcw size={12} /> 重启
          </button>
          <button
            onClick={() => onDestroy(plugin.manifest.id)}
            className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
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
