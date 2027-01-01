import React, { useCallback, useEffect, useRef, useState } from 'react'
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
      return l(`登录失败（${attempt.errorCode ?? 'protocol'}）`, `Sign-in failed (${attempt.errorCode ?? 'protocol'})`)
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

export const VoiceSettingsTab: React.FC<VoiceSettingsTabProps> = ({ rpc }) => {
  const { l } = useI18n()
  const [state, setState] = useState<VoiceStateSnapshot>(createInitialVoiceState)
  const [savingCount, setSavingCount] = useState(0)
  const saving = savingCount > 0
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [showApiKey, setShowApiKey] = useState(false)
  const [platformOriginDraft, setPlatformOriginDraft] = useState('')
  const [inferenceOriginDraft, setInferenceOriginDraft] = useState('')
  const [accountBusy, setAccountBusy] = useState(false)
  const [nowTs, setNowTs] = useState(() => Date.now())
  const autoRefreshedAccountRef = useRef(false)
  const configPatchSeqRef = useRef(0)
  const pendingConfigSavesRef = useRef(0)

  const syncDraftsFromConfig = useCallback((cfg: VoiceConfig) => {
    setPlatformOriginDraft(cfg.platformOrigin ?? '')
    setInferenceOriginDraft(cfg.inferenceOrigin ?? '')
  }, [])

  const applySnapshot = useCallback(
    (snapshot: VoiceStateSnapshot | undefined, overwriteOrigins = false) => {
      if (!snapshot) return
      setState(snapshot)
      if (overwriteOrigins) {
        syncDraftsFromConfig(snapshot.config)
      }
    },
    [syncDraftsFromConfig]
  )

  const refreshState = useCallback(async () => {
    try {
      const snapshot = await rpc.invoke<VoiceStateSnapshot>('voice.getState')
      if (snapshot) {
        applySnapshot(snapshot, true)
        setErrorMsg(null)
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [rpc, applySnapshot])

  useEffect(() => {
    void refreshState()
    const unsubs = [
      rpc.on<VoiceStateSnapshot>('voice:state-changed', (snapshot) => {
        if (!snapshot) return
        if (pendingConfigSavesRef.current > 0) {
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
        if (!account) return
        setState((prev) => ({ ...prev, account }))
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshState, applySnapshot])

  useEffect(() => {
    if (state.account.status !== 'signed-in') {
      autoRefreshedAccountRef.current = false
      return
    }
    if (
      !autoRefreshedAccountRef.current &&
      state.account.balances.length === 0 &&
      state.account.bonusBalances.length === 0
    ) {
      autoRefreshedAccountRef.current = true
      void rpc
        .invoke<DeepSeekAccountState>('voice.accountRefreshProfile')
        .then((account) => {
          if (account) setState((prev) => ({ ...prev, account }))
        })
        .catch(() => undefined)
    }
  }, [rpc, state.account.status, state.account.balances.length, state.account.bonusBalances.length])

  useEffect(() => {
    if (!isAttemptActive(state.account.attempt?.phase)) return
    const timer = window.setInterval(() => setNowTs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [state.account.attempt?.phase])

  const patchConfig = useCallback(
    async (
      patch: VoiceConfigPatch,
      opts?: { overwriteOrigins?: boolean; optimistic?: boolean }
    ) => {
      const seq = ++configPatchSeqRef.current
      pendingConfigSavesRef.current += 1
      setSavingCount((n) => n + 1)
      setErrorMsg(null)
      if (opts?.optimistic) {
        setState((prev) => ({
          ...prev,
          config: applyOptimisticVoicePatch(prev.config, patch),
        }))
      }
      try {
        const nextCfg = await rpc.invoke<VoiceConfig>('voice.updateConfig', patch)
        if (nextCfg && seq === configPatchSeqRef.current) {
          setState((prev) => ({ ...prev, config: nextCfg }))
          if (opts?.overwriteOrigins) {
            syncDraftsFromConfig(nextCfg)
          }
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
        if (opts?.optimistic) {
          await refreshState()
        }
      } finally {
        pendingConfigSavesRef.current = Math.max(0, pendingConfigSavesRef.current - 1)
        setSavingCount((n) => Math.max(0, n - 1))
      }
    },
    [rpc, syncDraftsFromConfig, refreshState]
  )

  const handleSaveApiKey = useCallback(async () => {
    const trimmed = apiKeyDraft.trim()
    if (!trimmed) {
      setErrorMsg(l('请输入有效的 DeepSeek API Key', 'Enter a valid DeepSeek API key'))
      return
    }
    setSavingCount((n) => n + 1)
    setErrorMsg(null)
    try {
      const next = await rpc.invoke<VoiceStateSnapshot>('voice.setApiKey', trimmed)
      if (next) applySnapshot(next, false)
      setApiKeyDraft('')
      setShowApiKey(false)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingCount((n) => Math.max(0, n - 1))
    }
  }, [rpc, apiKeyDraft, applySnapshot, l])

  const handleClearApiKey = useCallback(async () => {
    setSavingCount((n) => n + 1)
    setErrorMsg(null)
    try {
      const next = await rpc.invoke<VoiceStateSnapshot>('voice.clearApiKey')
      if (next) applySnapshot(next, false)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingCount((n) => Math.max(0, n - 1))
    }
  }, [rpc, applySnapshot])

  const handleAccountAction = useCallback(
    async (
      method:
        | 'voice.accountStartSignIn'
        | 'voice.accountCancelSignIn'
        | 'voice.accountSignOut'
        | 'voice.accountRefreshProfile',
      arg?: string
    ) => {
      setAccountBusy(true)
      setErrorMsg(null)
      try {
        const account =
          arg !== undefined
            ? await rpc.invoke<DeepSeekAccountState>(method, arg)
            : await rpc.invoke<DeepSeekAccountState>(method)
        if (account) {
          setState((prev) => ({ ...prev, account }))
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      } finally {
        setAccountBusy(false)
      }
    },
    [rpc]
  )

  const handleOpenExternal = useCallback(
    async (url: string) => {
      try {
        await rpc.invoke('os.openExternal', url)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc]
  )

  const handleSaveOrigins = useCallback(async () => {
    await patchConfig(
      {
        platformOrigin: platformOriginDraft.trim() || null,
        inferenceOrigin: inferenceOriginDraft.trim() || null,
      },
      { overwriteOrigins: true }
    )
  }, [patchConfig, platformOriginDraft, inferenceOriginDraft])

  const handleResetOrigins = useCallback(async () => {
    await patchConfig(
      { platformOrigin: null, inferenceOrigin: null },
      { overwriteOrigins: true }
    )
  }, [patchConfig])

  const cfg = state.config
  const creds = state.credentials
  const account = state.account
  const attemptActive = isAttemptActive(account.attempt?.phase)
  const effectiveBadge = getEffectiveAuthLabel(creds.effectiveAuthKind, l)

  return (
    <div className="flex flex-col gap-4 max-w-[700px]">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <AudioLines size={16} />
            <span className="font-semibold text-[length:var(--desk-fs-lg)]">
              {l('语音输入', 'Voice Input')}
            </span>
            <span className={effectiveBadge.chipClass}>{effectiveBadge.text}</span>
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
        <button
          type="button"
          onClick={() => void refreshState()}
          className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
          title={l('刷新语音状态', 'Refresh voice status')}
        >
          <RefreshCw size={13} />
          <span>{l('刷新', 'Refresh')}</span>
        </button>
      </div>

      {errorMsg && (
        <div
          className="rounded-lg px-3 py-2 text-[length:var(--desk-fs-xs)] flex items-center justify-between gap-2"
          style={{
            background: 'var(--desk-danger-soft)',
            color: 'var(--desk-danger)',
            border: '1px solid var(--desk-danger)',
          }}
        >
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="desk-icon-btn desk-icon-btn-sm desk-pressable shrink-0"
            aria-label={l('关闭错误提示', 'Dismiss error')}
          >
            <X size={12} />
          </button>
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
            onClick={() => void patchConfig({ enabled: !cfg.enabled })}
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
            <div className="desk-segmented">
              {(
                [
                  { id: 'auto', label: l('自动', 'Auto') },
                  { id: 'api-key', label: l('仅 API Key', 'API Key') },
                  { id: 'account', label: l('仅账号', 'Account') },
                ] as Array<{ id: VoiceAuthPreference; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={saving}
                  onClick={() => void patchConfig({ authPreference: opt.id })}
                  className="desk-segmented-item"
                  data-active={cfg.authPreference === opt.id ? 'true' : 'false'}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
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
          <span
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
          </span>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <input
                type={showApiKey ? 'text' : 'password'}
                value={apiKeyDraft}
                onChange={(e) => setApiKeyDraft(e.target.value)}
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
              >
                {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            </div>
            <button
              type="button"
              disabled={saving || !apiKeyDraft.trim()}
              onClick={() => void handleSaveApiKey()}
              className="desk-btn desk-btn-sm desk-btn-primary desk-pressable shrink-0"
            >
              <Check size={13} />
              <span>{l('加密保存', 'Save')}</span>
            </button>
            {creds.hasVoiceApiKey && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleClearApiKey()}
                className="desk-btn desk-btn-sm desk-btn-danger-ghost shrink-0"
              >
                <Trash2 size={13} />
                <span>{l('清除', 'Clear')}</span>
              </button>
            )}
          </div>

          <div
            className="flex items-center gap-2 flex-wrap text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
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
          <span
            className={
              account.status === 'signed-in' ? 'desk-chip desk-chip-success' : 'desk-chip'
            }
          >
            {account.status === 'signed-in'
              ? l('已登录', 'Signed In')
              : l('未登录', 'Signed Out')}
          </span>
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

        {account.attempt && (account.attempt.phase !== 'succeeded' || account.status !== 'signed-in') && (
          <div
            className="rounded-lg px-3 py-2 flex items-center justify-between gap-2 text-[length:var(--desk-fs-xs)]"
            style={{
              background:
                account.attempt.phase === 'failed' || account.attempt.phase === 'expired'
                  ? 'var(--desk-danger-soft)'
                  : 'var(--desk-info-soft)',
              color:
                account.attempt.phase === 'failed' || account.attempt.phase === 'expired'
                  ? 'var(--desk-danger)'
                  : 'var(--desk-info)',
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              {attemptActive && <Loader2 size={13} className="animate-spin shrink-0" />}
              <span className="truncate">{getAttemptPhaseLabel(account.attempt, l)}</span>
              {attemptActive && account.attempt.expiresAt && (
                <span className="tabular-nums shrink-0">
                  {formatCountdown(account.attempt.expiresAt, nowTs)}
                </span>
              )}
            </div>
            {attemptActive && (
              <button
                type="button"
                disabled={accountBusy}
                onClick={() => void handleAccountAction('voice.accountCancelSignIn', account.attempt?.id)}
                className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
              >
                {l('取消', 'Cancel')}
              </button>
            )}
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
                    disabled={accountBusy}
                    onClick={() => void handleAccountAction('voice.accountRefreshProfile')}
                    className="desk-btn desk-btn-sm desk-btn-ghost"
                  >
                    <RefreshCw size={12} />
                    <span>{l('刷新资料与余额', 'Refresh')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={accountBusy}
                    onClick={() => void handleAccountAction('voice.accountSignOut')}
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
                  <span className="font-medium tabular-nums">
                    {account.balances.length > 0
                      ? account.balances.map((w) => `${w.balance} ${w.currency}`).join(' · ')
                      : l('待刷新', 'Pending')}
                  </span>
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
            onClick={() => void patchConfig({ autoListenOnLauncherOpen: !cfg.autoListenOnLauncherOpen })}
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
          <div className="desk-segmented">
            {(
              [
                { id: 'launcher-fill', label: l('填入搜索框', 'Launcher') },
                { id: 'active-target', label: l('活跃输入目标', 'Active Target') },
              ] as Array<{ id: VoiceDockDeliveryMode; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                disabled={saving}
                onClick={() => void patchConfig({ dockDeliveryMode: opt.id })}
                className="desk-segmented-item"
                data-active={cfg.dockDeliveryMode === opt.id ? 'true' : 'false'}
              >
                {opt.label}
              </button>
            ))}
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
                '检测到开口后再持续静音达到阈值时自动结束录音并转写。',
                'Automatically stops recording and transcribes after sustained silence following speech.'
              )}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={cfg.vadEnabled}
            aria-label={l('启用静音自动停录', 'Enable silence auto-stop')}
            disabled={saving}
            onClick={() => void patchConfig({ vadEnabled: !cfg.vadEnabled })}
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
                void patchConfig(
                  { vadSpeechThresholdRms: Number(e.target.value) },
                  { optimistic: true }
                )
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
              onChange={(e) =>
                void patchConfig(
                  { vadSilenceMs: Number(e.target.value) },
                  { optimistic: true }
                )
              }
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
              onChange={(e) =>
                void patchConfig(
                  { maxDurationSeconds: Number(e.target.value) },
                  { optimistic: true }
                )
              }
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
              onClick={() => void patchConfig({ preferredDeviceId: null })}
              className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
            >
              <X size={12} />
              <span>{l('清除设备偏好', 'Clear')}</span>
            </button>
          </div>
        )}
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
            disabled={saving || (!cfg.platformOrigin && !cfg.inferenceOrigin && !platformOriginDraft && !inferenceOriginDraft)}
            onClick={() => void handleResetOrigins()}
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
              onChange={(e) => setPlatformOriginDraft(e.target.value)}
              placeholder={VOICE_DEFAULT_PLATFORM_ORIGIN}
              className="desk-field text-[length:var(--desk-fs-xs)] font-mono"
            />
          </label>
          <label className="flex flex-col gap-1 text-[length:var(--desk-fs-xs)]">
            <span style={{ color: 'var(--desk-text-secondary)' }}>
              Inference Origin
            </span>
            <input
              type="text"
              value={inferenceOriginDraft}
              onChange={(e) => setInferenceOriginDraft(e.target.value)}
              placeholder={VOICE_DEFAULT_INFERENCE_ORIGIN}
              className="desk-field text-[length:var(--desk-fs-xs)] font-mono"
            />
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
            disabled={saving}
            onClick={() => void handleSaveOrigins()}
            className="desk-btn desk-btn-sm desk-pressable shrink-0"
          >
            <Check size={12} />
            <span>{l('保存端点', 'Save Origins')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
