import React, { useEffect, useRef, useState } from 'react'
import type { IframeToHostMessage, TrialMountPayload } from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'

/**
 * Runs hidden isolated `<iframe sandbox="allow-scripts">` trial mounts during the
 * AI Self-Healing Loop's 1500ms observation window and reports `mounted` or `error` back to host.
 */
export const TrialSandboxRunner: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const [trial, setTrial] = useState<TrialMountPayload | null>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const reportedRef = useRef<string | null>(null)

  useEffect(() => {
    const unsub = rpc.on<TrialMountPayload>('ai:trial-mount', (payload) => {
      reportedRef.current = null
      setTrial(payload)
    })
    return unsub
  }, [rpc])

  useEffect(() => {
    if (!trial) return

    const onMessage = (event: MessageEvent) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return
      const data = event.data as IframeToHostMessage | undefined
      if (!data || data.source !== 'superagent-plugin' || data.pluginId !== trial.pluginId) return
      if (reportedRef.current === trial.trialId) return

      if (data.type === 'plugin:mounted') {
        reportedRef.current = trial.trialId
        void rpc.invoke('agent.reportTrialResult', trial.trialId, { ok: true }).catch(() => undefined)
        setTrial(null)
      } else if (data.type === 'plugin:error') {
        reportedRef.current = trial.trialId
        void rpc
          .invoke('agent.reportTrialResult', trial.trialId, {
            ok: false,
            message: data.message,
            stack: data.stack,
            phase: data.phase,
          })
          .catch(() => undefined)
        setTrial(null)
      }
    }

    window.addEventListener('message', onMessage)
    const cleanupTimer = window.setTimeout(() => {
      setTrial((cur) => (cur?.trialId === trial.trialId ? null : cur))
    }, trial.timeoutMs + 250)

    return () => {
      window.removeEventListener('message', onMessage)
      window.clearTimeout(cleanupTimer)
    }
  }, [trial, rpc])

  if (!trial) return null

  return (
    <iframe
      ref={iframeRef}
      key={trial.trialId}
      title={`trial-${trial.pluginId}`}
      sandbox="allow-scripts"
      src={`plugin://${trial.pluginId}/index.html?v=${trial.bundleNonce}&trialId=${encodeURIComponent(trial.trialId)}`}
      style={{
        position: 'fixed',
        width: 360,
        height: 260,
        left: -9999,
        top: -9999,
        opacity: 0,
        pointerEvents: 'none',
        border: 0,
      }}
    />
  )
}
