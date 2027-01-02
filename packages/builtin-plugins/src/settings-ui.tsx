import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { AlertTriangle, Check, Info, Loader2, X } from 'lucide-react'
import { useI18n } from './i18n'

/**
 * 设置窗口（外观 / 提供商 / 智能体 / 审批与 MCP / 用量 / 窗口与翻页 / 语音 / 移动端）
 * 共用的交互原语：就近的状态提示条、二次确认弹窗、弹窗焦点管理、防抖回调。
 *
 * 设计约束（见 `.agents/skills/ui-appearance`）：
 * - 只用 `--desk-*` token，语义色仅以「soft 底 + 深字 + 1px 描边」出现；
 * - 浮层只用 `desk-scrim` + `desk-modal`，不写内联 boxShadow；
 * - 字号走 `text-[length:var(--desk-fs-*)]`，跟随外观里的字号缩放。
 */

// ---------------------------------------------------------------------------
// 状态提示
// ---------------------------------------------------------------------------

export type SettingsNoticeKind = 'success' | 'error' | 'warning' | 'info'

export interface SettingsNotice {
  kind: SettingsNoticeKind
  text: string
}

export interface SettingsNoticeController {
  notice: SettingsNotice | null
  showSuccess: (text: string) => void
  showError: (text: string) => void
  showWarning: (text: string) => void
  showInfo: (text: string) => void
  clear: () => void
}

/** 把 RPC / 宿主抛出的未知错误转成可展示的一行文本。 */
export function toErrorText(err: unknown): string {
  if (err instanceof Error) return err.message || String(err)
  if (typeof err === 'string') return err
  return String(err)
}

/**
 * 就近状态提示的 state 控制器。
 * - 成功 / 普通提示在 `autoHideMs` 后自动消失；
 * - 失败 / 警告常驻，直到下一次操作或用户手动关闭（避免「报错一闪而过」）。
 */
export function useSettingsNotice(autoHideMs = 3000): SettingsNoticeController {
  const [notice, setNotice] = useState<SettingsNotice | null>(null)
  const timerRef = useRef<number | null>(null)

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setNotice(null)
  }, [])

  const show = useCallback(
    (kind: SettingsNoticeKind, text: string) => {
      if (!text) return
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      setNotice({ kind, text })
      if (kind === 'success' || kind === 'info') {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          setNotice(null)
        }, autoHideMs)
      }
    },
    [autoHideMs]
  )

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    []
  )

  const showSuccess = useCallback((text: string) => show('success', text), [show])
  const showError = useCallback((text: string) => show('error', text), [show])
  const showWarning = useCallback((text: string) => show('warning', text), [show])
  const showInfo = useCallback((text: string) => show('info', text), [show])

  return { notice, showSuccess, showError, showWarning, showInfo, clear }
}

const NOTICE_META: Record<
  SettingsNoticeKind,
  {
    Icon: React.ComponentType<{ size?: number; className?: string }>
    bg: string
    fg: string
    border: string
    role: 'status' | 'alert'
  }
> = {
  success: {
    Icon: Check,
    bg: 'var(--desk-success-soft)',
    fg: 'var(--desk-success)',
    border: 'var(--desk-success)',
    role: 'status',
  },
  error: {
    Icon: AlertTriangle,
    bg: 'var(--desk-danger-soft)',
    fg: 'var(--desk-danger)',
    border: 'var(--desk-danger)',
    role: 'alert',
  },
  warning: {
    Icon: AlertTriangle,
    bg: 'var(--desk-warning-soft)',
    fg: 'var(--desk-warning)',
    border: 'var(--desk-warning)',
    role: 'alert',
  },
  info: {
    Icon: Info,
    bg: 'var(--desk-info-soft)',
    fg: 'var(--desk-info)',
    border: 'var(--desk-info)',
    role: 'status',
  },
}

/** 渲染在操作点附近的状态条；`notice` 为空时不占位。 */
export const SettingsNoticeBar: React.FC<{
  notice: SettingsNotice | null
  onDismiss?: () => void
  className?: string
}> = ({ notice, onDismiss, className }) => {
  const { t } = useI18n()
  if (!notice) return null
  const meta = NOTICE_META[notice.kind]
  const Icon = meta.Icon
  return (
    <div
      role={meta.role}
      className={`rounded-lg px-2.5 py-1.5 flex items-start gap-2 text-[length:var(--desk-fs-xs)] ${
        className ?? ''
      }`}
      style={{ background: meta.bg, color: meta.fg, border: `1px solid ${meta.border}` }}
    >
      <Icon size={12} className="shrink-0 mt-0.5" />
      <span className="min-w-0 flex-1 break-words">{notice.text}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
          aria-label={t('common.close')}
          title={t('common.close')}
        >
          <X size={11} />
        </button>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 弹窗焦点管理
// ---------------------------------------------------------------------------

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function listFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getClientRects().length > 0
  )
}

export interface ModalFocusOptions {
  open: boolean
  /** Esc 时调用；回调里应自行判断是否允许关闭（如请求进行中）。 */
  onEscape?: () => void
  /** 打开时优先聚焦的元素选择器，缺省聚焦第一个可聚焦元素。 */
  initialFocusSelector?: string
}

/**
 * 弹窗焦点管理：打开时聚焦、Tab 焦点陷阱、Esc 拦截（capture 阶段，早于 window 级监听）、
 * 关闭后把焦点还给触发元素。返回要挂到 `role="dialog"` 容器上的 ref。
 */
export function useModalFocus(options: ModalFocusOptions): React.RefObject<HTMLDivElement | null> {
  const { open, onEscape, initialFocusSelector } = options
  const containerRef = useRef<HTMLDivElement | null>(null)
  const onEscapeRef = useRef(onEscape)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    onEscapeRef.current = onEscape
  }, [onEscape])

  useEffect(() => {
    if (!open) return
    const container = containerRef.current
    if (!container) return
    const doc = container.ownerDocument
    previousFocusRef.current = doc.activeElement instanceof HTMLElement ? doc.activeElement : null

    const preferred = initialFocusSelector
      ? container.querySelector<HTMLElement>(initialFocusSelector)
      : null
    const target = preferred ?? listFocusable(container)[0]
    target?.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return
        e.preventDefault()
        e.stopPropagation()
        onEscapeRef.current?.()
        return
      }
      if (e.key !== 'Tab') return
      const focusables = listFocusable(container)
      if (focusables.length === 0) {
        e.preventDefault()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = doc.activeElement
      const inside = active instanceof HTMLElement && container.contains(active)
      if (e.shiftKey) {
        if (!inside || active === first) {
          e.preventDefault()
          last.focus()
        }
      } else if (!inside || active === last) {
        e.preventDefault()
        first.focus()
      }
    }

    doc.addEventListener('keydown', onKeyDown, true)
    return () => {
      doc.removeEventListener('keydown', onKeyDown, true)
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) {
        try {
          prev.focus()
        } catch {
          // 触发元素可能已卸载，忽略
        }
      }
    }
  }, [open, initialFocusSelector])

  return containerRef
}

// ---------------------------------------------------------------------------
// 二次确认
// ---------------------------------------------------------------------------

export interface ConfirmRequest {
  title: string
  description?: string
  confirmLabel?: string
  cancelLabel?: string
  /** 危险操作：确认按钮用 danger 样式，且默认焦点落在「取消」上。 */
  danger?: boolean
  /** 确认回调；请自行 try/catch 并给出失败反馈，抛错不会阻止弹窗关闭。 */
  onConfirm: () => void | Promise<void>
}

export interface ConfirmDialogProps extends ConfirmRequest {
  open: boolean
  busy?: boolean
  onCancel: () => void
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  danger,
  busy,
  onConfirm,
  onCancel,
}) => {
  const { t } = useI18n()
  const titleId = useId()
  const descId = useId()
  const containerRef = useModalFocus({
    open,
    onEscape: () => {
      if (!busy) onCancel()
    },
    initialFocusSelector: danger ? '[data-confirm-cancel]' : '[data-confirm-accept]',
  })

  if (!open) return null

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-6 desk-scrim"
      style={{ zIndex: 1300 }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel()
      }}
    >
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        className="w-full max-w-[420px] flex flex-col overflow-hidden desk-modal rounded-2xl"
      >
        <div className="px-5 py-4 flex flex-col gap-1.5">
          <div id={titleId} className="font-semibold text-[length:var(--desk-fs-md)]">
            {title}
          </div>
          {description && (
            <div
              id={descId}
              className="text-[length:var(--desk-fs-sm)]"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {description}
            </div>
          )}
        </div>
        <div
          className="px-5 py-3 flex items-center justify-end gap-2"
          style={{ borderTop: '1px solid var(--desk-separator)' }}
        >
          <button
            type="button"
            data-confirm-cancel
            disabled={busy}
            onClick={onCancel}
            className="desk-btn desk-btn-sm"
          >
            {cancelLabel ?? t('common.cancel')}
          </button>
          <button
            type="button"
            data-confirm-accept
            disabled={busy}
            onClick={onConfirm}
            className={`desk-btn desk-btn-sm ${danger ? 'desk-btn-danger' : 'desk-btn-primary'}`}
          >
            {busy && <Loader2 size={12} className="animate-spin" />}
            {confirmLabel ?? t('common.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface ConfirmDialogController {
  /** 直接展开到 `<ConfirmDialog {...dialogProps} />`。 */
  dialogProps: ConfirmDialogProps
  requestConfirm: (req: ConfirmRequest) => void
  closeConfirm: () => void
  isOpen: boolean
}

/** 二次确认弹窗的 state 控制器：一次只开一个，确认期间禁用按钮防连点。 */
export function useConfirmDialog(): ConfirmDialogController {
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  const [busy, setBusy] = useState(false)
  const requestRef = useRef<ConfirmRequest | null>(null)
  requestRef.current = request

  const closeConfirm = useCallback(() => {
    setBusy(false)
    setRequest(null)
  }, [])

  const requestConfirm = useCallback((req: ConfirmRequest) => {
    setBusy(false)
    setRequest(req)
  }, [])

  const handleConfirm = useCallback(() => {
    const current = requestRef.current
    if (!current) return
    setBusy(true)
    void (async () => {
      try {
        await current.onConfirm()
      } catch {
        // 回调应自行给出失败反馈；这里只保证弹窗不会卡在 busy 态。
      } finally {
        setBusy(false)
        setRequest(null)
      }
    })()
  }, [])

  const handleCancel = useCallback(() => {
    if (busy) return
    setRequest(null)
  }, [busy])

  const dialogProps: ConfirmDialogProps = {
    open: request !== null,
    title: request?.title ?? '',
    description: request?.description,
    confirmLabel: request?.confirmLabel,
    cancelLabel: request?.cancelLabel,
    danger: request?.danger,
    busy,
    onConfirm: handleConfirm,
    onCancel: handleCancel,
  }

  return { dialogProps, requestConfirm, closeConfirm, isOpen: request !== null }
}

// ---------------------------------------------------------------------------
// 单选 / 页签键盘导航
// ---------------------------------------------------------------------------

/**
 * `radiogroup` / `tablist` 的方向键导航：把焦点移到相邻项并触发其点击（自动激活）。
 * 挂在每个 `role="radio"` / `role="tab"` 按钮的 `onKeyDown` 上即可。
 */
export function handleRadioGroupKeyDown(e: React.KeyboardEvent<HTMLElement>): void {
  const key = e.key
  if (
    key !== 'ArrowLeft' &&
    key !== 'ArrowRight' &&
    key !== 'ArrowUp' &&
    key !== 'ArrowDown' &&
    key !== 'Home' &&
    key !== 'End'
  ) {
    return
  }
  const group = e.currentTarget.closest('[role="radiogroup"], [role="tablist"]')
  if (!group) return
  const items = Array.from(
    group.querySelectorAll<HTMLElement>('[role="radio"], [role="tab"]')
  ).filter((el) => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true')
  const index = items.indexOf(e.currentTarget)
  if (index < 0) return
  e.preventDefault()
  e.stopPropagation()
  let nextIndex: number
  if (key === 'Home') nextIndex = 0
  else if (key === 'End') nextIndex = items.length - 1
  else if (key === 'ArrowLeft' || key === 'ArrowUp') {
    nextIndex = (index - 1 + items.length) % items.length
  } else nextIndex = (index + 1) % items.length
  const next = items[nextIndex]
  next.focus()
  next.click()
}

// ---------------------------------------------------------------------------
// 防抖
// ---------------------------------------------------------------------------

/**
 * 防抖回调：最后一次调用后延迟 `delayMs` 执行，组件卸载时丢弃待执行任务。
 * 适合「滑块 / 文本框连续变化 → 写配置」的场景，避免每个中间值都发一次 RPC。
 */
export function useDebouncedCallback<A extends unknown[]>(
  fn: (...args: A) => void,
  delayMs: number
): (...args: A) => void {
  const fnRef = useRef(fn)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    fnRef.current = fn
  }, [fn])

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    []
  )

  return useCallback(
    (...args: A) => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        fnRef.current(...args)
      }, delayMs)
    },
    [delayMs]
  )
}
