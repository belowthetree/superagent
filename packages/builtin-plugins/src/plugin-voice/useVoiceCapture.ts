import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_VOICE_CONFIG,
  VOICE_DEFAULT_PLATFORM_ORIGIN,
  createEmptyDeepSeekAccountState,
  type LauncherOverlayContext,
  type SpeechFailureCode,
  type VoiceBeginSessionResult,
  type VoiceCommandEvent,
  type VoiceConfig,
  type VoiceSessionPhase,
  type VoiceStateSnapshot,
  type VoiceTranscribeResult,
  type VoiceTriggerSource,
  type WindowRole,
} from '@superagent/shared'
import {
  createAudioCaptureSession,
  type AudioCaptureSession,
  type VadDecision,
} from './audio-capture'
import { useI18n } from '../i18n'

/** 渲染端可见的语音错误码：宿主错误码 + 麦克风权限 / 设备丢失 / 未检测到人声（纯前端提示）。 */
export type VoiceCaptureErrorCode = SpeechFailureCode | 'mic-denied' | 'device-lost' | 'no-speech'

export interface VoiceRpcLike {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
}

export function shouldAutoListenOnLauncherOpen(input: {
  enabled: boolean
  autoListenOnLauncherOpen: boolean
  credentialsReady: boolean
  mode: 'search' | 'chat'
  exiting: boolean
  skipAutoListen: boolean
  query: string
}): boolean {
  if (!input.enabled || !input.autoListenOnLauncherOpen) return false
  if (!input.credentialsReady) return false
  if (input.mode !== 'search' || input.exiting) return false
  if (input.skipAutoListen) return false
  if (input.query.trim().length > 0) return false
  return true
}

export function shouldCancelAutoListenOnKeyDown(event: {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
}): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false
  if (event.key.length === 1) return true
  return event.key === 'Process'
}

export type LauncherEscapeAction = 'cancel-and-close' | 'cancel-only' | 'return-to-search' | 'close'

export function resolveLauncherEscapeAction(input: {
  isVoiceActive: boolean
  triggerSource: VoiceTriggerSource | null
  mode: 'search' | 'chat'
}): LauncherEscapeAction {
  if (input.mode === 'chat') return 'return-to-search'
  if (input.isVoiceActive) {
    if (input.triggerSource === 'launcher-auto') return 'cancel-and-close'
    return 'cancel-only'
  }
  return 'close'
}

export interface LauncherContextUpdateResult {
  handled: boolean
  resetModeToSearch: boolean
  query?: string
  skipAutoListen: boolean
  nextNonce: number | null
}

export function resolveLauncherContextUpdate(
  prevNonce: number | null,
  nextContext: LauncherOverlayContext | null | undefined,
  opts?: { reopenedFromExiting?: boolean }
): LauncherContextUpdateResult {
  if (!nextContext) {
    if (opts?.reopenedFromExiting || prevNonce !== null) {
      return {
        handled: true,
        resetModeToSearch: true,
        query: '',
        skipAutoListen: false,
        nextNonce: null,
      }
    }
    return {
      handled: false,
      resetModeToSearch: false,
      skipAutoListen: false,
      nextNonce: prevNonce,
    }
  }
  const nonce = typeof nextContext.nonce === 'number' ? nextContext.nonce : null
  if (nonce !== null && nonce === prevNonce) {
    return {
      handled: false,
      resetModeToSearch: false,
      skipAutoListen: Boolean(nextContext.skipAutoListen),
      nextNonce: prevNonce,
    }
  }
  return {
    handled: true,
    resetModeToSearch: true,
    ...(typeof nextContext.initialQuery === 'string' ? { query: nextContext.initialQuery } : {}),
    skipAutoListen: Boolean(nextContext.skipAutoListen),
    nextNonce: nonce,
  }
}

export type VoiceButtonClickAction = 'voice-settings' | 'mic-privacy' | 'toggle'

export function resolveVoiceButtonClickAction(
  visualPhase: VoiceButtonVisualPhase,
  errorCode: VoiceCaptureErrorCode | null
): VoiceButtonClickAction {
  if (visualPhase === 'unconfigured') return 'voice-settings'
  if (visualPhase === 'error') {
    if (errorCode === 'sign-in-required' || errorCode === 'api-key-invalid') {
      return 'voice-settings'
    }
    if (errorCode === 'mic-denied') {
      return 'mic-privacy'
    }
  }
  return 'toggle'
}

export interface VoiceComposerDraftSnapshot {
  sessionKey: string
  draftVersion: number
  selectionStart: number
  selectionEnd: number
}

export interface VoiceTranscriptInsertResult {
  applied: boolean
  mode:
    | 'discarded-empty'
    | 'discarded-session-changed'
    | 'inserted-at-selection'
    | 'appended-version-changed'
  nextText: string
  nextCursor: number
}

export function insertVoiceTranscriptAtSelection(input: {
  currentText: string
  currentSessionKey: string
  currentDraftVersion: number
  snapshot: VoiceComposerDraftSnapshot | null
  transcript: string
}): VoiceTranscriptInsertResult {
  const cleanTranscript = input.transcript.trim()
  if (!cleanTranscript) {
    return {
      applied: false,
      mode: 'discarded-empty',
      nextText: input.currentText,
      nextCursor: input.currentText.length,
    }
  }
  if (input.snapshot && input.snapshot.sessionKey !== input.currentSessionKey) {
    return {
      applied: false,
      mode: 'discarded-session-changed',
      nextText: input.currentText,
      nextCursor: input.currentText.length,
    }
  }
  if (input.snapshot && input.snapshot.draftVersion === input.currentDraftVersion) {
    const start = Math.max(0, Math.min(input.currentText.length, Math.floor(input.snapshot.selectionStart)))
    const end = Math.max(start, Math.min(input.currentText.length, Math.floor(input.snapshot.selectionEnd)))
    const before = input.currentText.slice(0, start)
    const after = input.currentText.slice(end)
    const nextText = `${before}${cleanTranscript}${after}`
    return {
      applied: true,
      mode: 'inserted-at-selection',
      nextText,
      nextCursor: before.length + cleanTranscript.length,
    }
  }
  if (input.currentText.length === 0) {
    return {
      applied: true,
      mode: 'appended-version-changed',
      nextText: cleanTranscript,
      nextCursor: cleanTranscript.length,
    }
  }
  const separator =
    /[A-Za-z0-9]$/.test(input.currentText) && /^[A-Za-z0-9]/.test(cleanTranscript) ? ' ' : ''
  const nextText = `${input.currentText}${separator}${cleanTranscript}`
  return {
    applied: true,
    mode: 'appended-version-changed',
    nextText,
    nextCursor: nextText.length,
  }
}

export type DeliveredAgentTranscriptAction = 'consume' | 'fallback-launcher' | 'ignore'

export function resolveDeliveredAgentTranscriptAction(input: {
  target: string
  active: boolean
  exiting: boolean
  readOnly: boolean
  documentHidden: boolean
  documentHasFocus: boolean
}): DeliveredAgentTranscriptAction {
  if (input.target !== 'agent-composer') return 'ignore'
  if (!input.active || input.exiting) return 'ignore'
  if (input.documentHidden || !input.documentHasFocus) return 'ignore'
  if (input.readOnly) return 'fallback-launcher'
  return 'consume'
}

export function shouldConsumeDeliveredAgentTranscript(input: {
  target: string
  active: boolean
  exiting: boolean
  readOnly: boolean
  documentHidden: boolean
  documentHasFocus: boolean
}): boolean {
  return resolveDeliveredAgentTranscriptAction(input) === 'consume'
}

export type AgentPanelEscapeAction =
  | 'cancel-voice'
  | 'close-lightbox'
  | 'close-memory'
  | 'close-reasoning'
  | 'close-policy'
  | 'dismiss-slash'
  | 'dismiss-file-mention'
  | 'unmaximize-pane'
  | 'close-pane-drawer'
  | 'defer-model-picker'
  | 'close-panel'
  | 'none'

export function resolveAgentPanelEscapeAction(input: {
  voiceActive: boolean
  lightboxImage: boolean
  memoryModalOpen: boolean
  reasoningPopoverOpen: boolean
  policyPopoverOpen: boolean
  slashMenuOpen: boolean
  fileMentionMenuOpen: boolean
  paneEscAction: 'unmaximize' | 'close-drawer' | 'none'
  modelPickerOpen: boolean
  isHome: boolean
}): AgentPanelEscapeAction {
  if (input.voiceActive) return 'cancel-voice'
  if (input.lightboxImage) return 'close-lightbox'
  if (input.memoryModalOpen) return 'close-memory'
  if (input.reasoningPopoverOpen) return 'close-reasoning'
  if (input.policyPopoverOpen) return 'close-policy'
  if (input.slashMenuOpen) return 'dismiss-slash'
  if (input.fileMentionMenuOpen) return 'dismiss-file-mention'
  if (input.paneEscAction === 'unmaximize') return 'unmaximize-pane'
  if (input.paneEscAction === 'close-drawer') return 'close-pane-drawer'
  if (input.modelPickerOpen) return 'defer-model-picker'
  if (input.isHome) return 'none'
  return 'close-panel'
}

function createFallbackVoiceState(): VoiceStateSnapshot {
  return {
    config: { ...DEFAULT_VOICE_CONFIG },
    credentials: {
      hasAccountToken: false,
      hasVoiceApiKey: false,
      hasLlmDeepSeekKey: false,
      hasEnvDeepSeekKey: false,
      effectiveAuthKind: null,
      unavailableReason: 'sign-in-required',
    },
    account: createEmptyDeepSeekAccountState(VOICE_DEFAULT_PLATFORM_ORIGIN),
    activeSession: null,
  }
}

export type VoiceButtonVisualPhase =
  | 'unconfigured'
  | 'idle'
  | 'requesting'
  | 'recording'
  | 'transcribing'
  | 'error'

export interface UseVoiceCaptureOptions {
  rpc?: VoiceRpcLike
  source: VoiceTriggerSource
  ownerWindowRole: WindowRole | string
  ownerDisplayId?: string
  autoDeliver?: boolean
  onTranscript?: (text: string, source: VoiceTriggerSource) => void
  onError?: (code: SpeechFailureCode | 'mic-denied' | 'device-lost', message?: string) => void
}

export interface VoiceCaptureHandle {
  state: VoiceStateSnapshot
  enabled: boolean
  credentialsReady: boolean
  phase: VoiceSessionPhase
  visualPhase: VoiceButtonVisualPhase
  errorCode: VoiceCaptureErrorCode | null
  errorMessage: string | null
  triggerSource: VoiceTriggerSource | null
  isActive: boolean
  elapsedSeconds: number
  levelRef: React.MutableRefObject<number>
  start: (overrideSource?: VoiceTriggerSource) => Promise<boolean>
  stop: () => Promise<void>
  cancel: (opts?: { silent?: boolean }) => void
  toggle: (overrideSource?: VoiceTriggerSource) => void
  refreshState: () => Promise<VoiceStateSnapshot | null>
}

export function useVoiceCapture(options: UseVoiceCaptureOptions): VoiceCaptureHandle {
  const { rpc, source, ownerWindowRole, ownerDisplayId, autoDeliver = true } = options
  const { l } = useI18n()

  const [state, setState] = useState<VoiceStateSnapshot>(createFallbackVoiceState)
  const [phase, setPhase] = useState<VoiceSessionPhase>('idle')
  const [errorCode, setErrorCode] = useState<VoiceCaptureErrorCode | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [triggerSource, setTriggerSource] = useState<VoiceTriggerSource | null>(null)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)

  const levelRef = useRef(0)
  const generationRef = useRef(0)
  const sessionIdRef = useRef<string | null>(null)
  const captureRef = useRef<AudioCaptureSession | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const lastReportAtRef = useRef(0)
  const errorResetTimerRef = useRef<number | null>(null)
  const triggerSourceRef = useRef<VoiceTriggerSource | null>(null)
  const phaseRef = useRef<VoiceSessionPhase>('idle')
  const stateRef = useRef<VoiceStateSnapshot>(state)
  const onTranscriptRef = useRef(options.onTranscript)
  const onErrorRef = useRef(options.onError)

  onTranscriptRef.current = options.onTranscript
  onErrorRef.current = options.onError
  phaseRef.current = phase
  triggerSourceRef.current = triggerSource
  stateRef.current = state

  const clearErrorTimer = useCallback(() => {
    if (errorResetTimerRef.current !== null) {
      window.clearTimeout(errorResetTimerRef.current)
      errorResetTimerRef.current = null
    }
  }, [])

  const scheduleErrorReset = useCallback(() => {
    clearErrorTimer()
    errorResetTimerRef.current = window.setTimeout(() => {
      if (phaseRef.current === 'error') {
        setPhase('idle')
        setErrorCode(null)
        setErrorMessage(null)
        setTriggerSource(null)
      }
    }, 2500)
  }, [clearErrorTimer])

  const reportStateThrottled = useCallback(
    (nextPhase: VoiceSessionPhase, level?: number, code?: SpeechFailureCode, force = false) => {
      const sid = sessionIdRef.current
      if (!rpc || !sid) return
      const now = Date.now()
      if (!force && now - lastReportAtRef.current < 66) return
      lastReportAtRef.current = now
      void rpc
        .invoke('voice.reportSessionState', {
          sessionId: sid,
          phase: nextPhase,
          ...(level !== undefined ? { level } : {}),
          ...(code ? { errorCode: code } : {}),
        })
        .catch(() => undefined)
    },
    [rpc]
  )

  const refreshState = useCallback(async (): Promise<VoiceStateSnapshot | null> => {
    if (!rpc) return null
    try {
      const snapshot = await rpc.invoke<VoiceStateSnapshot>('voice.getState')
      if (snapshot) {
        setState(snapshot)
        return snapshot
      }
    } catch {
      // 忽略拉取异常
    }
    return null
  }, [rpc])

  /** 「没有可转写内容」的短暂提示（未检测到人声 / 转写结果为空），2.5s 后自动恢复。 */
  const showNoSpeechHint = useCallback(
    (message: string) => {
      setPhase('error')
      setErrorCode('no-speech')
      setErrorMessage(message)
      scheduleErrorReset()
    },
    [scheduleErrorReset]
  )

  const cancel = useCallback(
    (opts?: { silent?: boolean }) => {
      generationRef.current += 1
      clearErrorTimer()
      const sid = sessionIdRef.current
      sessionIdRef.current = null
      const abort = abortRef.current
      abortRef.current = null
      abort?.abort()
      const capture = captureRef.current
      captureRef.current = null
      if (capture) {
        void capture.dispose()
      }
      levelRef.current = 0
      setElapsedSeconds(0)
      setTriggerSource(null)
      setPhase('idle')
      if (opts?.silent) {
        setErrorCode(null)
        setErrorMessage(null)
      }
      if (rpc && sid) {
        void rpc.invoke('voice.cancelSession', sid).catch(() => undefined)
      }
    },
    [rpc, clearErrorTimer]
  )

  const stop = useCallback(async () => {
    const capture = captureRef.current
    const sid = sessionIdRef.current
    const activeSource = triggerSourceRef.current ?? source
    const gen = generationRef.current
    if (!capture || !sid || !rpc) {
      cancel({ silent: true })
      return
    }
    captureRef.current = null
    setPhase('transcribing')
    levelRef.current = 0
    reportStateThrottled('transcribing', 0, undefined, true)

    try {
      const audio = await capture.stop()
      if (gen !== generationRef.current) return

      const res = await rpc.invoke<VoiceTranscribeResult>('voice.transcribe', {
        sessionId: sid,
        audioBase64: audio.audioBase64,
        language: 'auto',
      })
      if (gen !== generationRef.current) return

      sessionIdRef.current = null
      abortRef.current = null
      setTriggerSource(null)
      setElapsedSeconds(0)

      if (!res || !res.ok) {
        const code = res?.code ?? 'service-error'
        const message = res?.message ?? 'Speech transcription failed'
        setPhase('error')
        setErrorCode(code)
        setErrorMessage(message)
        onErrorRef.current?.(code, message)
        scheduleErrorReset()
        return
      }

      setPhase('idle')
      setErrorCode(null)
      setErrorMessage(null)

      const trimmed = res.text.trim()
      if (trimmed) {
        if (onTranscriptRef.current) {
          onTranscriptRef.current(trimmed, activeSource)
        } else if (autoDeliver) {
          await rpc
            .invoke('voice.deliverTranscript', {
              sessionId: sid,
              source: activeSource,
              text: trimmed,
            })
            .catch(() => undefined)
        }
      } else {
        showNoSpeechHint(l('未识别到文字', 'No speech recognized'))
      }
    } catch (err) {
      if (gen !== generationRef.current) return
      const message = err instanceof Error ? err.message : String(err)
      const isShortAudio = /shorter than|canonical 16 kHz/i.test(message)
      if (isShortAudio) {
        cancel({ silent: true })
        return
      }
      sessionIdRef.current = null
      abortRef.current = null
      setTriggerSource(null)
      setPhase('error')
      setErrorCode('invalid-audio')
      setErrorMessage(message)
      if (rpc && sid) {
        void rpc
          .invoke('voice.reportSessionState', {
            sessionId: sid,
            phase: 'error',
            level: 0,
            errorCode: 'invalid-audio',
          })
          .catch(() => undefined)
        void rpc.invoke('voice.cancelSession', sid).catch(() => undefined)
      }
      onErrorRef.current?.('invalid-audio', message)
      scheduleErrorReset()
    }
  }, [rpc, source, autoDeliver, cancel, reportStateThrottled, scheduleErrorReset, showNoSpeechHint, l])

  const start = useCallback(
    async (overrideSource?: VoiceTriggerSource): Promise<boolean> => {
      if (!rpc) return false
      if (phaseRef.current === 'requesting' || phaseRef.current === 'recording' || phaseRef.current === 'transcribing') {
        return false
      }
      const nextSource = overrideSource ?? source
      clearErrorTimer()
      const gen = ++generationRef.current
      const abort = new AbortController()
      abortRef.current = abort
      setTriggerSource(nextSource)
      setPhase('requesting')
      setErrorCode(null)
      setErrorMessage(null)
      setElapsedSeconds(0)
      levelRef.current = 0

      try {
        const begin = await rpc.invoke<VoiceBeginSessionResult>('voice.beginSession', {
          source: nextSource,
          ownerWindowRole,
          ...(ownerDisplayId ? { ownerDisplayId } : {}),
        })
        if (gen !== generationRef.current || abort.signal.aborted) {
          if (begin?.sessionId) {
            void rpc.invoke('voice.cancelSession', begin.sessionId).catch(() => undefined)
          }
          return false
        }
        if (!begin || !begin.allowed || !begin.sessionId) {
          const reason: SpeechFailureCode =
            begin?.reason && begin.reason !== 'disabled' ? begin.reason : 'sign-in-required'
          setTriggerSource(null)
          setPhase(begin?.reason === 'disabled' ? 'idle' : 'error')
          setErrorCode(begin?.reason === 'disabled' ? null : reason)
          if (begin?.reason !== 'disabled') {
            onErrorRef.current?.(reason)
            scheduleErrorReset()
          }
          return false
        }

        sessionIdRef.current = begin.sessionId
        const cfg: VoiceConfig = stateRef.current.config
        const capture = await createAudioCaptureSession({
          preferredDeviceId: cfg.preferredDeviceId,
          maxDurationSeconds: begin.maxDurationSeconds || cfg.maxDurationSeconds,
          vad: {
            enabled: cfg.vadEnabled,
            speechThresholdRms: cfg.vadSpeechThresholdRms,
            silenceMs: cfg.vadSilenceMs,
          },
          signal: abort.signal,
          onLevel: (rms) => {
            if (gen !== generationRef.current) return
            levelRef.current = rms
            reportStateThrottled('recording', rms)
          },
          onAutoAction: (reason: Exclude<VadDecision, 'continue'>) => {
            if (gen !== generationRef.current) return
            if (reason === 'cancel-no-speech') {
              cancel({ silent: true })
              showNoSpeechHint(
                l('未检测到人声，已取消录音', 'No speech detected; recording cancelled')
              )
              return
            }
            void stop()
          },
          onDeviceFallback: () => {
            void rpc.invoke('voice.updateConfig', { preferredDeviceId: null }).catch(() => undefined)
          },
          onDeviceLost: () => {
            if (gen !== generationRef.current) return
            const sid = sessionIdRef.current
            sessionIdRef.current = null
            captureRef.current = null
            abortRef.current = null
            levelRef.current = 0
            setTriggerSource(null)
            setPhase('error')
            setErrorCode('device-lost')
            setErrorMessage('Microphone disconnected')
            if (sid) {
              void rpc
                .invoke('voice.reportSessionState', {
                  sessionId: sid,
                  phase: 'error',
                  level: 0,
                  errorCode: 'service-unavailable',
                })
                .catch(() => undefined)
              void rpc.invoke('voice.cancelSession', sid).catch(() => undefined)
            }
            onErrorRef.current?.('device-lost', 'Microphone disconnected')
            scheduleErrorReset()
          },
        })

        if (gen !== generationRef.current || abort.signal.aborted) {
          void capture.dispose()
          return false
        }
        captureRef.current = capture
        setPhase('recording')
        reportStateThrottled('recording', 0, undefined, true)
        return true
      } catch (err) {
        if (gen !== generationRef.current || abort.signal.aborted) return false
        const sid = sessionIdRef.current
        sessionIdRef.current = null
        abortRef.current = null
        captureRef.current = null
        setTriggerSource(null)
        const name = err instanceof Error ? err.name : ''
        const message = err instanceof Error ? err.message : String(err)
        if (name === 'AbortError') {
          setPhase('idle')
          return false
        }
        const code: SpeechFailureCode | 'mic-denied' =
          name === 'NotAllowedError' || name === 'PermissionDeniedError'
            ? 'mic-denied'
            : 'service-unavailable'
        setPhase('error')
        setErrorCode(code)
        setErrorMessage(message)
        if (sid) {
          void rpc.invoke('voice.cancelSession', sid).catch(() => undefined)
        }
        onErrorRef.current?.(code, message)
        scheduleErrorReset()
        return false
      }
    },
    [
      rpc,
      source,
      ownerWindowRole,
      ownerDisplayId,
      clearErrorTimer,
      reportStateThrottled,
      scheduleErrorReset,
      cancel,
      stop,
      showNoSpeechHint,
      l,
    ]
  )

  const toggle = useCallback(
    (overrideSource?: VoiceTriggerSource) => {
      if (phaseRef.current === 'recording') {
        void stop()
      } else if (phaseRef.current === 'requesting' || phaseRef.current === 'transcribing') {
        cancel({ silent: true })
      } else {
        void start(overrideSource)
      }
    },
    [start, stop, cancel]
  )

  useEffect(() => {
    if (phase !== 'recording') return
    const started = Date.now()
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - started) / 1000))
    }, 500)
    return () => window.clearInterval(timer)
  }, [phase])

  useEffect(() => {
    if (!rpc) return
    void refreshState()
    const unsubs = [
      rpc.on<VoiceStateSnapshot>('voice:state-changed', (snapshot) => {
        if (snapshot) setState(snapshot)
      }),
      rpc.on<VoiceCommandEvent>('voice:command', (ev) => {
        if (!ev || ev.sessionId !== sessionIdRef.current) return
        if (ev.action === 'cancel') {
          cancel({ silent: true })
        } else if (ev.action === 'stop') {
          void stop()
        }
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshState, cancel, stop])

  useEffect(() => {
    const onVisibility = () => {
      if (
        document.hidden &&
        (phaseRef.current === 'requesting' || phaseRef.current === 'recording') &&
        triggerSourceRef.current === 'launcher-auto'
      ) {
        cancel({ silent: true })
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [cancel])

  useEffect(() => {
    return () => {
      clearErrorTimer()
      cancel({ silent: true })
    }
  }, [clearErrorTimer, cancel])

  const credentialsReady = Boolean(state.credentials.effectiveAuthKind)
  const enabled = Boolean(state.config.enabled)

  const visualPhase: VoiceButtonVisualPhase =
    phase !== 'idle'
      ? phase
      : !enabled || !credentialsReady
        ? 'unconfigured'
        : 'idle'

  return {
    state,
    enabled,
    credentialsReady,
    phase,
    visualPhase,
    errorCode,
    errorMessage,
    triggerSource,
    isActive: phase === 'requesting' || phase === 'recording' || phase === 'transcribing',
    elapsedSeconds,
    levelRef,
    start,
    stop,
    cancel,
    toggle,
    refreshState,
  }
}
