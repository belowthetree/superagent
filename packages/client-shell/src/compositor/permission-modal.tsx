import React, { useRef } from 'react'
import { ShieldAlert, PackageCheck } from 'lucide-react'
import {
  getPermissionLabel,
  type BundleImportDecision,
  type BundleImportPromptRequest,
  type PermissionDecision,
  type PermissionPromptRequest,
} from '@superagent/shared'
import { motionClass, useI18n } from '@superagent/builtin-plugins/client/core'

interface PermissionModalProps {
  request: PermissionPromptRequest | null
  /** 队列清空后保留渲染上一个请求，用于完成一次退场动画。 */
  exiting?: boolean
  onDecision: (requestId: string, decision: PermissionDecision) => void
}

export const PermissionModal: React.FC<PermissionModalProps> = ({
  request,
  exiting = false,
  onDecision,
}) => {
  const { l, locale } = useI18n()
  const lastRequestRef = useRef<PermissionPromptRequest | null>(null)
  if (request) lastRequestRef.current = request
  const shown = request ?? (exiting ? lastRequestRef.current : null)
  if (!shown) return null

  return (
    <div
      className={`fixed inset-0 flex items-center justify-center p-4 desk-scrim ${motionClass(exiting, 'fade')}`}
      style={{ zIndex: 1200, pointerEvents: exiting ? 'none' : undefined }}
    >
      <div
        data-desk-panel
        className={`w-full max-w-[420px] p-5 flex flex-col gap-4 desk-material-strong ${motionClass(exiting, 'pop')}`}
        role="alertdialog"
        aria-modal="true"
        aria-label={l('插件权限首次调用确认', 'Plugin Permission Confirmation')}
      >
        <div className="flex items-start gap-3">
          <div
            className="w-10 h-10 rounded-[var(--desk-radius)] flex items-center justify-center shrink-0"
            style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
          >
            <ShieldAlert size={20} />
          </div>
          <div className="min-w-0">
            <div className="text-[13px] font-semibold">
              {l('插件权限首次调用确认', 'Plugin Permission Confirmation')}
            </div>
            <div className="text-xs mt-1" style={{ color: 'var(--desk-text-secondary)' }}>
              <strong>{shown.pluginName}</strong> ({shown.pluginId}) {l('正在请求：', 'is requesting:')}
            </div>
            <div className="mt-2 px-3 py-2 rounded-lg text-xs font-medium desk-card">
              {getPermissionLabel(shown.permission, locale)}
              {shown.detail ? (
                <div className="text-[10px] mt-0.5 font-mono" style={{ color: 'var(--desk-text-secondary)' }}>
                  {shown.detail}
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            onClick={() => onDecision(shown.requestId, 'deny')}
            className="desk-btn desk-btn-danger desk-pressable"
          >
            {l('拒绝', 'Deny')}
          </button>
          <button
            onClick={() => onDecision(shown.requestId, 'allow-once')}
            className="desk-btn desk-pressable"
          >
            {l('本次允许', 'Allow Once')}
          </button>
          <button
            onClick={() => onDecision(shown.requestId, 'allow-always')}
            className="desk-btn desk-btn-primary desk-pressable"
          >
            {l('始终允许', 'Always Allow')}
          </button>
        </div>
      </div>
    </div>
  )
}

interface BundleImportModalProps {
  request: BundleImportPromptRequest | null
  /** 队列清空后保留渲染上一个请求，用于完成一次退场动画。 */
  exiting?: boolean
  onDecision: (requestId: string, decision: BundleImportDecision) => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export const BundleImportModal: React.FC<BundleImportModalProps> = ({
  request,
  exiting = false,
  onDecision,
}) => {
  const { l, locale } = useI18n()
  const lastRequestRef = useRef<BundleImportPromptRequest | null>(null)
  if (request) lastRequestRef.current = request
  const shown = request ?? (exiting ? lastRequestRef.current : null)
  if (!shown) return null

  const depEntries = Object.entries(shown.bundledDependencies)
  const reqEntries = Object.entries(shown.requires)

  return (
    <div
      className={`fixed inset-0 flex items-center justify-center p-4 desk-scrim ${motionClass(exiting, 'fade')}`}
      style={{ zIndex: 1210, pointerEvents: exiting ? 'none' : undefined }}
    >
      <div
        data-desk-panel
        className={`w-full max-w-[480px] p-5 flex flex-col gap-4 desk-material-strong ${motionClass(exiting, 'pop')}`}
        role="alertdialog"
        aria-modal="true"
        aria-label={l('第三方预构建代码导入确认', 'Third-Party Prebuilt Bundle Import')}
      >
        <div className="flex items-start gap-3">
          <div
            className="w-10 h-10 rounded-[var(--desk-radius)] flex items-center justify-center shrink-0"
            style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
          >
            <PackageCheck size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[13px] font-semibold">
                {l('第三方预构建代码 (.deskp v2) 导入确认', 'Import Third-Party Prebuilt Bundle (.deskp v2)')}
              </span>
              <span className="desk-chip desk-chip-warning">
                {shown.thirdPartyPrebuilt ? l('预构建 Bundle', 'Prebuilt Bundle') : l('源码 JIT', 'Source JIT')}
              </span>
            </div>
            <div className="text-xs mt-1" style={{ color: 'var(--desk-text-secondary)' }}>
              <strong>{shown.pluginName}</strong> ({shown.pluginId} · v{shown.version} · Tier {shown.tier})
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2.5 text-xs">
          <div className="px-3 py-2 rounded-lg desk-card flex flex-wrap gap-x-4 gap-y-1">
            <span>{l('产物体积：{size}', 'Bundle size: {size}', { size: formatBytes(shown.bundleSizeBytes) })}</span>
            <span>{l('静态资源：{count} 个', 'Assets: {count}', { count: shown.assetCount })}</span>
            <span>
              {l('后端脚本：{value}', 'Host script: {value}', {
                value: shown.hasHostCjs
                  ? l('含 host.cjs (utilityProcess)', 'host.cjs (utilityProcess)')
                  : l('无', 'None'),
              })}
            </span>
            {shown.nativeAddonsCount > 0 && (
              <span style={{ color: 'var(--desk-warning)' }}>
                {l('原生附加组件：{count} 个', 'Native addons: {count}', { count: shown.nativeAddonsCount })}
              </span>
            )}
          </div>

          {shown.permissions.length > 0 && (
            <div>
              <div className="desk-label mb-1">{l('申请权限', 'Requested Permissions')}</div>
              <div className="flex flex-wrap gap-1">
                {shown.permissions.map((p) => (
                  <span key={p} className="desk-chip desk-chip-warning">
                    {getPermissionLabel(p, locale)}
                  </span>
                ))}
              </div>
            </div>
          )}

          {depEntries.length > 0 && (
            <div>
              <div className="desk-label mb-1">
                {l('已预打包依赖（零安装内联）', 'Bundled Dependencies (inlined)')}
              </div>
              <div className="max-h-[96px] overflow-y-auto px-2.5 py-1.5 rounded-lg desk-card font-mono text-[10px]">
                {depEntries.map(([name, ver]) => (
                  <div key={name} className="flex justify-between gap-2">
                    <span className="truncate">{name}</span>
                    <span className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }}>
                      {ver}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {reqEntries.length > 0 && (
            <div>
              <div className="desk-label mb-1">{l('前置能力 / 插件依赖', 'Required Capabilities / Plugins')}</div>
              <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                {reqEntries.map(([k, v]) => (
                  <span key={k} className="desk-chip">
                    {k} {v}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            onClick={() => onDecision(shown.requestId, 'deny')}
            className="desk-btn desk-btn-danger desk-pressable"
          >
            {l('拒绝导入', 'Deny Import')}
          </button>
          <button
            onClick={() => onDecision(shown.requestId, 'approve')}
            className="desk-btn desk-btn-primary desk-pressable"
          >
            {l('信任并导入', 'Trust & Import')}
          </button>
        </div>
      </div>
    </div>
  )
}
