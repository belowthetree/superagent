import React, { useEffect, useRef } from 'react'
import { Loader2 } from 'lucide-react'
import { usePrefersReducedMotion } from '../motion'
import { useI18n } from '../i18n'
import type { VoiceButtonVisualPhase } from './useVoiceCapture'

const DOCK_BAR_WEIGHTS = [0.32, 0.68, 1.0, 0.68, 0.32] as const
const LAUNCHER_BAR_WEIGHTS = [0.28, 0.45, 0.72, 0.56, 0.92, 1.0, 0.84, 0.62, 0.88, 0.58, 0.4, 0.28] as const

export function getVoiceWaveBarWeights(
  variant: 'dock' | 'launcher',
  phase: VoiceButtonVisualPhase
): readonly number[] {
  if (variant === 'dock') return DOCK_BAR_WEIGHTS
  if (
    phase === 'recording' ||
    phase === 'requesting' ||
    phase === 'transcribing' ||
    phase === 'error'
  ) {
    return LAUNCHER_BAR_WEIGHTS
  }
  return DOCK_BAR_WEIGHTS
}

export interface VoiceWaveButtonProps {
  variant: 'dock' | 'launcher'
  phase: VoiceButtonVisualPhase
  sizeDip?: number
  levelRef?: React.MutableRefObject<number>
  elapsedSeconds?: number
  errorMessage?: string | null
  title?: string
  disabled?: boolean
  onClick: () => void
  onContextMenu?: (e: React.MouseEvent<HTMLButtonElement>) => void
  className?: string
}

function formatElapsed(sec: number): string {
  const safe = Math.max(0, Math.floor(sec))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export const VoiceWaveButton: React.FC<VoiceWaveButtonProps> = ({
  variant,
  phase,
  sizeDip = 36,
  levelRef,
  elapsedSeconds = 0,
  errorMessage,
  title,
  disabled = false,
  onClick,
  onContextMenu,
  className = '',
}) => {
  const { l } = useI18n()
  const reducedMotion = usePrefersReducedMotion()
  const barRefs = useRef<Array<HTMLSpanElement | null>>([])

  const isRecording = phase === 'recording'
  const isRequesting = phase === 'requesting'
  const isTranscribing = phase === 'transcribing'
  const isError = phase === 'error'
  const isUnconfigured = phase === 'unconfigured'
  const showLauncherBars = variant === 'launcher' && (isRecording || isRequesting || isTranscribing || isError)
  const visibleBars = getVoiceWaveBarWeights(variant, phase)

  useEffect(() => {
    barRefs.current.length = visibleBars.length
    if (!isRecording || reducedMotion) {
      barRefs.current.forEach((el, idx) => {
        if (!el) return
        el.style.transform = `scaleY(${visibleBars[idx] ?? 0.4})`
      })
      return
    }
    let rafId = 0
    let smoothLevel = 0
    const tick = (ts: number) => {
      const target = Math.min(1, Math.max(0, levelRef?.current ?? 0))
      smoothLevel += (target - smoothLevel) * 0.35
      const boost = Math.min(1, smoothLevel * 6.5)
      for (let i = 0; i < visibleBars.length; i += 1) {
        const el = barRefs.current[i]
        if (!el) continue
        const wave = 0.5 + 0.5 * Math.sin(ts * 0.01 + i * 0.85)
        const base = visibleBars[i] * 0.35
        const scale = Math.max(0.22, Math.min(1, base + boost * (0.35 + 0.55 * wave * visibleBars[i])))
        el.style.transform = `scaleY(${scale.toFixed(3)})`
      }
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [isRecording, reducedMotion, levelRef, visibleBars])

  const defaultTitle = isUnconfigured
    ? l('未配置语音识别凭据，点击前往设置', 'Voice recognition is not configured. Click to open settings.')
    : isRequesting
      ? l('正在开启麦克风…', 'Opening microphone…')
      : isRecording
        ? l('正在聆听，点击停止并转写（右键取消）', 'Listening. Click to stop & transcribe (right-click to cancel).')
        : isTranscribing
          ? l('正在转写，点击取消', 'Transcribing. Click to cancel.')
          : isError
            ? errorMessage || l('语音输入失败，点击重试或前往设置', 'Voice input failed. Click to retry or open settings.')
            : l('点击语音输入（右键取消 / 设置）', 'Click for voice input (right-click to cancel / settings)')

  const colorStyle: React.CSSProperties = isRecording
    ? {
        background: 'var(--desk-info-soft)',
        borderColor: 'var(--desk-info)',
        color: 'var(--desk-info)',
      }
    : isRequesting
      ? {
          background: 'var(--desk-info-soft)',
          borderColor: 'transparent',
          color: 'var(--desk-info)',
        }
      : isTranscribing
        ? {
            background: 'var(--desk-bg-control)',
            borderColor: 'var(--desk-border-strong)',
            color: 'var(--desk-info)',
          }
        : isError
          ? {
              background: 'var(--desk-danger-soft)',
              borderColor: 'var(--desk-danger)',
              color: 'var(--desk-danger)',
            }
          : isUnconfigured
            ? {
                background: 'transparent',
                borderColor: 'transparent',
                color: 'var(--desk-text-tertiary)',
              }
            : {
                background: 'transparent',
                borderColor: 'transparent',
                color: 'var(--desk-text-secondary)',
              }

  const barHeightPx =
    variant === 'dock'
      ? Math.max(12, Math.min(24, Math.round(sizeDip * 0.46)))
      : 16
  const barWidthPx = variant === 'dock' ? (sizeDip >= 44 ? 2.5 : 2) : 2
  const barGapPx = variant === 'dock' ? (sizeDip >= 44 ? 2.5 : 2) : 2

  return (
    <button
      type="button"
      data-voice-wave-button="true"
      data-voice-variant={variant}
      data-voice-phase={phase}
      role={isRequesting || isRecording || isTranscribing ? 'status' : undefined}
      aria-label={title ?? defaultTitle}
      aria-pressed={isRecording}
      title={title ?? defaultTitle}
      disabled={disabled}
      onClick={onClick}
      onContextMenu={onContextMenu}
      className={`relative rounded-full border flex items-center justify-center shrink-0 cursor-pointer select-none hover:bg-[var(--desk-bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed ${className}`.trim()}
      style={{
        height: variant === 'dock' ? `${sizeDip}px` : '28px',
        minWidth: variant === 'dock' ? `${sizeDip}px` : showLauncherBars ? undefined : '28px',
        paddingLeft: showLauncherBars ? '10px' : variant === 'dock' && isTranscribing ? '8px' : undefined,
        paddingRight: showLauncherBars ? '10px' : variant === 'dock' && isTranscribing ? '8px' : undefined,
        gap: showLauncherBars || isTranscribing ? '6px' : undefined,
        transitionProperty: 'transform, opacity, background-color, border-color, color',
        transitionDuration: 'var(--desk-duration-fast)',
        transitionTimingFunction: 'var(--desk-ease-out)',
        opacity: isRequesting && !reducedMotion ? 0.72 : 1,
        ...colorStyle,
      }}
    >
      {isTranscribing ? (
        <Loader2 size={variant === 'dock' ? Math.max(12, Math.round(sizeDip * 0.4)) : 13} className="animate-spin shrink-0" />
      ) : (
        <span
          aria-hidden="true"
          className="inline-flex items-center justify-center"
          style={{ height: `${barHeightPx}px`, gap: `${barGapPx}px` }}
        >
          {visibleBars.map((weight, idx) => (
            <span
              key={idx}
              ref={(el) => {
                barRefs.current[idx] = el
              }}
              className="rounded-full block"
              style={{
                width: `${barWidthPx}px`,
                height: `${barHeightPx}px`,
                background: 'currentColor',
                transformOrigin: 'center',
                transform: `scaleY(${weight})`,
                transitionProperty: 'transform, opacity',
                transitionDuration: isRecording ? '0ms' : 'var(--desk-duration-base)',
                transitionTimingFunction: 'var(--desk-ease-out)',
              }}
            />
          ))}
        </span>
      )}

      {showLauncherBars && (
        <span className="text-[length:var(--desk-fs-xs)] tabular-nums shrink-0">
          {isTranscribing
            ? l('转写中…', 'Transcribing…')
            : isRequesting
              ? l('开启中…', 'Starting…')
              : isError
                ? l('失败', 'Error')
                : formatElapsed(elapsedSeconds)}
        </span>
      )}

      {variant === 'dock' && isTranscribing && (
        <span className="text-[length:var(--desk-fs-xs)] tabular-nums shrink-0">
          …
        </span>
      )}

      {isUnconfigured && (
        <span
          aria-hidden="true"
          className="w-1.5 h-1.5 rounded-full absolute top-1 right-1"
          style={{ background: 'var(--desk-warning)' }}
        />
      )}
    </button>
  )
}
