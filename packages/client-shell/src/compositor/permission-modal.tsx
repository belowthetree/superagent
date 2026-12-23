import React from 'react'
import { ShieldAlert } from 'lucide-react'
import { PERMISSION_LABELS, type PermissionDecision, type PermissionPromptRequest } from '@superagent/shared'

interface PermissionModalProps {
  request: PermissionPromptRequest | null
  onDecision: (requestId: string, decision: PermissionDecision) => void
}

export const PermissionModal: React.FC<PermissionModalProps> = ({ request, onDecision }) => {
  if (!request) return null

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{ zIndex: 1200, background: 'rgba(2,6,23,0.55)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="w-full max-w-[420px] p-5 flex flex-col gap-4"
        style={{
          background: 'var(--desk-bg-surface-strong)',
          border: '1px solid var(--desk-border-active)',
          borderRadius: 'var(--desk-radius)',
          boxShadow: 'var(--desk-shadow)',
          color: 'var(--desk-text-primary)',
        }}
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-amber-500/20 text-amber-300 shrink-0">
            <ShieldAlert size={20} />
          </div>
          <div>
            <div className="text-sm font-semibold">插件权限首次调用确认</div>
            <div className="text-xs mt-1" style={{ color: 'var(--desk-text-secondary)' }}>
              <strong>{request.pluginName}</strong> ({request.pluginId}) 正在请求：
            </div>
            <div className="mt-2 px-3 py-2 rounded-lg text-xs font-medium bg-black/30 border border-white/10">
              {PERMISSION_LABELS[request.permission] ?? request.permission}
              {request.detail ? <div className="text-[10px] opacity-60 mt-0.5 font-mono">{request.detail}</div> : null}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 text-xs">
          <button
            onClick={() => onDecision(request.requestId, 'deny')}
            className="px-3 py-1.5 rounded-lg border border-red-400/40 bg-red-500/15 text-red-200 cursor-pointer"
          >
            拒绝
          </button>
          <button
            onClick={() => onDecision(request.requestId, 'allow-once')}
            className="px-3 py-1.5 rounded-lg border border-white/20 bg-white/10 cursor-pointer"
          >
            本次允许
          </button>
          <button
            onClick={() => onDecision(request.requestId, 'allow-always')}
            className="px-3 py-1.5 rounded-lg font-semibold cursor-pointer"
            style={{ background: 'var(--desk-accent)', color: '#08101e' }}
          >
            始终允许
          </button>
        </div>
      </div>
    </div>
  )
}
