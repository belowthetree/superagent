import React from 'react'
import { ShieldAlert, PackageCheck } from 'lucide-react'
import {
  PERMISSION_LABELS,
  type BundleImportDecision,
  type BundleImportPromptRequest,
  type PermissionDecision,
  type PermissionPromptRequest,
} from '@superagent/shared'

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

interface BundleImportModalProps {
  request: BundleImportPromptRequest | null
  onDecision: (requestId: string, decision: BundleImportDecision) => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export const BundleImportModal: React.FC<BundleImportModalProps> = ({ request, onDecision }) => {
  if (!request) return null

  const depEntries = Object.entries(request.bundledDependencies)
  const reqEntries = Object.entries(request.requires)

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{ zIndex: 1210, background: 'rgba(2,6,23,0.62)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="w-full max-w-[480px] p-5 flex flex-col gap-4"
        style={{
          background: 'var(--desk-bg-surface-strong)',
          border: '1px solid var(--desk-border-active)',
          borderRadius: 'var(--desk-radius)',
          boxShadow: 'var(--desk-shadow)',
          color: 'var(--desk-text-primary)',
        }}
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-sky-500/20 text-sky-300 shrink-0">
            <PackageCheck size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold">第三方预构建代码 (.deskp v2) 导入确认</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200">
                {request.thirdPartyPrebuilt ? '预构建 Bundle' : '源码 JIT'}
              </span>
            </div>
            <div className="text-xs mt-1" style={{ color: 'var(--desk-text-secondary)' }}>
              <strong>{request.pluginName}</strong> ({request.pluginId} · v{request.version} · Tier {request.tier})
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2.5 text-xs">
          <div className="px-3 py-2 rounded-lg bg-black/25 border border-white/10 flex flex-wrap gap-x-4 gap-y-1">
            <span>产物体积：{formatBytes(request.bundleSizeBytes)}</span>
            <span>静态资源：{request.assetCount} 个</span>
            <span>后端脚本：{request.hasHostCjs ? '含 host.cjs (utilityProcess)' : '无'}</span>
            {request.nativeAddonsCount > 0 && (
              <span className="text-amber-300">原生附加组件：{request.nativeAddonsCount} 个</span>
            )}
          </div>

          {request.permissions.length > 0 && (
            <div>
              <div className="text-[11px] font-semibold mb-1" style={{ color: 'var(--desk-text-secondary)' }}>
                申请权限
              </div>
              <div className="flex flex-wrap gap-1">
                {request.permissions.map((p) => (
                  <span key={p} className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/30 text-amber-200">
                    {PERMISSION_LABELS[p] ?? p}
                  </span>
                ))}
              </div>
            </div>
          )}

          {depEntries.length > 0 && (
            <div>
              <div className="text-[11px] font-semibold mb-1" style={{ color: 'var(--desk-text-secondary)' }}>
                已预打包依赖（零安装内联）
              </div>
              <div className="max-h-[96px] overflow-y-auto px-2.5 py-1.5 rounded-lg bg-black/25 border border-white/10 font-mono text-[10px]">
                {depEntries.map(([name, ver]) => (
                  <div key={name} className="flex justify-between gap-2">
                    <span className="truncate">{name}</span>
                    <span className="opacity-70 shrink-0">{ver}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {reqEntries.length > 0 && (
            <div>
              <div className="text-[11px] font-semibold mb-1" style={{ color: 'var(--desk-text-secondary)' }}>
                前置能力 / 插件依赖
              </div>
              <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                {reqEntries.map(([k, v]) => (
                  <span key={k} className="px-2 py-0.5 rounded bg-white/10 border border-white/10">
                    {k} {v}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 text-xs">
          <button
            onClick={() => onDecision(request.requestId, 'deny')}
            className="px-3 py-1.5 rounded-lg border border-red-400/40 bg-red-500/15 text-red-200 cursor-pointer"
          >
            拒绝导入
          </button>
          <button
            onClick={() => onDecision(request.requestId, 'approve')}
            className="px-3 py-1.5 rounded-lg font-semibold cursor-pointer"
            style={{ background: 'var(--desk-accent)', color: '#08101e' }}
          >
            信任并导入
          </button>
        </div>
      </div>
    </div>
  )
}
