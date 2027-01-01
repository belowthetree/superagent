import React from 'react'
import { AlertTriangle, ArrowLeft, RefreshCw } from 'lucide-react'

export interface MobileErrorBoundaryProps {
  children: React.ReactNode
  variant?: 'screen' | 'inline'
  resetKey?: string | number | null
  title?: string
  onBack?: () => void
  onRetry?: () => void
  fallback?: React.ReactNode | ((error: Error, reset: () => void) => React.ReactNode)
}

interface MobileErrorBoundaryState {
  error: Error | null
}

function formatErrorSummary(error: Error): string {
  const msg = typeof error?.message === 'string' && error.message.trim()
    ? error.message.trim()
    : '未知渲染错误'
  return msg.length > 240 ? `${msg.slice(0, 240)}…` : msg
}

export class MobileErrorBoundary extends React.Component<
  MobileErrorBoundaryProps,
  MobileErrorBoundaryState
> {
  state: MobileErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): MobileErrorBoundaryState {
    if (error instanceof Error) return { error }
    return { error: new Error(typeof error === 'string' ? error : String(error)) }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // Log sanitized component stack hint for remote/adb debugging without crashing the app.
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error('[MobileErrorBoundary]', error.message, info.componentStack ?? '')
    }
  }

  componentDidUpdate(prevProps: MobileErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  private readonly reset = (): void => {
    this.setState({ error: null })
    this.props.onRetry?.()
  }

  render(): React.ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    const { fallback, variant = 'inline', title, onBack } = this.props
    if (fallback !== undefined) {
      return typeof fallback === 'function' ? fallback(error, this.reset) : fallback
    }

    const summary = formatErrorSummary(error)

    if (variant === 'screen') {
      return (
        <div
          className="flex flex-col flex-1 min-h-0 h-full w-full overflow-hidden"
          style={{ background: 'var(--desk-bg-solid)', color: 'var(--desk-text-primary)' }}
        >
          <div
            className="safe-top safe-x pb-2.5 flex items-center gap-2 shrink-0"
            style={{
              background: 'var(--desk-bg-surface)',
              borderBottom: '1px solid var(--desk-separator)',
            }}
          >
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="m-icon-btn -ml-1.5"
                style={{ color: 'var(--desk-text-primary)' }}
                aria-label="返回"
              >
                <ArrowLeft size={20} />
              </button>
            )}
            <div className="font-semibold text-[length:var(--desk-fs-md)] truncate">
              {title ?? '页面渲染异常'}
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto safe-x py-6 flex items-start justify-center">
            <div className="m-card w-full max-w-[420px] p-4 flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle size={18} style={{ color: 'var(--desk-danger)' }} />
                <span className="font-semibold text-[length:var(--desk-fs-lg)]">
                  {title ?? '页面渲染异常'}
                </span>
              </div>
              <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
                当前内容渲染时发生错误，已拦截以避免白屏。你可以重试或返回上一页。
              </div>
              <div className="m-notice m-notice-danger px-2.5 py-2 text-[length:var(--desk-fs-xs)] font-mono break-all">
                {summary}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={this.reset}
                  className="m-btn m-btn-primary flex-1 text-[length:var(--desk-fs-sm)]"
                >
                  <RefreshCw size={14} />
                  <span>重试</span>
                </button>
                {onBack && (
                  <button
                    type="button"
                    onClick={onBack}
                    className="m-btn flex-1 text-[length:var(--desk-fs-sm)]"
                  >
                    <span>返回</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )
    }

    return (
      <div className="m-card p-2.5 flex items-start justify-between gap-2 text-[length:var(--desk-fs-xs)]">
        <div className="min-w-0 flex-1 flex flex-col gap-1">
          <div className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--desk-danger)' }}>
            <AlertTriangle size={13} className="shrink-0" />
            <span>{title ?? '该消息渲染失败'}</span>
          </div>
          <div
            className="m-notice m-notice-danger px-2 py-1 font-mono break-all"
            style={{ color: 'var(--desk-danger)' }}
          >
            {summary}
          </div>
        </div>
        <button
          type="button"
          onClick={this.reset}
          className="m-btn py-1 px-2 text-[length:var(--desk-fs-xs)] shrink-0"
        >
          重试
        </button>
      </div>
    )
  }
}
