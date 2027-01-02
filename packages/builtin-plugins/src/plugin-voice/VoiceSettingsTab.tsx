import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  AlertTriangle,
  AudioLines,
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import {
  DEFAULT_VOICE_CONFIG,
  VOICE_DEFAULT_INFERENCE_ORIGIN,
  VOICE_DEFAULT_PLATFORM_ORIGIN,
  VOICE_MAX_DURATION_MIN_SECONDS,
  VOICE_MAX_DURATION_SECONDS,
  VOICE_VAD_SILENCE_MS_MAX,
  VOICE_VAD_SILENCE_MS_MIN,
  VOICE_VAD_SPEECH_RMS_MAX,
  VOICE_VAD_SPEECH_RMS_MIN,
  createEmptyDeepSeekAccountState,
  isSafeVoiceOrigin,
  normalizeVoiceConfig,
  type DeepSeekAccountAttemptView,
  type DeepSeekAccountState,
  type VoiceAuthKind,
  type VoiceAuthPreference,
  type VoiceConfig,
  type VoiceConfigPatch,
  type VoiceDockDeliveryMode,
  type VoiceStateSnapshot,
} from '@superagent/shared'
import { useI18n } from '../i18n'
import {
  ConfirmDialog,
  SettingsNoticeBar,
  handleRadioGroupKeyDown,
  toErrorText,
  useConfirmDialog,
  useDebouncedCallback,
  useSettingsNotice,
} from '../settings-ui'
import type { AgentPanelRpcLike } from '../plugin-agent/AgentPanel'

export interface VoiceSettingsTabProps {
  rpc: AgentPanelRpcLike
}

export function applyOptimisticVoicePatch(prev: VoiceConfig, patch: VoiceConfigPatch): VoiceConfig {
  const nextRaw: Record<string, unknown> = { ...prev }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (
      (key === 'preferredDeviceId' || key === 'platformOrigin' || key === 'inferenceOrigin') &&
      (value === null || value === '')
    ) {
      delete nextRaw[key]
    } else {
      nextRaw[key] = value
    }
  }
  return normalizeVoiceConfig(nextRaw)
}

function createInitialVoiceState(): VoiceStateSnapshot {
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

function formatCountdown(expiresAt: number | undefined, now: number): string {
  if (!expiresAt) return ''
  const sec = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function getEffectiveAuthLabel(
  authKind: VoiceAuthKind | null,
  l: ReturnType<typeof useI18n>['l']
): { text: string; chipClass: string } {
  switch (authKind) {
    case 'account':
      return {
        text: l('当前轨道：DSH 账号（实验性）', 'Active: DSH Account (Experimental)'),
        chipClass: 'desk-chip desk-chip-warning',
      }
    case 'api-key-voice':
      return {
        text: l('当前轨道：语音专属 API Key', 'Active: Dedicated Voice API Key'),
        chipClass: 'desk-chip desk-chip-success',
      }
    case 'api-key-llm':
      return {
        text: l('当前轨道：复用 LLM DeepSeek Key', 'Active: Shared LLM DeepSeek Key'),
        chipClass: 'desk-chip desk-chip-success',
      }
    case 'api-key-env':
      return {
        text: l('当前轨道：环境变量 DEEPSEEK_API_KEY', 'Active: DEEPSEEK_API_KEY Env'),
        chipClass: 'desk-chip desk-chip-info',
      }
    default:
      return {
        text: l('未配置可用凭据', 'No Credential Configured'),
        chipClass: 'desk-chip desk-chip-warning',
      }
  }
}

/** 宿主内部错误码 → 本地化文案；未知码走兜底，不把内部码直接暴露给用户。 */
function getAttemptErrorText(
  code: DeepSeekAccountAttemptView['errorCode'] | undefined,
  l: ReturnType<typeof useI18n>['l']
): string {
  switch (code) {
    case 'network':
      return l(
        '网络请求失败，请检查网络或代理后重试',
        'Network request failed. Check your connection or proxy, then retry.'
      )
    case 'protocol':
      return l(
        '授权响应不符合预期（上游协议可能已变更）',
        'Unexpected authorization response (the upstream protocol may have changed).'
      )
    case 'storage':
      return l('无法读写系统安全存储', 'Could not access the OS secure store.')
    case 'no-response':
      return l('未收到浏览器授权回调', 'No authorization callback was received from the browser.')
    case 'expired':
      return l('授权已过期，请重新登录', 'Authorization expired. Please sign in again.')
    default:
      return l('未知错误', 'Unknown error')
  }
}

function getAttemptPhaseLabel(
  attempt: DeepSeekAccountAttemptView,
  l: ReturnType<typeof useI18n>['l']
): string {
  switch (attempt.phase) {
    case 'initializing':
      return l('正在初始化授权请求…', 'Initializing authorization…')
    case 'waiting-browser':
      return l('请在系统浏览器中完成 DeepSeek 登录授权', 'Complete DeepSeek sign-in in your browser')
    case 'exchanging':
      return l('正在换取授权令牌…', 'Exchanging authorization code…')
    case 'committing':
      return l('正在加密保存凭据…', 'Encrypting and saving credential…')
    case 'succeeded':
      return l('登录成功', 'Signed in')
    case 'cancelled':
      return l('已取消登录', 'Sign-in cancelled')
    case 'expired':
      return l('授权已过期，请重试', 'Authorization expired, please retry')
    case 'failed':
      return l('登录失败：{reason}', 'Sign-in failed: {reason}', {
        reason: getAttemptErrorText(attempt.errorCode, l),
      })
  }
}

function isAttemptActive(phase: DeepSeekAccountAttemptView['phase'] | undefined): boolean {
  return (
    phase === 'initializing' ||
    phase === 'waiting-browser' ||
    phase === 'exchanging' ||
    phase === 'committing'
  )
}

/** 端点本地校验：与宿主 `VoiceOriginSchema` 同一规则（无路径 / 查询 / 凭据的 HTTPS 或回环 HTTP）。 */
function validateOriginDraft(
  raw: string,
  l: ReturnType<typeof useI18n>['l']
): string | null {
  if (!raw) return null
  if (isSafeVoiceOrigin(raw)) return null
  return l(
    '仅支持无路径 / 查询 / 凭据的 HTTPS 或本机回环 HTTP origin（127.0.0.1 / localhost / [::1]）',
    'Only HTTPS or loopback HTTP origins without path, query, or credentials are allowed (127.0.0.1 / localhost / [::1]).'
  )
}

type BalanceStatus = 'unknown' | 'loading' | 'ready' | 'error'

const StatusChip: React.FC<{
  loading: boolean
  unknown: boolean
  loadingLabel: string
  unknownLabel: string
  className: string
  children: React.ReactNode
}> = ({ loading, unknown, loadingLabel, unknownLabel, className, children }) => {
  if (loading) {
    return (
      <span className="desk-chip animate-pulse" aria-busy="true">
        {loadingLabel}
      </span>
    )
  }
  if (unknown) {
    return <span className="desk-chip">{unknownLabel}</span>
  }
  return <span className={className}>{children}</span>
}

export const VoiceSettingsTab: React.FC<VoiceSettingsTabProps> = ({ rpc }) => {
  const { l } = useI18n()
  const [state, setState] = useState<VoiceStateSnapshot>(createInitialVoiceState)
  const [loading, setLoading] = useState(true)
  const [hasSnapshot, setHasSnapshot] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null)
  const [savingCount, setSavingCount] = useState(0)
  const saving = savingCount > 0
  const [apiKeyBusy, setApiKeyBusy] = useState(false)
  const [originBusy, setOriginBusy] = useState(false)
  const [accountBusy, setAccountBusy] = useState(false)
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [showApiKey, setShowApiKey] = useState(false)
  const [platformOriginDraft, setPlatformOriginDraft] = useState('')
  const [inferenceOriginDraft, setInferenceOriginDraft] = useState('')
  const [originErrors, setOriginErrors] = useState<{
    platform: string | null
    inference: string | null
  }>({ platform: null, inference: null })
  const [balanceStatus, setBalanceStatus] = useState<BalanceStatus>('unknown')
  const [balanceError, setBalanceError] = useState<string | null>(null)
  const [dismissedAttemptKey, setDismissedAttemptKey] = useState<string | null>(null)
  const [nowTs, setNowTs] = useState(() => Date.now())

  const authNotice = useSettingsNotice()
  const apiKeyNotice = useSettingsNotice()
  const accountNotice = useSettingsNotice()
  const triggerNotice = useSettingsNotice()
  const originNotice = useSettingsNotice()
  const { dialogProps, requestConfirm } = useConfirmDialog()

  const platformErrorId = useId()
  const inferenceErrorId = useId()

  const mountedRef = useRef(true)
  const autoRefreshedAccountRef = useRef(false)
  const refreshSeqRef = useRef(0)
  const configPatchSeqRef = useRef(0)
  const pendingConfigSavesRef = useRef(0)
  const sliderChangeSeqRef = useRef(0)
  const sliderDirtyRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const syncDraftsFromConfig = useCallback((cfg: VoiceConfig) => {
    setPlatformOriginDraft(cfg.platformOrigin ?? '')
    setInferenceOriginDraft(cfg.inferenceOrigin ?? '')
  }, [])

  const applySnapshot = useCallback(
    (snapshot: VoiceStateSnapshot | undefined, overwriteOrigins = false) => {
      if (!snapshot) return
      setState(snapshot)
      setHasSnapshot(true)
      if (overwriteOrigins) {
        syncDraftsFromConfig(snapshot.config)
      }
    },
    [syncDraftsFromConfig]
  )

  const refreshState = useCallback(
    async (opts?: { overwriteOrigins?: boolean }): Promise<boolean> => {
      const seq = ++refreshSeqRef.current
      setRefreshing(true)
      try {
        const snapshot = await rpc.invoke<VoiceStateSnapshot>('voice.getState')
        if (!mountedRef.current || seq !== refreshSeqRef.current) return false
        if (!snapshot) {
          setLoadError(l('宿主未返回语音状态', 'The host returned no voice state'))
          return false
        }
        applySnapshot(snapshot, opts?.overwriteOrigins === true)
        setLoadError(null)
        setLastRefreshedAt(Date.now())
        return true
      } catch (err) {
        if (!mountedRef.current || seq !== refreshSeqRef.current) return false
        setLoadError(toErrorText(err))
        return false
      } finally {
        if (mountedRef.current && seq === refreshSeqRef.current) {
          setRefreshing(false)
          setLoading(false)
        }
      }
    },
    [rpc, applySnapshot, l]
  )

  useEffect(() => {
    void refreshState({ overwriteOrigins: true })
    const unsubs = [
      rpc.on<VoiceStateSnapshot>('voice:state-changed', (snapshot) => {
        if (!snapshot || !mountedRef.current) return
        setHasSnapshot(true)
        if (pendingConfigSavesRef.current > 0 || sliderDirtyRef.current) {
          setState((prev) => ({
            ...prev,
            credentials: snapshot.credentials,
            account: snapshot.account,
            activeSession: snapshot.activeSession,
          }))
          return
        }
        applySnapshot(snapshot, false)
      }),
      rpc.on<DeepSeekAccountState>('voice:account-updated', (account) => {
        if (!account || !mountedRef.current) return
        setState((prev) => ({ ...prev, account }))
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshState, applySnapshot])

  const refreshAccountProfile = useCallback(
    async (opts?: { auto?: boolean }) => {
      setBalanceStatus('loading')
      setBalanceError(null)
      if (!opts?.auto) setAccountBusy(true)
      try {
        const account = await rpc.invoke<DeepSeekAccountState>('voice.accountRefreshProfile')
        if (!mountedRef.current) return
        if (!account) {
          const detail = l('宿主未返回账号资料', 'The host returned no account profile')
          setBalanceStatus('error')
          setBalanceError(detail)
          accountNotice.showError(
            l('刷新资料与余额失败：{detail}', 'Failed to refresh profile and balance: {detail}', {
              detail,
            })
          )
          return
        }
        setState((prev) => ({ ...prev, account }))
        setBalanceStatus('ready')
        accountNotice.clear()
      } catch (err) {
        if (!mountedRef.current) return
        const detail = toErrorText(err)
        setBalanceStatus('error')
        setBalanceError(detail)
        accountNotice.showError(
          l('刷新资料与余额失败：{detail}', 'Failed to refresh profile and balance: {detail}', {
            detail,
          })
        )
      } finally {
        if (mountedRef.current && !opts?.auto) setAccountBusy(false)
      }
    },
    [rpc, accountNotice.showError, accountNotice.clear, l]
  )

  useEffect(() => {
    if (state.account.status !== 'signed-in') {
      autoRefreshedAccountRef.current = false
      setBalanceStatus('unknown')
      setBalanceError(null)
      return
    }
    if (autoRefreshedAccountRef.current) return
    if (state.account.balances.length > 0 || state.account.bonusBalances.length > 0) {
      setBalanceStatus('ready')
      return
    }
    autoRefreshedAccountRef.current = true
    void refreshAccountProfile({ auto: true })
  }, [
    state.account.status,
    state.account.balances.length,
    state.account.bonusBalances.length,
    refreshAccountProfile,
  ])

  useEffect(() => {
    if (!isAttemptActive(state.account.attempt?.phase)) return
    if (typeof window === 'undefined') return
    const timer = window.setInterval(() => setNowTs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [state.account.attempt?.phase])

  const patchConfig = useCallback(
    async (
      patch: VoiceConfigPatch,
      opts?: {
        overwriteOrigins?: boolean
        scope?: 'config' | 'origin' | 'slider'
        onSuccess?: () => void
        onError?: (detail: string) => void
      }
    ): Promise<boolean> => {
      const seq = ++configPatchSeqRef.current
      const scope = opts?.scope ?? 'config'
      pendingConfigSavesRef.current += 1
      if (scope === 'origin') setOriginBusy(true)
      else if (scope === 'config') setSavingCount((n) => n + 1)
      try {
        const nextCfg = await rpc.invoke<VoiceConfig>('voice.updateConfig', patch)
        if (!mountedRef.current) return false
        if (nextCfg && seq === configPatchSeqRef.current) {
          setState((prev) => ({ ...prev, config: nextCfg }))
          if (opts?.overwriteOrigins) {
            syncDraftsFromConfig(nextCfg)
          }
        }
        opts?.onSuccess?.()
        return true
      } catch (err) {
        if (!mountedRef.current) return false
        opts?.onError?.(toErrorText(err))
        return false
      } finally {
        pendingConfigSavesRef.current = Math.max(0, pendingConfigSavesRef.current - 1)
        if (mountedRef.current) {
          if (scope === 'origin') setOriginBusy(false)
          else if (scope === 'config') setSavingCount((n) => Math.max(0, n - 1))
        }
      }
    },
    [rpc, syncDraftsFromConfig]
  )

  const patchAuthConfig = useCallback(
    (patch: VoiceConfigPatch) => {
      void patchConfig(patch, {
        scope: 'config',
        onSuccess: () => authNotice.clear(),
        onError: (detail) =>
          authNotice.showError(
            l('保存设置失败：{detail}', 'Failed to save setting: {detail}', { detail })
          ),
      })
    },
    [patchConfig, authNotice, l]
  )

  const patchTriggerConfig = useCallback(
    (patch: VoiceConfigPatch) => {
      void patchConfig(patch, {
        scope: 'config',
        onSuccess: () => triggerNotice.clear(),
        onError: (detail) =>
          triggerNotice.showError(
            l('保存设置失败：{detail}', 'Failed to save setting: {detail}', { detail })
          ),
      })
    },
    [patchConfig, triggerNotice, l]
  )

  // VAD 滑块：本地乐观更新 + 防抖提交，避免拖动期间每个中间值都发一次 RPC。
  const commitSliderPatch = useDebouncedCallback(
    ({ patch, seq }: { patch: VoiceConfigPatch; seq: number }) => {
      void (async () => {
        const ok = await patchConfig(patch, {
          scope: 'slider',
          onSuccess: () => triggerNotice.clear(),
          onError: (detail) =>
            triggerNotice.showError(
              l('保存 VAD 参数失败：{detail}', 'Failed to save VAD setting: {detail}', { detail })
            ),
        })
        if (!mountedRef.current) return
        if (!ok && sliderChangeSeqRef.current === seq) {
          // 回读宿主配置撤销乐观值，但绝不覆盖用户尚未提交的端点草稿。
          await refreshState({ overwriteOrigins: false })
        }
        if (sliderChangeSeqRef.current === seq) sliderDirtyRef.current = false
      })()
    },
    250
  )

  const handleSliderChange = useCallback(
    (patch: VoiceConfigPatch) => {
      sliderChangeSeqRef.current += 1
      sliderDirtyRef.current = true
      const seq = sliderChangeSeqRef.current
      setState((prev) => ({
        ...prev,
        config: applyOptimisticVoicePatch(prev.config, patch),
      }))
      commitSliderPatch({ patch, seq })
    },
    [commitSliderPatch]
  )

  const handleSaveApiKey = useCallback(async () => {
    const trimmed = apiKeyDraft.trim()
    if (!trimmed) {
      apiKeyNotice.showError(l('请输入有效的 DeepSeek API Key', 'Enter a valid DeepSeek API key'))
      return
    }
    setApiKeyBusy(true)
    apiKeyNotice.clear()
    try {
      const next = await rpc.invoke<VoiceStateSnapshot>('voice.setApiKey', trimmed)
      if (!mountedRef.current) return
      if (!next) {
        apiKeyNotice.showError(
          l('宿主未返回最新状态', 'The host returned no updated state')
        )
        return
      }
      applySnapshot(next, false)
      setApiKeyDraft('')
      setShowApiKey(false)
      apiKeyNotice.showSuccess(
        l('API Key 已加密保存', 'API key saved (encrypted)')
      )
    } catch (err) {
      if (!mountedRef.current) return
      apiKeyNotice.showError(
        l('保存 API Key 失败：{detail}', 'Failed to save API key: {detail}', {
          detail: toErrorText(err),
        })
      )
    } finally {
      if (mountedRef.current) setApiKeyBusy(false)
    }
  }, [rpc, apiKeyDraft, applySnapshot, apiKeyNotice, l])

  const handleClearApiKey = useCallback(async () => {
    setApiKeyBusy(true)
    apiKeyNotice.clear()
    try {
      const next = await rpc.invoke<VoiceStateSnapshot>('voice.clearApiKey')
      if (!mountedRef.current) return
      if (next) applySnapshot(next, false)
      apiKeyNotice.showSuccess(
        l('已清除语音专属 API Key', 'Dedicated voice API key cleared')
      )
    } catch (err) {
      if (!mountedRef.current) return
      apiKeyNotice.showError(
        l('清除 API Key 失败：{detail}', 'Failed to clear API key: {detail}', {
          detail: toErrorText(err),
        })
      )
    } finally {
      if (mountedRef.current) setApiKeyBusy(false)
    }
  }, [rpc, applySnapshot, apiKeyNotice, l])

  const handleAccountAction = useCallback(
    async (
      method: 'voice.accountStartSignIn' | 'voice.accountCancelSignIn' | 'voice.accountSignOut',
      arg?: string
    ) => {
      setAccountBusy(true)
      accountNotice.clear()
      try {
        const account =
          arg !== undefined
            ? await rpc.invoke<DeepSeekAccountState>(method, arg)
            : await rpc.invoke<DeepSeekAccountState>(method)
        if (!mountedRef.current) return
        if (account) {
          setState((prev) => ({ ...prev, account }))
        }
        if (method === 'voice.accountSignOut') {
          accountNotice.showSuccess(l('已退出登录', 'Signed out'))
        }
      } catch (err) {
        if (!mountedRef.current) return
        accountNotice.showError(
          l('账号操作失败：{detail}', 'Account action failed: {detail}', {
            detail: toErrorText(err),
          })
        )
      } finally {
        if (mountedRef.current) setAccountBusy(false)
      }
    },
    [rpc, accountNotice, l]
  )

  const handleOpenExternal = useCallback(
    async (url: string) => {
      try {
        await rpc.invoke('os.openExternal', url)
      } catch (err) {
        if (!mountedRef.current) return
        accountNotice.showError(
          l('无法打开链接：{detail}', 'Could not open link: {detail}', {
            detail: toErrorText(err),
          })
        )
      }
    },
    [rpc, accountNotice, l]
  )

  const handleSaveOrigins = useCallback(async () => {
    const platformRaw = platformOriginDraft.trim()
    const inferenceRaw = inferenceOriginDraft.trim()
    const platformError = validateOriginDraft(platformRaw, l)
    const inferenceError = validateOriginDraft(inferenceRaw, l)
    if (platformError || inferenceError) {
      setOriginErrors({ platform: platformError, inference: inferenceError })
      return
    }
    setOriginErrors({ platform: null, inference: null })
    await patchConfig(
      {
        platformOrigin: platformRaw || null,
        inferenceOrigin: inferenceRaw || null,
      },
      {
        scope: 'origin',
        overwriteOrigins: true,
        onSuccess: () => originNotice.showSuccess(l('端点已保存', 'Origins saved')),
        onError: (detail) =>
          originNotice.showError(
            l('保存端点失败：{detail}', 'Failed to save origins: {detail}', { detail })
          ),
      }
    )
  }, [patchConfig, platformOriginDraft, inferenceOriginDraft, originNotice, l])

  const handleResetOrigins = useCallback(async () => {
    setOriginErrors({ platform: null, inference: null })
    await patchConfig(
      { platformOrigin: null, inferenceOrigin: null },
      {
        scope: 'origin',
        overwriteOrigins: true,
        onSuccess: () =>
          originNotice.showSuccess(l('已恢复默认端点', 'Default origins restored')),
        onError: (detail) =>
          originNotice.showError(
            l('重置端点失败：{detail}', 'Failed to reset origins: {detail}', { detail })
          ),
      }
    )
  }, [patchConfig, originNotice, l])

  const requestSignOut = useCallback(() => {
    requestConfirm({
      title: l('退出 DeepSeek 账号登录？', 'Sign out of the DeepSeek account?'),
      description: l(
        '本机加密保存的账号令牌会被删除，需要重新在浏览器完成授权才能恢复 Track B。',
        'The account token encrypted on this machine will be deleted. You must complete the browser authorization again to restore Track B.'
      ),
      confirmLabel: l('退出登录', 'Sign Out'),
      danger: true,
      onConfirm: async () => {
        await handleAccountAction('voice.accountSignOut')
      },
    })
  }, [requestConfirm, handleAccountAction, l])

  const requestClearApiKey = useCallback(() => {
    requestConfirm({
      title: l('清除语音专属 API Key？', 'Clear the dedicated voice API key?'),
      description: l(
        '加密保存在系统安全存储里的专属 Key 会被删除，之后将回退到 LLM 提供商 Key 或 DEEPSEEK_API_KEY 环境变量（若存在）。',
        'The dedicated key encrypted in the OS secure store will be deleted. Voice input then falls back to the LLM provider key or DEEPSEEK_API_KEY env (if present).'
      ),
      confirmLabel: l('清除', 'Clear'),
      danger: true,
      onConfirm: async () => {
        await handleClearApiKey()
      },
    })
  }, [requestConfirm, handleClearApiKey, l])

  const requestResetOrigins = useCallback(() => {
    requestConfirm({
      title: l('重置为默认端点？', 'Reset to default origins?'),
      description: l(
        '自定义的 Platform / Inference 端点会被删除并恢复官方默认地址；正在进行的登录授权会被取消。',
        'Custom Platform / Inference origins will be deleted and restored to the official defaults; an in-flight sign-in attempt will be cancelled.'
      ),
      confirmLabel: l('重置默认', 'Reset Defaults'),
      danger: true,
      onConfirm: async () => {
        await handleResetOrigins()
      },
    })
  }, [requestConfirm, handleResetOrigins, l])

  const cfg = state.config
  const creds = state.credentials
  const account = state.account
  const attempt = account.attempt
  const attemptActive = isAttemptActive(attempt?.phase)
  const attemptFailed = attempt?.phase === 'failed' || attempt?.phase === 'expired'
  const attemptKey = attempt ? `${attempt.id}:${attempt.phase}` : null
  const showAttemptBanner = Boolean(
    attempt &&
      (attempt.phase !== 'succeeded' || account.status !== 'signed-in') &&
      attemptKey !== dismissedAttemptKey
  )
  const effectiveBadge = getEffectiveAuthLabel(creds.effectiveAuthKind, l)
  const statusUnknown = !hasSnapshot && !loading
  const loadingLabel = l('加载中…', 'Loading…')
  const unknownLabel = l('状态未知', 'Status unknown')
  const originsDirty =
    platformOriginDraft.trim() !== (cfg.platformOrigin ?? '') ||
    inferenceOriginDraft.trim() !== (cfg.inferenceOrigin ?? '')

  return (
    <div className="flex flex-col gap-4 max-w-[700px]">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <AudioLines size={16} />
            <span className="font-semibold text-[length:var(--desk-fs-lg)]">
              {l('语音输入', 'Voice Input')}
            </span>
            <StatusChip
              loading={loading}
              unknown={statusUnknown}
              loadingLabel={loadingLabel}
              unknownLabel={unknownLabel}
              className={effectiveBadge.chipClass}
            >
              {effectiveBadge.text}
            </StatusChip>
          </div>
          <div
            className="mt-1 text-[length:var(--desk-fs-sm)]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {l(
              '基于 DeepSeek 官方 ASR 接口（/v1/tools/asr），支持 API Key 稳定主轨与 DSH 账号实验轨；凭据仅在宿主进程通过系统安全存储加密保存。',
              'Powered by the official DeepSeek ASR API (/v1/tools/asr) with a stable API key track and an experimental DSH account track. Secrets stay encrypted in the host process.'
            )}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void refreshState({ overwriteOrigins: !originsDirty })}
            className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
            title={l('刷新语音状态', 'Refresh voice status')}
          >
            <RefreshCw size={13} className={refreshing ? 'animate-spin' : undefined} />
            <span>{l('刷新', 'Refresh')}</span>
          </button>
          {lastRefreshedAt !== null && (
            <span
              className="text-[length:var(--desk-fs-xs)] tabular-nums"
              style={{ color: 'var(--desk-text-tertiary)' }}
            >
              {l('上次更新 {time}', 'Updated {time}', {
                time: new Date(lastRefreshedAt).toLocaleTimeString(),
              })}
            </span>
          )}
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          className="rounded-lg px-3 py-2 text-[length:var(--desk-fs-xs)] flex items-center justify-between gap-2"
          style={{
            background: 'var(--desk-danger-soft)',
            color: 'var(--desk-danger)',
            border: '1px solid var(--desk-danger)',
          }}
        >
          <span className="min-w-0 flex-1 break-words">
            {l('语音状态加载失败：{detail}', 'Failed to load voice status: {detail}', {
              detail: loadError,
            })}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void refreshState({ overwriteOrigins: !originsDirty })}
              className="desk-btn desk-btn-sm desk-btn-ghost"
            >
              {l('重试', 'Retry')}
            </button>
            <button
              type="button"
              onClick={() => setLoadError(null)}
              className="desk-icon-btn desk-icon-btn-sm desk-pressable"
              aria-label={l('关闭错误提示', 'Dismiss error')}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* 卡片 1：总开关与认证轨道策略 */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="font-semibold text-[length:var(--desk-fs-md)]">
              {l('启用语音输入', 'Enable Voice Input')}
            </div>
            <div
              className="text-[length:var(--desk-fs-xs)] mt-0.5"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {l(
                '关闭后 Dock 与搜索框均不再启动麦克风采集。',
                'When disabled, neither the Dock nor Launcher starts microphone capture.'
              )}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={cfg.enabled}
            aria-label={l('启用语音输入', 'Enable Voice Input')}
            disabled={saving}
            onClick={() => patchAuthConfig({ enabled: !cfg.enabled })}
            className="desk-switch"
            data-on={cfg.enabled ? 'true' : 'false'}
          />
        </div>

        <div className="desk-divider" />

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div>
              <div className="font-medium text-[length:var(--desk-fs-sm)]">
                {l('鉴权轨道偏好', 'Authentication Track Preference')}
              </div>
              <div
                className="text-[length:var(--desk-fs-xs)] mt-0.5"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {l(
                  '严禁静默跨轨回退扣费：选定轨道返回 401 或失效时不会自动改用另一轨道重试。',
                  'No silent cross-track fallback billing: a 401 or expired credential will never retry on the other track automatically.'
                )}
              </div>
            </div>
            <div
              className="desk-segmented"
              role="radiogroup"
              aria-label={l('鉴权轨道偏好', 'Authentication Track Preference')}
            >
              {(
                [
                  { id: 'auto', label: l('自动', 'Auto') },
                  { id: 'api-key', label: l('仅 API Key', 'API Key') },
                  { id: 'account', label: l('仅账号', 'Account') },
                ] as Array<{ id: VoiceAuthPreference; label: string }>
              ).map((opt) => {
                const active = cfg.authPreference === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    tabIndex={active ? 0 : -1}
                    disabled={saving}
                    onKeyDown={handleRadioGroupKeyDown}
                    onClick={() => patchAuthConfig({ authPreference: opt.id })}
                    className="desk-segmented-item"
                    data-active={active ? 'true' : 'false'}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        <SettingsNoticeBar notice={authNotice.notice} onDismiss={authNotice.clear} />
      </div>

      {/* 卡片 2：Track A（稳定主轨 · API Key） */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <KeyRound size={15} />
            <span className="font-semibold text-[length:var(--desk-fs-md)]">
              {l('Track A · DeepSeek API Key（稳定主轨）', 'Track A · DeepSeek API Key (Stable)')}
            </span>
          </div>
          <StatusChip
            loading={loading}
            unknown={statusUnknown}
            loadingLabel={loadingLabel}
            unknownLabel={unknownLabel}
            className={
              creds.hasVoiceApiKey || creds.hasLlmDeepSeekKey || creds.hasEnvDeepSeekKey
                ? 'desk-chip desk-chip-success'
                : 'desk-chip'
            }
          >
            {creds.hasVoiceApiKey
              ? l('已配置专属 Key', 'Dedicated Key Saved')
              : creds.hasLlmDeepSeekKey
                ? l('复用 LLM Key', 'Using LLM Key')
                : creds.hasEnvDeepSeekKey
                  ? l('复用环境变量', 'Using Env Key')
                  : l('未配置', 'Not Configured')}
          </StatusChip>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <input
                type={showApiKey ? 'text' : 'password'}
                value={apiKeyDraft}
                onChange={(e) => setApiKeyDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return
                  e.preventDefault()
                  if (!apiKeyBusy && apiKeyDraft.trim()) void handleSaveApiKey()
                }}
                placeholder={
                  creds.hasVoiceApiKey
                    ? l('已加密保存专属 Key，输入新值可覆盖', 'Encrypted key saved; enter a new value to replace')
                    : l('输入 DeepSeek API Key（sk-...）', 'Enter DeepSeek API Key (sk-...)')
                }
                aria-label={l('语音专属 DeepSeek API Key', 'Dedicated DeepSeek API Key for Voice')}
                className="desk-field w-full pr-9 text-[length:var(--desk-fs-sm)] font-mono"
              />
              <button
                type="button"
                onClick={() => setShowApiKey((v) => !v)}
                className="desk-icon-btn desk-icon-btn-sm desk-pressable absolute right-1.5 top-1/2 -translate-y-1/2"
                aria-label={showApiKey ? l('隐藏密钥', 'Hide key') : l('显示密钥', 'Show key')}
                aria-pressed={showApiKey}
              >
                {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            </div>
            <button
              type="button"
              disabled={apiKeyBusy || !apiKeyDraft.trim()}
              onClick={() => void handleSaveApiKey()}
              className="desk-btn desk-btn-sm desk-btn-primary desk-pressable shrink-0"
            >
              <Check size={13} />
              <span>{l('加密保存', 'Save')}</span>
            </button>
            {creds.hasVoiceApiKey && (
              <button
                type="button"
                disabled={apiKeyBusy}
                onClick={requestClearApiKey}
                className="desk-btn desk-btn-sm desk-btn-danger-ghost shrink-0"
              >
                <Trash2 size={13} />
                <span>{l('清除', 'Clear')}</span>
              </button>
            )}
          </div>

          <SettingsNoticeBar notice={apiKeyNotice.notice} onDismiss={apiKeyNotice.clear} />

          <div
            className="flex items-center gap-2 flex-wrap text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {loading ? (
              <span className="desk-chip animate-pulse" aria-busy="true">
                {loadingLabel}
              </span>
            ) : (
              <>
                <span className={creds.hasVoiceApiKey ? 'desk-chip desk-chip-success' : 'desk-chip'}>
                  {l('专属语音 Key', 'Dedicated Key')}: {creds.hasVoiceApiKey ? l('已就绪', 'Ready') : l('未设', 'None')}
                </span>
                <span className={creds.hasLlmDeepSeekKey ? 'desk-chip desk-chip-info' : 'desk-chip'}>
                  {l('LLM Provider Key', 'LLM Provider Key')}:{' '}
                  {creds.hasLlmDeepSeekKey ? l('可复用', 'Available') : l('未检测到', 'Not Found')}
                </span>
                <span className={creds.hasEnvDeepSeekKey ? 'desk-chip desk-chip-info' : 'desk-chip'}>
                  DEEPSEEK_API_KEY: {creds.hasEnvDeepSeekKey ? l('已检测', 'Present') : l('未检测', 'Absent')}
                </span>
              </>
            )}
          </div>
          <div
            className="text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-tertiary)' }}
          >
            {l(
              '优先级：语音专属 Key → 现有 DeepSeek LLM 提供商 Key → DEEPSEEK_API_KEY 环境变量。界面绝不回显明文密钥。',
              'Priority: Dedicated Voice Key -> existing DeepSeek LLM Provider Key -> DEEPSEEK_API_KEY env. Plaintext keys are never sent back to the UI.'
            )}
          </div>
        </div>
      </div>

      {/* 卡片 3：Track B（实验性 · DSH 账号登录） */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <AlertTriangle size={15} />
            <span className="font-semibold text-[length:var(--desk-fs-md)]">
              {l('Track B · DeepSeek Harness 账号', 'Track B · DeepSeek Harness Account')}
            </span>
            <span className="desk-chip desk-chip-warning">{l('实验性', 'Experimental')}</span>
          </div>
          <StatusChip
            loading={loading}
            unknown={statusUnknown}
            loadingLabel={loadingLabel}
            unknownLabel={unknownLabel}
            className={
              account.status === 'signed-in' ? 'desk-chip desk-chip-success' : 'desk-chip'
            }
          >
            {account.status === 'signed-in'
              ? l('已登录', 'Signed In')
              : l('未登录', 'Signed Out')}
          </StatusChip>
        </div>

        <div
          className="text-[length:var(--desk-fs-xs)]"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          {l(
            '复用 dsh 同款 OAuth+PKCE 登录流获取账号令牌（x-dsh-auth-token，非 Open Platform API Key，无 Refresh Token 与公开 SLA）。若上游协议变动导致不可用，请切换回 Track A API Key。',
            'Reuses the dsh OAuth+PKCE flow to obtain an account grant (x-dsh-auth-token, not an Open Platform API key; no refresh token or public SLA). Switch back to Track A if upstream changes.'
          )}
        </div>

        {showAttemptBanner && attempt && (
          <div
            role={attemptFailed ? 'alert' : 'status'}
            className="rounded-lg px-3 py-2 flex items-center justify-between gap-2 text-[length:var(--desk-fs-xs)]"
            style={{
              background: attemptFailed ? 'var(--desk-danger-soft)' : 'var(--desk-info-soft)',
              color: attemptFailed ? 'var(--desk-danger)' : 'var(--desk-info)',
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              {attemptActive && <Loader2 size={13} className="animate-spin shrink-0" />}
              <span className="min-w-0 flex-1 break-words">{getAttemptPhaseLabel(attempt, l)}</span>
              {attemptActive && attempt.expiresAt && (
                <span className="tabular-nums shrink-0">
                  {formatCountdown(attempt.expiresAt, nowTs)}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {attemptActive && (
                <button
                  type="button"
                  disabled={accountBusy}
                  onClick={() => void handleAccountAction('voice.accountCancelSignIn', attempt.id)}
                  className="desk-btn desk-btn-sm desk-btn-ghost"
                >
                  {l('取消', 'Cancel')}
                </button>
              )}
              {!attemptActive && (
                <button
                  type="button"
                  onClick={() => setDismissedAttemptKey(attemptKey)}
                  className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                  aria-label={l('关闭登录提示', 'Dismiss sign-in notice')}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        )}

        {account.status === 'signed-in' ? (
          <div className="flex flex-col gap-3">
            <div
              className="rounded-lg p-3 flex flex-col gap-2 text-[length:var(--desk-fs-xs)]"
              style={{
                background: 'var(--desk-bg-control)',
                border: '1px solid var(--desk-border)',
              }}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium text-[length:var(--desk-fs-sm)]">
                    {account.profile?.name || account.profile?.contact || l('DeepSeek 用户', 'DeepSeek User')}
                  </span>
                  {account.profile?.contact && account.profile?.name && (
                    <span style={{ color: 'var(--desk-text-secondary)' }}>
                      {account.profile.contact}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={accountBusy || balanceStatus === 'loading'}
                    onClick={() => void refreshAccountProfile()}
                    className="desk-btn desk-btn-sm desk-btn-ghost"
                  >
                    <RefreshCw
                      size={12}
                      className={balanceStatus === 'loading' ? 'animate-spin' : undefined}
                    />
                    <span>{l('刷新资料与余额', 'Refresh')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={accountBusy}
                    onClick={requestSignOut}
                    className="desk-btn desk-btn-sm desk-btn-danger-ghost"
                  >
                    <LogOut size={12} />
                    <span>{l('退出登录', 'Sign Out')}</span>
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-4 flex-wrap pt-1">
                <div className="flex items-center gap-1.5">
                  <span style={{ color: 'var(--desk-text-secondary)' }}>
                    {l('充值余额', 'Recharge Balance')}:
                  </span>
                  {account.balances.length > 0 ? (
                    <span className="font-medium tabular-nums">
                      {account.balances.map((w) => `${w.balance} ${w.currency}`).join(' · ')}
                    </span>
                  ) : balanceStatus === 'loading' ? (
                    <span className="flex items-center gap-1">
                      <Loader2 size={12} className="animate-spin" />
                      {l('加载中…', 'Loading…')}
                    </span>
                  ) : balanceStatus === 'error' ? (
                    <span className="flex items-center gap-1.5">
                      <span style={{ color: 'var(--desk-danger)' }} title={balanceError ?? undefined}>
                        {l('加载失败', 'Failed to load')}
                      </span>
                      <button
                        type="button"
                        disabled={accountBusy}
                        onClick={() => void refreshAccountProfile()}
                        className="desk-btn desk-btn-sm desk-btn-ghost"
                      >
                        {l('重试', 'Retry')}
                      </button>
                    </span>
                  ) : balanceStatus === 'ready' ? (
                    <span className="font-medium">{l('无余额', 'No balance')}</span>
                  ) : (
                    <span className="font-medium">{l('未加载', 'Not loaded')}</span>
                  )}
                </div>
                {account.bonusBalances.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>
                      {l('赠送余额', 'Bonus Balance')}:
                    </span>
                    <span className="font-medium tabular-nums">
                      {account.bonusBalances.map((w) => `${w.balance} ${w.currency}`).join(' · ')}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => void handleOpenExternal(account.usageUrl)}
                className="desk-btn desk-btn-sm desk-btn-ghost"
              >
                <ExternalLink size={12} />
                <span>{l('查看用量', 'Usage')}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleOpenExternal(account.topUpUrl)}
                className="desk-btn desk-btn-sm desk-btn-ghost"
              >
                <ExternalLink size={12} />
                <span>{l('前往充值', 'Top Up')}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={accountBusy || attemptActive}
              onClick={() => void handleAccountAction('voice.accountStartSignIn')}
              className="desk-btn desk-btn-sm desk-pressable"
            >
              {attemptActive ? <Loader2 size={13} className="animate-spin" /> : <LogIn size={13} />}
              <span>{l('使用 DeepSeek 账号登录（实验性）', 'Sign in with DeepSeek Account (Experimental)')}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleOpenExternal(account.topUpUrl)}
              className="desk-btn desk-btn-sm desk-btn-ghost"
            >
              <ExternalLink size={12} />
              <span>{l('管理平台', 'Platform')}</span>
            </button>
          </div>
        )}

        <SettingsNoticeBar notice={accountNotice.notice} onDismiss={accountNotice.clear} />
      </div>

      {/* 卡片 4：触发行为与 VAD */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <div className="font-semibold text-[length:var(--desk-fs-md)]">
          {l('触发行为与静音检测（VAD）', 'Triggers & Voice Activity Detection')}
        </div>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="font-medium text-[length:var(--desk-fs-sm)]">
              {l('打开搜索框时自动开始监听', 'Auto-listen when Launcher opens')}
            </div>
            <div
              className="text-[length:var(--desk-fs-xs)] mt-0.5"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {l(
                '默认关闭以保护隐私。开启后敲击键盘或启动输入法会立即静默取消录音。',
                'Off by default for privacy. Typing or starting IME immediately cancels capture silently.'
              )}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={cfg.autoListenOnLauncherOpen}
            aria-label={l('打开搜索框时自动开始监听', 'Auto-listen when Launcher opens')}
            disabled={saving}
            onClick={() => patchTriggerConfig({ autoListenOnLauncherOpen: !cfg.autoListenOnLauncherOpen })}
            className="desk-switch"
            data-on={cfg.autoListenOnLauncherOpen ? 'true' : 'false'}
          />
        </div>

        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <div className="font-medium text-[length:var(--desk-fs-sm)]">
              {l('Dock 波形按钮转写投递目标', 'Dock transcript delivery target')}
            </div>
            <div
              className="text-[length:var(--desk-fs-xs)] mt-0.5"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {l(
                '默认展开搜索框并填入文本（跳过二次自动监听）；选“活跃输入目标”可优先填入聚焦的对话输入框。',
                'Defaults to opening Launcher with text (skipping auto-listen). Active Target prefers a focused Agent composer.'
              )}
            </div>
          </div>
          <div
            className="desk-segmented"
            role="radiogroup"
            aria-label={l('Dock 波形按钮转写投递目标', 'Dock transcript delivery target')}
          >
            {(
              [
                { id: 'launcher-fill', label: l('填入搜索框', 'Launcher') },
                { id: 'active-target', label: l('活跃输入目标', 'Active Target') },
              ] as Array<{ id: VoiceDockDeliveryMode; label: string }>
            ).map((opt) => {
              const active = cfg.dockDeliveryMode === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  disabled={saving}
                  onKeyDown={handleRadioGroupKeyDown}
                  onClick={() => patchTriggerConfig({ dockDeliveryMode: opt.id })}
                  className="desk-segmented-item"
                  data-active={active ? 'true' : 'false'}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>

        <div className="desk-divider" />

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="font-medium text-[length:var(--desk-fs-sm)]">
              {l('启用静音自动停录（VAD）', 'Enable silence auto-stop (VAD)')}
            </div>
            <div
              className="text-[length:var(--desk-fs-xs)] mt-0.5"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {l(
                '检测到开口后再持续静音达到阈值时自动结束录音并转写。起音与静音判定均会按环境底噪自适应，低增益安静麦克风与被自动增益抬高的底噪都能正常识别并停录。',
                'Automatically stops recording and transcribes after sustained silence following speech. Both onset and silence detection adapt to the ambient noise floor, so quiet low-gain mics and AGC-boosted noise floors both detect speech and stop cleanly.'
              )}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={cfg.vadEnabled}
            aria-label={l('启用静音自动停录', 'Enable silence auto-stop')}
            disabled={saving}
            onClick={() => patchTriggerConfig({ vadEnabled: !cfg.vadEnabled })}
            className="desk-switch"
            data-on={cfg.vadEnabled ? 'true' : 'false'}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
          <label className="flex flex-col gap-1 text-[length:var(--desk-fs-xs)]">
            <div className="flex items-center justify-between">
              <span style={{ color: 'var(--desk-text-secondary)' }}>
                {l('VAD 触发阈值（RMS）', 'VAD Threshold (RMS)')}
              </span>
              <span className="tabular-nums font-medium">{cfg.vadSpeechThresholdRms.toFixed(3)}</span>
            </div>
            <input
              type="range"
              min={VOICE_VAD_SPEECH_RMS_MIN}
              max={VOICE_VAD_SPEECH_RMS_MAX}
              step={0.005}
              value={cfg.vadSpeechThresholdRms}
              disabled={!cfg.vadEnabled}
              onChange={(e) =>
                handleSliderChange({ vadSpeechThresholdRms: Number(e.target.value) })
              }
            />
          </label>

          <label className="flex flex-col gap-1 text-[length:var(--desk-fs-xs)]">
            <div className="flex items-center justify-between">
              <span style={{ color: 'var(--desk-text-secondary)' }}>
                {l('静音等待（ms）', 'Silence Timeout (ms)')}
              </span>
              <span className="tabular-nums font-medium">{cfg.vadSilenceMs}</span>
            </div>
            <input
              type="range"
              min={VOICE_VAD_SILENCE_MS_MIN}
              max={VOICE_VAD_SILENCE_MS_MAX}
              step={100}
              value={cfg.vadSilenceMs}
              disabled={!cfg.vadEnabled}
              onChange={(e) => handleSliderChange({ vadSilenceMs: Number(e.target.value) })}
            />
          </label>

          <label className="flex flex-col gap-1 text-[length:var(--desk-fs-xs)]">
            <div className="flex items-center justify-between">
              <span style={{ color: 'var(--desk-text-secondary)' }}>
                {l('单次最长（秒）', 'Max Duration (s)')}
              </span>
              <span className="tabular-nums font-medium">{cfg.maxDurationSeconds}s</span>
            </div>
            <input
              type="range"
              min={VOICE_MAX_DURATION_MIN_SECONDS}
              max={VOICE_MAX_DURATION_SECONDS}
              step={5}
              value={cfg.maxDurationSeconds}
              onChange={(e) => handleSliderChange({ maxDurationSeconds: Number(e.target.value) })}
            />
          </label>
        </div>

        {cfg.preferredDeviceId && (
          <div className="flex items-center justify-between gap-2 pt-1 text-[length:var(--desk-fs-xs)]">
            <span className="truncate" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('首选麦克风设备 ID：', 'Preferred microphone ID: ')}
              <code className="font-mono">{cfg.preferredDeviceId}</code>
            </span>
            <button
              type="button"
              disabled={saving}
              onClick={() => patchTriggerConfig({ preferredDeviceId: null })}
              className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
            >
              <X size={12} />
              <span>{l('清除设备偏好', 'Clear')}</span>
            </button>
          </div>
        )}

        <SettingsNoticeBar notice={triggerNotice.notice} onDismiss={triggerNotice.clear} />
      </div>

      {/* 卡片 5：高级端点覆盖 */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Globe size={15} />
            <span className="font-semibold text-[length:var(--desk-fs-md)]">
              {l('服务端点（高级）', 'Service Origins (Advanced)')}
            </span>
          </div>
          <button
            type="button"
            disabled={originBusy || (!cfg.platformOrigin && !cfg.inferenceOrigin && !platformOriginDraft && !inferenceOriginDraft)}
            onClick={requestResetOrigins}
            className="desk-btn desk-btn-sm desk-btn-ghost"
          >
            <RotateCcw size={12} />
            <span>{l('重置默认', 'Reset Defaults')}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-[length:var(--desk-fs-xs)]">
            <span style={{ color: 'var(--desk-text-secondary)' }}>
              Platform Origin
            </span>
            <input
              type="text"
              value={platformOriginDraft}
              onChange={(e) => {
                setPlatformOriginDraft(e.target.value)
                setOriginErrors((prev) => ({ ...prev, platform: null }))
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                if (!originBusy) void handleSaveOrigins()
              }}
              placeholder={VOICE_DEFAULT_PLATFORM_ORIGIN}
              aria-invalid={originErrors.platform ? true : undefined}
              aria-describedby={originErrors.platform ? platformErrorId : undefined}
              className="desk-field text-[length:var(--desk-fs-xs)] font-mono"
            />
            {originErrors.platform && (
              <span id={platformErrorId} style={{ color: 'var(--desk-danger)' }}>
                {originErrors.platform}
              </span>
            )}
          </label>
          <label className="flex flex-col gap-1 text-[length:var(--desk-fs-xs)]">
            <span style={{ color: 'var(--desk-text-secondary)' }}>
              Inference Origin
            </span>
            <input
              type="text"
              value={inferenceOriginDraft}
              onChange={(e) => {
                setInferenceOriginDraft(e.target.value)
                setOriginErrors((prev) => ({ ...prev, inference: null }))
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                if (!originBusy) void handleSaveOrigins()
              }}
              placeholder={VOICE_DEFAULT_INFERENCE_ORIGIN}
              aria-invalid={originErrors.inference ? true : undefined}
              aria-describedby={originErrors.inference ? inferenceErrorId : undefined}
              className="desk-field text-[length:var(--desk-fs-xs)] font-mono"
            />
            {originErrors.inference && (
              <span id={inferenceErrorId} style={{ color: 'var(--desk-danger)' }}>
                {originErrors.inference}
              </span>
            )}
          </label>
        </div>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span
            className="text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-tertiary)' }}
          >
            {l(
              '仅允许 HTTPS 或本机回环 HTTP（127.0.0.1 / localhost / [::1]），禁止路径与 URL 凭据。',
              'HTTPS or loopback HTTP only (127.0.0.1 / localhost / [::1]); paths and embedded credentials are rejected.'
            )}
          </span>
          <button
            type="button"
            disabled={originBusy}
            onClick={() => void handleSaveOrigins()}
            className="desk-btn desk-btn-sm desk-pressable shrink-0"
          >
            <Check size={12} />
            <span>{l('保存端点', 'Save Origins')}</span>
          </button>
        </div>

        <SettingsNoticeBar notice={originNotice.notice} onDismiss={originNotice.clear} />
      </div>

      <ConfirmDialog {...dialogProps} />
    </div>
  )
}
