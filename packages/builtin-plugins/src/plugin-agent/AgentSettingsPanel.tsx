import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AudioLines,
  BarChart3,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  Minus,
  Monitor,
  Moon,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Settings,
  Shield,
  Smartphone,
  Sun,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import {
  AGENT_TOOL_GROUP_IDS,
  APPEARANCE_FONT_SIZE_MAX,
  APPEARANCE_FONT_SIZE_MIN,
  BUILTIN_ACP_AGENT_IDS,
  DECK_HUD_SIZE_MAX_DIP,
  DECK_HUD_SIZE_MIN_DIP,
  DEFAULT_AGENT_TOOLS_POLICY,
  DEFAULT_APPEARANCE_CONFIG,
  DEFAULT_CUSTOM_ROUTER_MEMORY_POLICY,
  DEFAULT_EXTERNAL_MCP_SERVER_CONFIG,
  DEFAULT_ROUTER_SKILL_POLICY,
  DEFAULT_ROUTER_TOOL_POLICY,
  DEFAULT_SEARCH_ROUTER_ID,
  DEFAULT_SEARCH_ROUTER_MEMORY_POLICY,
  DEFAULT_SMART_OVERLAY_CONFIG,
  LLM_API_PROTOCOL_OPTIONS,
  LOCALE_DISPLAY_NAMES,
  OVERLAY_DOCK_SIZE_DEFAULT_DIP,
  OVERLAY_WIDGET_MAX_OPEN_MAX,
  OVERLAY_WIDGET_MAX_OPEN_MIN,
  THIRD_PARTY_PROVIDER_PRESETS,
  classifyToolGroup,
  computeQuotaResetCountdown,
  formatAcpModelDisplay,
  formatModelOptionLabel,
  getQuotaCountdownTickMs,
  isLocalAgentRuntimeConfig,
  mergeSmartOverlayConfigPatches,
  normalizeDeckHudSize,
  resolveEffectiveLocale,
  resolveReasoningForModel,
  resolveSystemLocale,
  type AcpTestResult,
  type AgentApprovalPolicy,
  type AgentCommEnvelope,
  type AgentConfig,
  type AgentExternalRuntimeConfig,
  type AgentRoleBinding,
  type AgentRuntimeToolOverride,
  type AgentSettingsTab,
  type AgentToolGroupId,
  type AgentToolSummary,
  type AgentToolsPolicyConfig,
  type AppearanceState,
  type DeckConfig,
  type DeskPatchConfig,
  type ExternalMcpAccessPreset,
  type ExternalMcpServerConfig,
  type ExternalMcpServerStatus,
  type ExternalMcpTokenMeta,
  type LayoutMode,
  type LlmApiProtocol,
  type LlmModelDescriptor,
  type LlmProviderConfig,
  type LocaleMode,
  type McpServerHealth,
  type MergedDeskConfig,
  type ProviderModelsResponse,
  type RemainingQuotasSnapshot,
  type RouterAgentConfig,
  type RouterMemoryPolicy,
  type RouterSkillMeta,
  type RouterSkillPolicy,
  type RouterStatusSummary,
  type RouterWorkspaceScopeMode,
  type SmartOverlayConfig,
  type SmartOverlayConfigPatch,
  type SubagentProfile,
  type TaskbarMode,
  type TaskbarStatus,
  type ThemeMode,
  type TriggerInstanceConfig,
  type TriggerInstanceStatus,
  type TriggerProbeResult,
  type TriggerProviderSpec,
  type UsageOverviewSnapshot,
  type WindowManagerState,
} from '@superagent/shared'
import { useI18n } from '../i18n'
import {
  ConfirmDialog,
  SettingsNoticeBar,
  handleRadioGroupKeyDown,
  toErrorText,
  useConfirmDialog,
  useDebouncedCallback,
  useModalFocus,
  useSettingsNotice,
} from '../settings-ui'
import type { AgentPanelRpcLike } from './AgentPanel'
import { MarkdownMessage } from './MarkdownMessage'
import { RemoteBridgeSettingsTab } from '../plugin-remote-bridge/RemoteBridgeSettingsTab'
import { VoiceSettingsTab } from '../plugin-voice/VoiceSettingsTab'

export interface AgentSettingsPanelProps {
  rpc: AgentPanelRpcLike
  initialTab?: AgentSettingsTab
  initialAgentConfig?: AgentConfig
  initialRemainingQuotas?: RemainingQuotasSnapshot
  onClose: () => void
  onMinimize?: () => void
}

let lastUsageOverviewCache: UsageOverviewSnapshot | null = null
let lastRemainingQuotasCache: RemainingQuotasSnapshot | null = null

const SETTINGS_LAST_TAB_STORAGE_KEY = 'sa.agent.settings.lastTab'
const SETTINGS_TAB_IDS: readonly AgentSettingsTab[] = [
  'appearance',
  'providers',
  'agents',
  'policy',
  'usage',
  'deck',
  'voice',
  'remote',
]

/** 读取上次停留的页签；SSR / 存储不可用时返回 undefined。 */
function readRememberedSettingsTab(): AgentSettingsTab | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    const raw = window.localStorage.getItem(SETTINGS_LAST_TAB_STORAGE_KEY)
    return SETTINGS_TAB_IDS.includes(raw as AgentSettingsTab) ? (raw as AgentSettingsTab) : undefined
  } catch {
    return undefined
  }
}

function rememberSettingsTab(tab: AgentSettingsTab): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(SETTINGS_LAST_TAB_STORAGE_KEY, tab)
  } catch {
    // 存储不可用时忽略：页签记忆只是便利功能
  }
}

function formatQuotaTimestamp(ts: number, t: TranslateT): string {
  try {
    return t.formatTime(ts, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

/** 24 小时内的缓存只显示时间；跨天的缓存补上日期，避免被误读成今天。 */
function formatQuotaQueriedAt(ts: number, t: TranslateT): string {
  if (Number.isFinite(ts) && Date.now() - ts > 24 * 60 * 60 * 1000) {
    return formatTokenTime(ts, t)
  }
  return formatQuotaTimestamp(ts, t)
}

function formatQuotaResetTime(iso: string | undefined, t: TranslateT): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    return t.formatDateTime(d, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return iso
  }
}

function formatTokenTime(ts: number | undefined, t: TranslateT): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  try {
    return t.formatDateTime(ts, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return '—'
  }
}

type TranslateL = ReturnType<typeof useI18n>['l']
type TranslateT = ReturnType<typeof useI18n>

function getPolicyOptions(l: TranslateL): Array<{ id: AgentApprovalPolicy; label: string; desc: string }> {
  return [
    {
      id: 'strict',
      label: l('严格', 'Strict'),
      desc: l('每次变更与危险操作都需确认', 'Ask for confirmation on every change and dangerous action'),
    },
    {
      id: 'balanced',
      label: l('平衡', 'Balanced'),
      desc: l('变更可按会话放行，危险始终确认', 'Allow changes per session; always confirm dangerous actions'),
    },
    {
      id: 'trusted',
      label: l('信任', 'Trusted'),
      desc: l('变更自动放行，危险始终确认', 'Auto-approve changes; always confirm dangerous actions'),
    },
  ]
}

function getFontSizePresets(l: TranslateL): Array<{ size: number; label: string }> {
  return [
    { size: 11, label: l('小', 'Small') },
    { size: 12, label: l('紧凑', 'Compact') },
    { size: 13, label: l('默认', 'Default') },
    { size: 15, label: l('较大', 'Large') },
    { size: 17, label: l('大', 'X-Large') },
  ]
}

function getNavItems(l: TranslateL): Array<{ id: AgentSettingsTab; label: string; icon: React.ComponentType<{ size?: number }> }> {
  return [
    { id: 'appearance', label: l('外观', 'Appearance'), icon: Palette },
    { id: 'providers', label: l('模型提供商', 'Providers'), icon: Settings },
    { id: 'agents', label: l('智能体', 'Agents'), icon: Bot },
    { id: 'policy', label: l('审批与 MCP', 'Approval & MCP'), icon: Shield },
    { id: 'usage', label: l('使用情况', 'Usage'), icon: BarChart3 },
    { id: 'deck', label: l('模式与交互', 'Mode & Interaction'), icon: Layers },
    { id: 'voice', label: l('语音输入', 'Voice Input'), icon: AudioLines },
    { id: 'remote', label: l('移动端连接', 'Mobile Remote'), icon: Smartphone },
  ]
}

function getToolGroupMeta(l: TranslateL): Record<AgentToolGroupId, { title: string; hint: string }> {
  return {
    desktop: {
      title: l('桌面与窗口', 'Desktop & Windows'),
      hint: l('窗口布局、主题、搜索文件、剪贴板与系统信息', 'Window layout, theme, file search, clipboard, and system info'),
    },
    widgets: {
      title: l('挂件开发', 'Widget Dev'),
      hint: l('生成、修改、修复、移除或销毁桌面挂件', 'Create, update, repair, remove, or destroy desktop widgets'),
    },
    memory: {
      title: l('长期记忆', 'Long-Term Memory'),
      hint: l('供路由检索、写入或删除长期记忆（普通会话不启用）', 'Query, write, or delete long-term memory for routers (disabled in normal chats)'),
    },
    orchestration: {
      title: l('路由编排', 'Router Orchestration'),
      hint: l('工作区、会话、触发器管理与跨会话通信', 'Workspaces, sessions, trigger management, and cross-session messaging'),
    },
    plugins: {
      title: l('插件工具', 'Plugin Tools'),
      hint: l('已启用插件通过 manifest 声明的扩展工具', 'Extension tools declared in manifests of enabled plugins'),
    },
    externalMcp: {
      title: l('外部 MCP 工具', 'External MCP Tools'),
      hint: l('从外部 MCP 服务器挂载的工具', 'Tools mounted from external MCP servers'),
    },
  }
}

function getMcpPresetLabels(l: TranslateL): Record<ExternalMcpAccessPreset, string> {
  return {
    read: l('只读', 'Read-only'),
    orchestrate: l('编排', 'Orchestrate'),
    full: l('完全', 'Full'),
  }
}

function getMcpStatusLabel(status: string, l: TranslateL): string {
  switch (status) {
    case 'connected':
      return l('已连接', 'Connected')
    case 'error':
      return l('异常', 'Error')
    case 'disconnected':
      return l('未连接', 'Disconnected')
    default:
      return status
  }
}

function getMcpTransportLabel(transport: string, l: TranslateL): string {
  switch (transport) {
    case 'stdio':
      return l('标准输入输出', 'stdio')
    case 'http':
      return l('HTTP', 'HTTP')
    case 'sse':
      return l('SSE', 'SSE')
    default:
      return transport
  }
}

/** `refreshMeta` 各子请求失败时展示用的名称。 */
function getMetaFailureLabel(key: string, l: TranslateL): string {
  switch (key) {
    case 'providers':
      return l('模型提供商', 'Providers')
    case 'agentConfig':
      return l('智能体配置', 'Agent config')
    case 'mcpHealth':
      return l('MCP 服务', 'MCP servers')
    case 'tools':
      return l('工具列表', 'Tool list')
    case 'extMcpStatus':
      return l('外部 MCP 状态', 'External MCP status')
    case 'extMcpTokens':
      return l('访问令牌', 'Access tokens')
    case 'wmState':
      return l('窗口状态', 'Window state')
    case 'mergedConfig':
      return l('合并配置', 'Merged config')
    case 'appearance':
      return l('外观', 'Appearance')
    default:
      return key
  }
}

function getReasoningOptionLabel(opt: { id: string; label: string }, l: TranslateL): string {
  const lowerLabel = opt.label.trim().toLowerCase()
  switch (opt.id) {
    case 'default':
      return opt.label === '默认' || lowerLabel === 'default' ? l('默认', 'Default') : opt.label
    case 'none':
      return opt.label === '关闭' || lowerLabel === 'none' ? l('关闭', 'Off') : opt.label
    case 'minimal':
      return opt.label === '极低' || lowerLabel === 'minimal' ? l('极低', 'Minimal') : opt.label
    case 'low':
      return opt.label === '低' || lowerLabel === 'low' ? l('低', 'Low') : opt.label
    case 'medium':
      return opt.label === '中' || lowerLabel === 'medium' ? l('中', 'Medium') : opt.label
    case 'high':
      return opt.label === '高' || lowerLabel === 'high' ? l('高', 'High') : opt.label
    case 'xhigh':
      return opt.label === '极高' || lowerLabel === 'xhigh' ? l('极高', 'X-High') : opt.label
    case 'max':
      return opt.label === '最大' || lowerLabel === 'max' ? l('最大', 'Max') : opt.label
    default:
      return opt.label
  }
}

function buildSettingsReasoningOptions(
  rawOptions: Array<{ id: string; label: string }>,
  current: string | undefined,
  l: TranslateL
): Array<{ id: string; label: string }> {
  if (rawOptions.length === 0) return []
  if (rawOptions.some((o) => o.id === 'default' || o.id === '')) {
    return rawOptions
  }
  const currentOpt =
    current !== undefined ? rawOptions.find((o) => o.id === current) : undefined
  return [
    {
      id: 'default',
      label: currentOpt
        ? l('默认（{current}）', 'Default ({current})', {
            current: getReasoningOptionLabel(currentOpt, l),
          })
        : l('默认', 'Default'),
    },
    ...rawOptions,
  ]
}

function resolveEffectiveSettingsEffort(
  options: Array<{ id: string; label: string }>,
  currentValue: string
): string {
  if (options.length === 0) return ''
  if (options.some((o) => o.id === currentValue)) return currentValue
  return (options.find((o) => o.id === 'default' || o.id === '') ?? options[0]).id
}

function getProtocolHint(value: LlmApiProtocol, fallback: string, l: TranslateL): string {
  switch (value) {
    case 'openai-completions':
      return l(
        '最通用的兼容协议（DeepSeek、Ollama、硅基流动、vLLM 等）',
        'Most widely compatible protocol (DeepSeek, Ollama, SiliconFlow, vLLM, etc.)'
      )
    case 'openai-responses':
      return l('OpenAI 新一代 Responses API 协议', 'OpenAI Responses API protocol')
    case 'anthropic-messages':
      return l(
        'Claude 原生消息协议（兼容网关通常填至 /v1）',
        'Native Claude Messages API (compatible gateways usually end with /v1)'
      )
    case 'google-generative-ai':
      return l(
        'Gemini API 地址（通常需包含版本路径 /v1beta）',
        'Gemini API endpoint (usually includes version path /v1beta)'
      )
    default:
      return fallback
  }
}

function getPresetDisplayLabel(id: string, fallback: string, l: TranslateL): string {
  switch (id) {
    case 'zai':
      return l('智谱 Z.AI (GLM)', 'Z.AI (GLM)')
    case 'ollama':
      return l('Ollama 本地模型', 'Ollama Local')
    default:
      return fallback
  }
}

function getPresetDisplayDesc(id: string, fallback: string, l: TranslateL): string {
  switch (id) {
    case 'deepseek':
      return l('高性价比中文与代码推理模型', 'Cost-effective reasoning and coding models')
    case 'openai':
      return l('GPT-4o / GPT-4.1 / o3 系列（Responses API）', 'GPT-4o / GPT-4.1 / o3 series (Responses API)')
    case 'anthropic':
      return l('Claude Sonnet / Haiku 原生 Messages API', 'Native Claude Sonnet / Haiku Messages API')
    case 'google':
      return l('Gemini 2.5 Flash / Pro 原生协议', 'Native Gemini 2.5 Flash / Pro API')
    case 'moonshotai':
      return l('月之暗面 Kimi OpenAI 兼容接口', 'Moonshot Kimi OpenAI-compatible API')
    case 'zai':
      return l('智谱 GLM OpenAI 兼容接口', 'Z.AI GLM OpenAI-compatible API')
    case 'ollama':
      return l('本机 Ollama OpenAI 兼容端点（免 Key）', 'Local Ollama OpenAI-compatible endpoint (no key required)')
    default:
      return fallback
  }
}

function getPreviewMarkdown(l: TranslateL): string {
  return l(
    `### 排版预览
正文会按当前字号等比例缩放，包含 **粗体**、\`inline code\` 与列表：
- 对话气泡与 Markdown 标题同步更新
- 所有已打开的独立窗口实时生效`,
    `### Typography Preview
Body text scales proportionally with the current font size, including **bold**, \`inline code\`, and lists:
- Chat bubbles and Markdown headings update together
- Applies live across all open windows`
  )
}

function classifySummaryToolGroup(tool: Pick<AgentToolSummary, 'name' | 'source'>): AgentToolGroupId {
  return classifyToolGroup(tool)
}

function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

// 模块级模型列表缓存：切换页签或重开设置窗口时复用，避免重复拉起 ACP 进程探测
const providerModelsCache = new Map<string, ProviderModelsResponse>()

function makeModelsCacheKey(
  providerKind: 'llm' | 'acp',
  providerId: string,
  modelId?: string
): string {
  return `${providerKind}:${providerId}:${modelId || ''}`
}

function encodeRouterRuntime(runtime?: RouterAgentConfig['runtime']): string {
  if (!runtime) return ''
  if (runtime.providerKind === 'acp') {
    const id = runtime.providerId || runtime.runtimeId
    return id && id !== 'builtin' ? `acp:${id}` : ''
  }
  if (runtime.runtimeId && runtime.runtimeId !== 'builtin') {
    return `acp:${runtime.runtimeId}`
  }
  if (runtime.providerId) {
    return `llm:${runtime.providerId}`
  }
  return ''
}

/** 「智能体」页签的三张内联编辑表单草稿（子智能体 / 路由 / 触发器）。 */
interface SubagentDraftState {
  id?: string
  name: string
  description: string
  providerEncoded: string
  modelId: string
  reasoningEffort: string
  enabled: boolean
}

interface RouterDraftState {
  id?: string
  name: string
  description: string
  enabled: boolean
  /** 输入框清空时为 NaN，保存时回落 50（避免「清空 = 0」的静默降级）。 */
  priority: number
  providerEncoded: string
  modelId: string
  reasoningEffort: string
  scopeMode: RouterWorkspaceScopeMode
  scopeTargets: string
  allowCreateWorkspace: boolean
  sessionStrategy: 'persistent' | 'per-trigger' | 'per-correlation'
  toolAllow: string
  includeDesktopTools: boolean
  includePluginTools: boolean
  includeMcpTools: boolean
  memoryPolicy: RouterMemoryPolicy
  skillPolicy: RouterSkillPolicy
  systemPrompt: string
}

interface TriggerDraftState {
  /** 打开表单时锁定的目标路由：整张路由卡片可点，不能再靠「当前选中」决定归属。 */
  routerId: string
  providerType: string
  name: string
  events: string[]
  workspaceId: string
  repoPath: string
  owner: string
  repo: string
  authMode: 'gh-cli' | 'token-env' | 'anonymous'
  tokenEnvVar: string
  pollIntervalMs: number
  customConfigJson: string
}

/** 「添加/编辑提供商」弹窗的三种正文模式。 */
type ProviderModalMode = 'preset' | 'custom-api' | 'acp'

/** 模型提供商表单草稿；`enabled` 必须显式带上，避免保存时把已关闭的提供商悄悄打开。 */
interface ProviderDraftState {
  id: string
  provider: LlmProviderConfig['provider']
  api: LlmApiProtocol
  label: string
  baseUrl: string
  model: string
  models: LlmModelDescriptor[]
  apiKey: string
  enabled: boolean
  isNew?: boolean
}

/** 本地 ACP 智能体表单草稿。 */
interface AcpDraftState {
  id: string
  protocol?: AgentExternalRuntimeConfig['protocol']
  label: string
  command: string
  argsText: string
  cwd: string
  envText: string
  enabled: boolean
  isNew?: boolean
}

/**
 * 弹窗草稿快照：只取会影响保存结果的字段并固定顺序，
 * 避免对象键序差异把「没改过」误判成「改过」。
 */
function serializeProviderModalDrafts(
  provider: ProviderDraftState | null,
  acp: AcpDraftState | null
): string {
  return JSON.stringify([
    provider
      ? [
          provider.id,
          provider.provider,
          provider.api,
          provider.label,
          provider.baseUrl,
          provider.model,
          provider.models.map((m) => [m.id, m.label ?? '']),
          provider.apiKey,
          provider.enabled,
          provider.isNew === true,
        ]
      : null,
    acp
      ? [
          acp.id,
          acp.protocol ?? '',
          acp.label,
          acp.command,
          acp.argsText,
          acp.cwd,
          acp.envText,
          acp.enabled,
          acp.isNew === true,
        ]
      : null,
  ])
}

/** 与保存时一致的 ID 归一化（小写 + 非法字符折叠成 -）。 */
function normalizeDraftId(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
}

/** 解析 ACP 环境变量文本：返回有效键值对与格式无效的行号（1 基，空行忽略）。 */
function parseAcpEnvText(envText: string): {
  env: Record<string, string>
  invalidLines: number[]
} {
  const env: Record<string, string> = {}
  const invalidLines: number[] = []
  envText.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return
    const sep = line.indexOf('=')
    const key = sep > 0 ? line.slice(0, sep).trim() : ''
    if (!key) {
      invalidLines.push(index + 1)
      return
    }
    env[key] = line.slice(sep + 1)
  })
  return { env, invalidLines }
}

/** 按预设生成「新建提供商」草稿（每次新建对象，避免与预设共享 models 数组）。 */
function buildPresetProviderDraft(
  preset: (typeof THIRD_PARTY_PROVIDER_PRESETS)[number]
): ProviderDraftState {
  return {
    id: preset.id,
    provider: preset.id,
    api: preset.api,
    label: preset.label,
    baseUrl: preset.baseUrl,
    model: preset.defaultModel,
    models: preset.models.map((m) => ({ ...m })),
    apiKey: '',
    enabled: true,
    isNew: true,
  }
}

/** 生成一个空白 ACP 草稿（ID 带时间戳后缀，避免与内置项重名）。 */
function buildNewAcpDraft(): AcpDraftState {
  return {
    id: `acp-${Date.now().toString(36).slice(-4)}`,
    label: '',
    command: '',
    argsText: 'acp',
    cwd: '',
    envText: '',
    enabled: true,
    isNew: true,
  }
}

/** 路由列表 / 触发器列表 / 技能列表拉取时的上限，计数与渲染共用同一个值。 */
const DISPATCH_HISTORY_LIMIT = 20

const ROUTER_PRIORITY_MIN = 0
const ROUTER_PRIORITY_MAX = 1000
const ROUTER_PRIORITY_FALLBACK = 50

/** 触发器轮询间隔的取值范围（与宿主 schema 保持一致）。 */
const TRIGGER_POLL_MIN_MS = 3000
const TRIGGER_POLL_MAX_MS = 3_600_000

function applyFontVarsLocally(fontSize: number): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const clamped = Math.min(APPEARANCE_FONT_SIZE_MAX, Math.max(APPEARANCE_FONT_SIZE_MIN, Math.round(fontSize)))
  root.style.setProperty('--desk-font-size', `${clamped}px`)
  root.style.setProperty('--desk-font-scale', (clamped / 13).toFixed(4))
  root.style.fontSize = `${Math.round(((16 * clamped) / 13) * 100) / 100}px`
}

const PillSwitch: React.FC<{
  checked: boolean
  onChange: (next: boolean) => void
  label?: string
  ariaLabel: string
  disabled?: boolean
}> = ({ checked, onChange, label, ariaLabel, disabled }) => {
  const { l } = useI18n()
  const resolvedLabel = label ?? l('启用', 'Enable')
  return (
    <span className="flex items-center gap-2 text-[11px] select-none">
      <span>{resolvedLabel}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        title={ariaLabel}
        disabled={disabled}
        data-on={checked}
        onClick={() => onChange(!checked)}
        className="desk-switch"
      />
    </span>
  )
}

export const AgentSettingsPanel: React.FC<AgentSettingsPanelProps> = ({
  rpc,
  initialTab,
  initialAgentConfig,
  initialRemainingQuotas,
  onClose,
  onMinimize,
}) => {
  const translator = useI18n()
  const { t, l, locale } = translator
  const policyOptions = useMemo(() => getPolicyOptions(l), [locale, l])
  const fontSizePresets = useMemo(() => getFontSizePresets(l), [locale, l])
  const navItems = useMemo(() => getNavItems(l), [locale, l])
  const toolGroupMeta = useMemo(() => getToolGroupMeta(l), [locale, l])
  const mcpPresetLabels = useMemo(() => getMcpPresetLabels(l), [locale, l])
  const previewMarkdown = useMemo(() => getPreviewMarkdown(l), [locale, l])

  const [settingsTab, setSettingsTab] = useState<AgentSettingsTab>(
    () => initialTab ?? readRememberedSettingsTab() ?? 'appearance'
  )
  const [appearance, setAppearance] = useState<AppearanceState>({
    ...DEFAULT_APPEARANCE_CONFIG,
    systemDark: false,
    effectiveTheme: 'light',
    systemLocale: 'zh-CN',
    effectiveLocale: 'zh-CN',
  })

  const [wmMode, setWmMode] = useState<LayoutMode>('agent-deck')
  const [deckConfig, setDeckConfig] = useState<DeckConfig | null>(null)
  const [taskbarMode, setTaskbarMode] = useState<TaskbarMode>('immersive')
  const [smartOverlayConfig, setSmartOverlayConfig] = useState<SmartOverlayConfig>(() =>
    structuredClone(DEFAULT_SMART_OVERLAY_CONFIG)
  )
  const [smartOverlayPagerSideOverride, setSmartOverlayPagerSideOverride] = useState<
    'left' | 'right' | null
  >(null)
  const pendingSmartOverlayPatchRef = useRef<SmartOverlayConfigPatch | null>(null)
  const [perMonitorModes, setPerMonitorModes] = useState<Record<string, LayoutMode>>({})

  const [providers, setProviders] = useState<LlmProviderConfig[]>([])
  const [activeProviderId, setActiveProviderId] = useState('')
  const [activeProviderModel, setActiveProviderModel] = useState('')
  const [agentConfig, setAgentConfig] = useState<AgentConfig | null>(initialAgentConfig ?? null)
  const [mcpHealth, setMcpHealth] = useState<McpServerHealth[]>([])
  const [registeredTools, setRegisteredTools] = useState<AgentToolSummary[]>([])
  const [toolsExpanded, setToolsExpanded] = useState(true)
  const [extMcpStatus, setExtMcpStatus] = useState<ExternalMcpServerStatus | null>(null)
  const [extMcpTokens, setExtMcpTokens] = useState<ExternalMcpTokenMeta[]>([])
  const [newTokenName, setNewTokenName] = useState('')
  const [newTokenPreset, setNewTokenPreset] = useState<ExternalMcpAccessPreset>('read')
  const [createdTokenSecret, setCreatedTokenSecret] = useState<string | null>(null)
  const [copiedFlag, setCopiedFlag] = useState<string | null>(null)
  const [usageOverview, setUsageOverview] = useState<UsageOverviewSnapshot | null>(
    () => lastUsageOverviewCache
  )
  const [loadingUsage, setLoadingUsage] = useState(false)
  const [remainingQuotas, setRemainingQuotas] = useState<RemainingQuotasSnapshot | null>(
    () => initialRemainingQuotas ?? lastRemainingQuotasCache
  )
  const [loadingQuotas, setLoadingQuotas] = useState(false)

  // 统一的“添加/编辑提供商”弹窗状态（预设 / 自定义 API / 本地 ACP）
  const [modalMode, setModalMode] = useState<ProviderModalMode | null>(null)
  const [selectedPresetId, setSelectedPresetId] = useState<string>(THIRD_PARTY_PROVIDER_PRESETS[0].id)
  const [showApiKey, setShowApiKey] = useState(false)
  const [manualModelInput, setManualModelInput] = useState('')
  const [discoveringModels, setDiscoveringModels] = useState(false)
  const [discoverMsg, setDiscoverMsg] = useState<{ text: string; isError?: boolean } | null>(null)
  const [discoveredIds, setDiscoveredIds] = useState<LlmModelDescriptor[]>([])
  const [providerDraft, setProviderDraft] = useState<ProviderDraftState | null>(null)

  // ACP 智能体编辑器与测试结果状态
  const [acpDraft, setAcpDraft] = useState<AcpDraftState | null>(null)
  const [acpTestResults, setAcpTestResults] = useState<Record<string, AcpTestResult | 'testing'>>({})
  // 点过一次保存后才显示必填项行内错误，避免刚打开就标红
  const [acpSubmitAttempted, setAcpSubmitAttempted] = useState(false)
  // 每个 ACP 运行时一份测试序号：编辑 / 保存 / 删除后旧结果与在途测试都要作废
  const acpTestSeqRef = useRef<Record<string, number>>({})
  /** 清掉某个 ACP 运行时上一次的测试结果，并作废它的在途测试。 */
  const clearAcpTestResult = useCallback((id: string) => {
    acpTestSeqRef.current[id] = (acpTestSeqRef.current[id] ?? 0) + 1
    setAcpTestResults((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  // 智能体角色绑定（“搜索智能体”）状态
  const [searchAgentModels, setSearchAgentModels] = useState<ProviderModelsResponse | null>(null)
  const [loadingSearchModels, setLoadingSearchModels] = useState(false)

  // 子智能体配置（路由创建的子会话只能从这里选择）
  const [subagentDraft, setSubagentDraft] = useState<SubagentDraftState | null>(null)
  const [subagentDraftModels, setSubagentDraftModels] = useState<ProviderModelsResponse | null>(null)
  const [loadingSubagentDraftModels, setLoadingSubagentDraftModels] = useState(false)
  const subagentDraftModelsSeqRef = useRef(0)

  // 路由 Agent 与触发器管理状态
  const [routers, setRouters] = useState<RouterAgentConfig[]>([])
  const [triggerProviders, setTriggerProviders] = useState<TriggerProviderSpec[]>([])
  const [triggers, setTriggers] = useState<
    Array<TriggerInstanceConfig & { runtime?: TriggerInstanceStatus }>
  >([])
  const [routerStatus, setRouterStatus] = useState<RouterStatusSummary | null>(null)
  const [routerDispatches, setRouterDispatches] = useState<AgentCommEnvelope[]>([])
  const [selectedRouterId, setSelectedRouterId] = useState<string>(DEFAULT_SEARCH_ROUTER_ID)
  const [routerSkills, setRouterSkills] = useState<RouterSkillMeta[]>([])
  const [reloadingSkills, setReloadingSkills] = useState(false)
  const [loadingRouterSkills, setLoadingRouterSkills] = useState(false)
  const [toolsRefreshTick, setToolsRefreshTick] = useState(0)
  const [showDispatchHistory, setShowDispatchHistory] = useState(false)
  const [probeResults, setProbeResults] = useState<Record<string, TriggerProbeResult>>({})
  const [routerDraft, setRouterDraft] = useState<RouterDraftState | null>(null)
  const [routerDraftModels, setRouterDraftModels] = useState<ProviderModelsResponse | null>(null)
  const [loadingRouterDraftModels, setLoadingRouterDraftModels] = useState(false)
  const routerDraftModelsSeqRef = useRef(0)
  const routerSkillsSeqRef = useRef(0)
  const [triggerDraft, setTriggerDraft] = useState<TriggerDraftState | null>(null)

  // 有任何尚未保存的编辑表单（弹窗或内联草稿）——用于 Esc 分层与关窗确认。
  const hasOpenDraft = Boolean(
    providerDraft || acpDraft || routerDraft || subagentDraft || triggerDraft
  )

  const searchModelsSeqRef = useRef(0)
  const lastLoadedSearchBindingKeyRef = useRef<string | null>(null)

  // ---- 交互增强：请求序号 / 进行中状态 / 就近反馈 / 草稿式输入 ----
  const mainRef = useRef<HTMLElement | null>(null)
  const allowCloseRef = useRef(false)
  const copyTimerRef = useRef<number | null>(null)
  const tokenSecretTimerRef = useRef<number | null>(null)
  const metaSeqRef = useRef(0)
  const usageSeqRef = useRef(0)
  const quotaSeqRef = useRef(0)
  const quotaKeySeqRef = useRef<Record<string, number>>({})
  const fontSeqRef = useRef(0)
  const deckSeqRef = useRef(0)
  const configUpdateQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const agentConfigRef = useRef<AgentConfig | null>(agentConfig)
  agentConfigRef.current = agentConfig
  // 「添加/编辑提供商」弹窗：模型发现请求序号（切预设 / 切模式 / 关弹窗都会作废在途请求）
  const discoverSeqRef = useRef(0)
  // 弹窗打开（或切换模式 / 预设）时的草稿快照，用于判断是否需要「放弃未保存修改」确认
  const modalSnapshotRef = useRef('')
  const modalStateRef = useRef<{
    mode: ProviderModalMode | null
    provider: ProviderDraftState | null
    acp: AcpDraftState | null
  }>({ mode: null, provider: null, acp: null })
  modalStateRef.current = { mode: modalMode, provider: providerDraft, acp: acpDraft }

  const { dialogProps: confirmDialogProps, requestConfirm, closeConfirm } = useConfirmDialog()
  // 确认弹窗叠在提供商弹窗之上时，Esc 会先到提供商弹窗的 useModalFocus，这里据此转交给确认弹窗
  const confirmStateRef = useRef({ open: false, busy: false })
  confirmStateRef.current = {
    open: confirmDialogProps.open,
    busy: Boolean(confirmDialogProps.busy),
  }
  const shellNotice = useSettingsNotice()
  const appearanceNotice = useSettingsNotice()
  const deckNotice = useSettingsNotice()
  const policyNotice = useSettingsNotice()
  const usageNotice = useSettingsNotice()
  // 「模型提供商」页签列表与「添加/编辑提供商」弹窗各自的就近反馈
  const providerNotice = useSettingsNotice()
  const providerModalNotice = useSettingsNotice()
  const clearProviderModalNotice = providerModalNotice.clear
  // 「智能体」页签：按区块就近反馈（搜索绑定 / 子智能体 / 路由 / 触发器）
  const searchAgentNotice = useSettingsNotice()
  const subagentNotice = useSettingsNotice()
  const routerNotice = useSettingsNotice()
  const triggerNotice = useSettingsNotice()
  // useSettingsNotice 返回的控制器对象每次渲染都是新引用，但内部回调是稳定的；
  // 会进 effect 依赖的回调单独取出来，避免「回调身份变化 → effect 反复重跑」。
  const showRouterError = routerNotice.showError
  const showRouterSuccess = routerNotice.showSuccess

  const [metaFailures, setMetaFailures] = useState<string[]>([])
  const [usageLoadError, setUsageLoadError] = useState<string | null>(null)
  const [quotaLoadError, setQuotaLoadError] = useState<string | null>(null)
  const [refreshingQuotaKeys, setRefreshingQuotaKeys] = useState<Record<string, boolean>>({})
  const [reloadingMcp, setReloadingMcp] = useState(false)
  const [creatingToken, setCreatingToken] = useState(false)
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null)
  const [createdTokenId, setCreatedTokenId] = useState<string | null>(null)
  const [createdTokenCopied, setCreatedTokenCopied] = useState(false)
  const [pendingToolsPolicy, setPendingToolsPolicy] = useState(0)
  const [savingExtMcp, setSavingExtMcp] = useState(false)
  const [extMcpHostDraft, setExtMcpHostDraft] = useState<string | null>(null)
  const [extMcpPortDraft, setExtMcpPortDraft] = useState<string | null>(null)
  const [disabledToolsDrafts, setDisabledToolsDrafts] = useState<Record<string, string>>({})
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, { daily?: string; monthly?: string }>>({})
  const [resettingUsage, setResettingUsage] = useState(false)

  // 「智能体」页签的进行中状态：请求期间禁用按钮 + 转圈，避免连点重复创建
  const [savingSearchBinding, setSavingSearchBinding] = useState(false)
  const [savingSubagent, setSavingSubagent] = useState(false)
  const [togglingSubagentId, setTogglingSubagentId] = useState<string | null>(null)
  const [deletingSubagentId, setDeletingSubagentId] = useState<string | null>(null)
  const [savingRouter, setSavingRouter] = useState(false)
  const [togglingRouterId, setTogglingRouterId] = useState<string | null>(null)
  const [deletingRouterId, setDeletingRouterId] = useState<string | null>(null)
  const [savingTrigger, setSavingTrigger] = useState(false)
  const [togglingTriggerId, setTogglingTriggerId] = useState<string | null>(null)
  const [deletingTriggerId, setDeletingTriggerId] = useState<string | null>(null)
  const [probingTriggerId, setProbingTriggerId] = useState<string | null>(null)

  // 「模型提供商」页签与弹窗的进行中状态：请求期间禁用按钮 + 转圈，避免连点重复提交
  const [savingProvider, setSavingProvider] = useState(false)
  const [togglingProviderId, setTogglingProviderId] = useState<string | null>(null)
  const [activatingProviderId, setActivatingProviderId] = useState<string | null>(null)
  const [deletingProviderId, setDeletingProviderId] = useState<string | null>(null)
  const [savingAcp, setSavingAcp] = useState(false)
  const [togglingAcpId, setTogglingAcpId] = useState<string | null>(null)
  const [deletingAcpId, setDeletingAcpId] = useState<string | null>(null)
  const savingModalRef = useRef(false)
  savingModalRef.current = savingProvider || savingAcp

  useEffect(() => {
    if (initialTab) setSettingsTab(initialTab)
  }, [initialTab])

  const refreshMeta = useCallback(async () => {
    const seq = ++metaSeqRef.current
    const [provList, activeProv, cfg, mcp, toolsList, extStatus, extTokens, wmSt, mergedCfg, patchCfg, appSt] = await Promise.all([
      rpc.invoke<LlmProviderConfig[]>('llm.listProviders').catch(() => null),
      rpc.invoke<LlmProviderConfig | null>('llm.getActiveProvider').catch(() => null),
      rpc.invoke<AgentConfig>('agent.getConfig').catch(() => null),
      rpc.invoke<McpServerHealth[]>('agent.getMcpHealth').catch(() => null),
      rpc.invoke<AgentToolSummary[]>('agent.listTools').catch(() => null),
      rpc.invoke<ExternalMcpServerStatus>('agent.getExternalMcpStatus').catch(() => null),
      rpc.invoke<ExternalMcpTokenMeta[]>('agent.listExternalMcpTokens').catch(() => null),
      rpc.invoke<WindowManagerState>('wm.getState').catch(() => null),
      rpc.invoke<MergedDeskConfig>('config.getMerged').catch(() => null),
      rpc.invoke<DeskPatchConfig>('config.getPatch').catch(() => null),
      rpc.invoke<AppearanceState>('shell.getAppearance').catch(() => null),
    ])
    // 过期响应直接丢弃，避免慢请求用旧快照覆盖新状态
    if (seq !== metaSeqRef.current) return
    const failures: string[] = []
    if (!Array.isArray(provList)) failures.push('providers')
    if (!cfg) failures.push('agentConfig')
    if (!Array.isArray(mcp)) failures.push('mcpHealth')
    if (!Array.isArray(toolsList)) failures.push('tools')
    if (!extStatus) failures.push('extMcpStatus')
    if (!Array.isArray(extTokens)) failures.push('extMcpTokens')
    if (!wmSt) failures.push('wmState')
    if (!mergedCfg) failures.push('mergedConfig')
    if (!appSt) failures.push('appearance')
    setMetaFailures(failures)
    if (wmSt?.mode) setWmMode(wmSt.mode)
    if (mergedCfg?.deck) setDeckConfig(mergedCfg.deck)
    if (mergedCfg?.taskbarMode) setTaskbarMode(mergedCfg.taskbarMode)
    if (mergedCfg?.smartOverlay) setSmartOverlayConfig(mergedCfg.smartOverlay)
    if (patchCfg) {
      const ps = patchCfg.smartOverlay?.pagerSide
      setSmartOverlayPagerSideOverride(ps === 'left' || ps === 'right' ? ps : null)
    }
    if (mergedCfg) {
      if (mergedCfg.monitors?.perMonitor) {
        const overrides: Record<string, LayoutMode> = {}
        for (const [k, v] of Object.entries(mergedCfg.monitors.perMonitor)) {
          if (v?.windowLayoutMode) overrides[k] = v.windowLayoutMode
        }
        setPerMonitorModes(overrides)
      } else {
        setPerMonitorModes({})
      }
    }
    if (Array.isArray(provList)) setProviders(provList)
    if (activeProv) {
      setActiveProviderId(activeProv.id)
      setActiveProviderModel(activeProv.model)
    }
    if (cfg) setAgentConfig(cfg)
    if (Array.isArray(mcp)) setMcpHealth(mcp)
    if (Array.isArray(toolsList)) setRegisteredTools(toolsList)
    if (extStatus) setExtMcpStatus(extStatus)
    if (Array.isArray(extTokens)) setExtMcpTokens(extTokens)
    if (appSt) {
      setAppearance((prev) => ({ ...prev, ...appSt }))
      applyFontVarsLocally(appSt.fontSize)
    }
  }, [rpc])

  const refreshUsage = useCallback(async () => {
    const seq = ++usageSeqRef.current
    setLoadingUsage(true)
    try {
      const snap = await rpc.invoke<UsageOverviewSnapshot>('agent.getUsageOverview')
      if (seq !== usageSeqRef.current) return
      if (snap) {
        lastUsageOverviewCache = snap
        setUsageOverview(snap)
      }
      setUsageLoadError(null)
    } catch (err) {
      if (seq !== usageSeqRef.current) return
      setUsageLoadError(toErrorText(err))
    } finally {
      if (seq === usageSeqRef.current) setLoadingUsage(false)
    }
  }, [rpc])

  const refreshRemainingQuotas = useCallback(
    async (opts?: { refresh?: boolean; providerKey?: string }) => {
      const key = opts?.providerKey
      // 全局序号：只有最后一次发起的请求的响应才会写状态（后发起的请求胜出）
      const seq = ++quotaSeqRef.current
      const keySeq = key
        ? (quotaKeySeqRef.current[key] = (quotaKeySeqRef.current[key] ?? 0) + 1)
        : 0
      if (key) setRefreshingQuotaKeys((prev) => ({ ...prev, [key]: true }))
      else setLoadingQuotas(true)
      try {
        const snap = await rpc.invoke<RemainingQuotasSnapshot>('agent.getRemainingQuotas', {
          refresh: Boolean(opts?.refresh),
          ...(key ? { providerKey: key } : {}),
        })
        if (seq !== quotaSeqRef.current) return
        if (snap) {
          lastRemainingQuotasCache = snap
          setRemainingQuotas(snap)
        }
        setQuotaLoadError(null)
      } catch (err) {
        if (seq !== quotaSeqRef.current) return
        setQuotaLoadError(toErrorText(err))
      } finally {
        if (key) {
          if (quotaKeySeqRef.current[key] === keySeq) {
            setRefreshingQuotaKeys((prev) => {
              if (!prev[key]) return prev
              const next = { ...prev }
              delete next[key]
              return next
            })
          }
        }
        if (seq === quotaSeqRef.current) setLoadingQuotas(false)
      }
    },
    [rpc]
  )

  useEffect(() => {
    const off = rpc.on<RemainingQuotasSnapshot>('agent:quotas-updated', (snap) => {
      if (!snap) return
      setRemainingQuotas((prev) => {
        // 事件推送与 RPC 响应可能乱序到达：只接受不早于当前快照的数据
        if (
          prev &&
          typeof prev.queriedAt === 'number' &&
          typeof snap.queriedAt === 'number' &&
          snap.queriedAt < prev.queriedAt
        ) {
          return prev
        }
        lastRemainingQuotasCache = snap
        return snap
      })
    })
    return off
  }, [rpc])

  useEffect(() => {
    if (settingsTab === 'usage') {
      void refreshUsage()
      void refreshRemainingQuotas({ refresh: false })
    }
  }, [settingsTab, refreshUsage, refreshRemainingQuotas])

  const [quotaNowMs, setQuotaNowMs] = useState<number>(() => Date.now())
  useEffect(() => {
    if (settingsTab !== 'usage') return
    setQuotaNowMs(Date.now())
  }, [settingsTab, remainingQuotas])
  useEffect(() => {
    if (settingsTab !== 'usage' || !remainingQuotas?.items.length) return
    const allBuckets = remainingQuotas.items.flatMap((it) => it.buckets)
    const tickMs = getQuotaCountdownTickMs(allBuckets, quotaNowMs)
    if (tickMs === null) return
    const timer = window.setTimeout(() => setQuotaNowMs(Date.now()), tickMs)
    return () => window.clearTimeout(timer)
  }, [settingsTab, remainingQuotas, quotaNowMs])

  // 「审批与 MCP」进入时刷新：工具计数 / MCP 状态 / 令牌可能已在别处变化
  const prevTabRef = useRef(settingsTab)
  useEffect(() => {
    if (prevTabRef.current !== settingsTab && settingsTab === 'policy') void refreshMeta()
    prevTabRef.current = settingsTab
  }, [settingsTab, refreshMeta])

  const copySecretText = useCallback(
    async (text: string, flag: string): Promise<boolean> => {
      let ok = false
      try {
        ok = Boolean(await rpc.invoke<boolean>('os.writeClipboard', text))
      } catch {
        ok = false
      }
      if (!ok && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text)
          ok = true
        } catch {
          ok = false
        }
      }
      if (!ok) {
        policyNotice.showError(
          l('复制失败，请手动选中后复制', 'Copy failed. Please select the text and copy manually.')
        )
        return false
      }
      setCopiedFlag(flag)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopiedFlag((cur) => (cur === flag ? null : cur))
      }, 1500)
      return true
    },
    [rpc, policyNotice, l]
  )

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      if (tokenSecretTimerRef.current !== null) window.clearTimeout(tokenSecretTimerRef.current)
    },
    []
  )

  /**
   * 串行化 `agent.updateConfig`：patch 在队列内基于最新配置计算，
   * 避免快速连点时后一次请求用陈旧闭包覆盖前一次修改（丢失更新）。
   * 失败时以宿主配置为准重新同步，界面不会停留在错误的乐观态。
   * 配置尚未加载（或加载失败）时直接拒绝：嵌套 patch 会用默认值覆盖宿主里的真实配置。
   */
  const queueAgentConfigUpdate = useCallback(
    (buildPatch: (latest: AgentConfig | null) => Record<string, unknown>): Promise<AgentConfig | null> => {
      const run = async (): Promise<AgentConfig | null> => {
        const latest = agentConfigRef.current
        if (!latest) {
          throw new Error(
            l(
              '智能体配置尚未加载完成，请稍后再试',
              'Agent config has not finished loading. Please try again shortly.'
            )
          )
        }
        const patch = buildPatch(latest)
        try {
          const updated = await rpc.invoke<AgentConfig>('agent.updateConfig', patch)
          if (updated) {
            agentConfigRef.current = updated
            setAgentConfig(updated)
          }
          return updated ?? null
        } catch (err) {
          const fresh = await rpc.invoke<AgentConfig>('agent.getConfig').catch(() => null)
          if (fresh) {
            agentConfigRef.current = fresh
            setAgentConfig(fresh)
          }
          throw err
        }
      }
      const task = configUpdateQueueRef.current.then(run, run)
      configUpdateQueueRef.current = task.catch(() => undefined)
      return task
    },
    [rpc, l]
  )

  const handleUpdateToolsPolicy = useCallback(
    (patch: {
      enabled?: boolean
      groups?: Partial<Record<AgentToolGroupId, boolean>>
      perRuntime?: Record<string, AgentRuntimeToolOverride>
    }) => {
      const prev = agentConfigRef.current
      const cur = prev?.tools ?? DEFAULT_AGENT_TOOLS_POLICY
      const nextTools: AgentToolsPolicyConfig = {
        enabled: patch.enabled ?? cur.enabled,
        groups: { ...cur.groups, ...(patch.groups ?? {}) },
        perRuntime: { ...(cur.perRuntime ?? {}), ...(patch.perRuntime ?? {}) },
      }
      // 乐观更新：开关立即响应；实际写库在队列里串行执行，失败时回读宿主配置
      if (prev) {
        const optimistic: AgentConfig = { ...prev, tools: nextTools }
        agentConfigRef.current = optimistic
        setAgentConfig(optimistic)
      }
      setPendingToolsPolicy((n) => n + 1)
      void queueAgentConfigUpdate(() => ({ tools: nextTools }))
        .then(() => undefined)
        .catch((err) => {
          policyNotice.showError(
            l('保存工具策略失败：{msg}', 'Failed to save tool policy: {msg}', {
              msg: toErrorText(err),
            })
          )
        })
        .finally(() => setPendingToolsPolicy((n) => Math.max(0, n - 1)))
    },
    [queueAgentConfigUpdate, policyNotice, l]
  )

  const handleUpdateExternalMcp = useCallback(
    async (patch: Partial<ExternalMcpServerConfig>) => {
      setSavingExtMcp(true)
      try {
        await queueAgentConfigUpdate((latest) => ({
          externalMcpServer: {
            ...(latest?.externalMcpServer ?? DEFAULT_EXTERNAL_MCP_SERVER_CONFIG),
            ...patch,
          },
        }))
      } catch (err) {
        policyNotice.showError(
          l('保存外部 MCP 配置失败：{msg}', 'Failed to save external MCP config: {msg}', {
            msg: toErrorText(err),
          })
        )
      } finally {
        setSavingExtMcp(false)
      }
      const st = await rpc
        .invoke<ExternalMcpServerStatus>('agent.getExternalMcpStatus')
        .catch(() => null)
      if (st) setExtMcpStatus(st)
    },
    [queueAgentConfigUpdate, policyNotice, l, rpc]
  )

  const commitExtMcpHost = useCallback(() => {
    const raw = extMcpHostDraft
    setExtMcpHostDraft(null)
    if (raw === null) return
    const host = raw.trim()
    if (!host) {
      policyNotice.showError(l('监听地址不能为空', 'Host cannot be empty'))
      return
    }
    const cur = agentConfigRef.current?.externalMcpServer ?? DEFAULT_EXTERNAL_MCP_SERVER_CONFIG
    if (host === cur.host) return
    void handleUpdateExternalMcp({ host })
  }, [extMcpHostDraft, handleUpdateExternalMcp, policyNotice, l])

  const commitExtMcpPort = useCallback(() => {
    const raw = extMcpPortDraft
    setExtMcpPortDraft(null)
    if (raw === null) return
    const port = Number(raw.trim())
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      policyNotice.showError(
        l('端口需为 1–65535 之间的整数', 'Port must be a whole number between 1 and 65535')
      )
      return
    }
    const cur = agentConfigRef.current?.externalMcpServer ?? DEFAULT_EXTERNAL_MCP_SERVER_CONFIG
    if (port === cur.port) return
    void handleUpdateExternalMcp({ port })
  }, [extMcpPortDraft, handleUpdateExternalMcp, policyNotice, l])

  const commitDisabledToolsDraft = useCallback(
    (runtimeId: string) => {
      const raw = disabledToolsDrafts[runtimeId]
      if (raw === undefined) return
      setDisabledToolsDrafts((prev) => {
        if (!(runtimeId in prev)) return prev
        const next = { ...prev }
        delete next[runtimeId]
        return next
      })
      const list = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const cur = agentConfigRef.current?.tools?.perRuntime?.[runtimeId] ?? {}
      if (list.join('\u0000') === (cur.disabledTools ?? []).join('\u0000')) return
      handleUpdateToolsPolicy({
        perRuntime: { [runtimeId]: { ...cur, disabledTools: list } },
      })
    },
    [disabledToolsDrafts, handleUpdateToolsPolicy]
  )

  const refreshMcpTokensAndStatus = useCallback(async () => {
    const [tokens, st] = await Promise.all([
      rpc.invoke<ExternalMcpTokenMeta[]>('agent.listExternalMcpTokens').catch(() => null),
      rpc.invoke<ExternalMcpServerStatus>('agent.getExternalMcpStatus').catch(() => null),
    ])
    if (Array.isArray(tokens)) setExtMcpTokens(tokens)
    if (st) setExtMcpStatus(st)
  }, [rpc])

  const clearCreatedTokenSecret = useCallback(() => {
    if (tokenSecretTimerRef.current !== null) {
      window.clearTimeout(tokenSecretTimerRef.current)
      tokenSecretTimerRef.current = null
    }
    setCreatedTokenSecret(null)
    setCreatedTokenId(null)
    setCreatedTokenCopied(false)
  }, [])

  const handleCreateMcpToken = useCallback(async () => {
    const name = newTokenName.trim()
    if (!name || creatingToken) return
    setCreatingToken(true)
    try {
      const res = await rpc.invoke<{ token: string; record: ExternalMcpTokenMeta }>(
        'agent.createExternalMcpToken',
        { name, preset: newTokenPreset }
      )
      if (!res?.token) throw new Error(l('创建令牌失败', 'Failed to create token'))
      setNewTokenName('')
      if (tokenSecretTimerRef.current !== null) {
        window.clearTimeout(tokenSecretTimerRef.current)
        tokenSecretTimerRef.current = null
      }
      setCreatedTokenSecret(res.token)
      setCreatedTokenId(res.record?.id ?? null)
      setCreatedTokenCopied(false)
      policyNotice.showSuccess(
        l('令牌已创建，请立即复制并妥善保存', 'Token created. Copy and store it safely now.')
      )
      await refreshMcpTokensAndStatus()
    } catch (err) {
      policyNotice.showError(
        l('创建令牌失败：{msg}', 'Failed to create token: {msg}', { msg: toErrorText(err) })
      )
    } finally {
      setCreatingToken(false)
    }
  }, [newTokenName, newTokenPreset, creatingToken, rpc, l, policyNotice, refreshMcpTokensAndStatus])

  const handleCopyCreatedToken = useCallback(async () => {
    if (!createdTokenSecret) return
    const ok = await copySecretText(createdTokenSecret, 'new-token')
    if (!ok) return
    setCreatedTokenCopied(true)
    // 复制成功后 30 秒自动清除明文，减少暴露时间
    if (tokenSecretTimerRef.current !== null) window.clearTimeout(tokenSecretTimerRef.current)
    tokenSecretTimerRef.current = window.setTimeout(() => {
      tokenSecretTimerRef.current = null
      clearCreatedTokenSecret()
    }, 30000)
  }, [createdTokenSecret, copySecretText, clearCreatedTokenSecret])

  const handleRevokeMcpToken = useCallback(
    async (tokenId: string) => {
      setRevokingTokenId(tokenId)
      try {
        const ok = await rpc.invoke<boolean>('agent.revokeExternalMcpToken', tokenId)
        if (ok === false) {
          policyNotice.showError(
            l('该令牌不存在或已被撤销', 'Token does not exist or was already revoked')
          )
        } else {
          policyNotice.showSuccess(l('已撤销令牌', 'Token revoked'))
          if (createdTokenId === tokenId) clearCreatedTokenSecret()
        }
      } catch (err) {
        policyNotice.showError(
          l('撤销令牌失败：{msg}', 'Failed to revoke token: {msg}', { msg: toErrorText(err) })
        )
      } finally {
        setRevokingTokenId(null)
      }
      await refreshMcpTokensAndStatus()
    },
    [rpc, l, policyNotice, createdTokenId, clearCreatedTokenSecret, refreshMcpTokensAndStatus]
  )

  // 选中项放进 ref：refreshRouters 保持稳定身份，避免「选中变化 → 回调重建 → 重新全量拉取」
  const selectedRouterIdRef = useRef(selectedRouterId)
  selectedRouterIdRef.current = selectedRouterId
  const routersSeqRef = useRef(0)

  const refreshRouters = useCallback(async () => {
    const seq = ++routersSeqRef.current
    const [rList, pList, tList, rSt, dList] = await Promise.all([
      rpc.invoke<RouterAgentConfig[]>('router.list').catch(() => null),
      rpc.invoke<TriggerProviderSpec[]>('router.listTriggerProviders').catch(() => null),
      rpc
        .invoke<Array<TriggerInstanceConfig & { runtime?: TriggerInstanceStatus }>>(
          'router.listTriggers'
        )
        .catch(() => null),
      rpc.invoke<RouterStatusSummary>('router.getStatus').catch(() => null),
      rpc
        .invoke<AgentCommEnvelope[]>('router.listDispatches', { limit: DISPATCH_HISTORY_LIMIT })
        .catch(() => null),
    ])
    // 过期响应直接丢弃；单项失败时保留上一份列表，避免把「加载失败」显示成「空列表」
    if (seq !== routersSeqRef.current) return
    if (Array.isArray(rList)) {
      setRouters(rList)
      if (rList.length > 0 && !rList.some((r) => r.id === selectedRouterIdRef.current)) {
        setSelectedRouterId(rList[0].id)
      }
    }
    if (Array.isArray(pList)) setTriggerProviders(pList)
    if (Array.isArray(tList)) setTriggers(tList)
    if (rSt) setRouterStatus(rSt)
    if (Array.isArray(dList)) setRouterDispatches(dList)
  }, [rpc])

  const draftToolAllow = routerDraft?.toolAllow ?? ''
  const draftIncludeDesktop = Boolean(routerDraft?.includeDesktopTools)
  const draftIncludePlugin = Boolean(routerDraft?.includePluginTools)
  const draftIncludeMcp = Boolean(routerDraft?.includeMcpTools)
  const draftProviderEncoded = routerDraft?.providerEncoded ?? ''
  const draftSkillAllowKey = (routerDraft?.skillPolicy.allow ?? []).join(',')
  const draftSkillDenyKey = (routerDraft?.skillPolicy.deny ?? []).join(',')
  const draftSkillMaxItems =
    routerDraft?.skillPolicy.maxIndexItems ?? DEFAULT_ROUTER_SKILL_POLICY.maxIndexItems ?? 24
  const isEditingRouterDraft = Boolean(routerDraft)
  const skillsTargetRouterId = isEditingRouterDraft ? (routerDraft?.id ?? '') : selectedRouterId
  const routerDraftIdentity = routerDraft ? (routerDraft.id ?? '__new__') : ''

  const refreshRouterSkills = useCallback(
    async (
      targetRouterId: string | undefined,
      draftOverride?: {
        toolPolicy: {
          allow: string[]
          includeDesktopTools: boolean
          includePluginTools: boolean
          includeMcpTools: boolean
        }
        skillPolicy: RouterSkillPolicy
        runtimeId?: string
      }
    ) => {
      // 序号守卫：工具白名单 / 技能策略连续变化时，只有最后一次请求的响应可以写状态
      const seq = ++routerSkillsSeqRef.current
      setLoadingRouterSkills(true)
      try {
        const list = await rpc.invoke<RouterSkillMeta[]>('router.listSkills', targetRouterId, {
          includeDisabled: true,
          ...(draftOverride ? { draftOverride } : {}),
        })
        if (seq !== routerSkillsSeqRef.current) return
        // 失败时保留上一份列表，避免把「加载失败」显示成「没有技能」
        if (Array.isArray(list)) setRouterSkills(list)
      } catch (err) {
        if (seq !== routerSkillsSeqRef.current) return
        showRouterError(
          l('加载路由技能失败：{msg}', 'Failed to load router skills: {msg}', {
            msg: toErrorText(err),
          })
        )
      } finally {
        if (seq === routerSkillsSeqRef.current) setLoadingRouterSkills(false)
      }
    },
    [rpc, showRouterError, l]
  )

  // 技能预览依赖的字符串（工具白名单 / 技能白名单 / 技能黑名单）做防抖：
  // 每敲一个字符就发一次 router.listSkills 既浪费也会让列表闪烁。
  const [debouncedSkillQuery, setDebouncedSkillQuery] = useState({
    toolAllow: '',
    allowKey: '',
    denyKey: '',
  })
  const applySkillQuery = useCallback(
    (next: { toolAllow: string; allowKey: string; denyKey: string }) => {
      setDebouncedSkillQuery((prev) =>
        prev.toolAllow === next.toolAllow &&
        prev.allowKey === next.allowKey &&
        prev.denyKey === next.denyKey
          ? prev
          : next
      )
    },
    []
  )
  const pushDebouncedSkillQuery = useDebouncedCallback(applySkillQuery, 300)
  const skillQueryDraftKeyRef = useRef('')
  // 技能白名单是数组，编辑时必须保留用户敲的原始文本（否则刚输入的逗号会被立刻吃掉）
  const [skillAllowInput, setSkillAllowInput] = useState<string | null>(null)
  useEffect(() => {
    // 打开 / 切换 / 取消草稿时回到草稿里的值
    setSkillAllowInput(null)
  }, [routerDraftIdentity])
  useEffect(() => {
    const next = {
      toolAllow: draftToolAllow,
      allowKey: draftSkillAllowKey,
      denyKey: draftSkillDenyKey,
    }
    // 打开 / 切换 / 取消草稿时立即同步，只有同一张草稿内的连续输入才走防抖
    if (skillQueryDraftKeyRef.current !== routerDraftIdentity) {
      skillQueryDraftKeyRef.current = routerDraftIdentity
      applySkillQuery(next)
      return
    }
    pushDebouncedSkillQuery(next)
  }, [
    routerDraftIdentity,
    draftToolAllow,
    draftSkillAllowKey,
    draftSkillDenyKey,
    applySkillQuery,
    pushDebouncedSkillQuery,
  ])

  useEffect(() => {
    if (isEditingRouterDraft) {
      const allow = debouncedSkillQuery.toolAllow
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const allowSkills = debouncedSkillQuery.allowKey
        ? debouncedSkillQuery.allowKey.split(',').filter(Boolean)
        : undefined
      const denySkills = debouncedSkillQuery.denyKey
        ? debouncedSkillQuery.denyKey.split(',').filter(Boolean)
        : undefined
      const runtimeId = draftProviderEncoded.startsWith('acp:')
        ? draftProviderEncoded.slice(4) || undefined
        : draftProviderEncoded.startsWith('llm:')
          ? 'builtin'
          : undefined
      void refreshRouterSkills(skillsTargetRouterId || undefined, {
        toolPolicy: {
          allow: allow.length > 0 ? allow : [...DEFAULT_ROUTER_TOOL_POLICY.allow],
          includeDesktopTools: draftIncludeDesktop,
          includePluginTools: draftIncludePlugin,
          includeMcpTools: draftIncludeMcp,
        },
        skillPolicy: {
          enabled: true,
          ...(allowSkills ? { allow: allowSkills } : {}),
          ...(denySkills ? { deny: denySkills } : {}),
          maxIndexItems: draftSkillMaxItems,
        },
        ...(runtimeId ? { runtimeId } : {}),
      })
    } else {
      void refreshRouterSkills(skillsTargetRouterId || undefined)
    }
    // 依赖变化（含清空模型 / 取消草稿 / 切换路由）时作废在途响应
    return () => {
      routerSkillsSeqRef.current += 1
    }
  }, [
    isEditingRouterDraft,
    skillsTargetRouterId,
    debouncedSkillQuery,
    draftIncludeDesktop,
    draftIncludePlugin,
    draftIncludeMcp,
    draftProviderEncoded,
    draftSkillMaxItems,
    routers,
    agentConfig,
    toolsRefreshTick,
    refreshRouterSkills,
  ])

  const handleReloadRouterSkills = useCallback(async () => {
    if (reloadingSkills) return
    setReloadingSkills(true)
    try {
      const res = await rpc.invoke<{ count: number; userCount: number }>('router.reloadSkills')
      setToolsRefreshTick((t) => t + 1)
      if (res) {
        showRouterSuccess(
          l(
            `已重新扫描技能（共 ${res.count} 项，自定义 ${res.userCount} 项）`,
            `Rescanned skills (${res.count} total, ${res.userCount} custom)`
          )
        )
      }
    } catch (err) {
      showRouterError(
        l('重新扫描技能失败：{msg}', 'Failed to rescan skills: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setReloadingSkills(false)
    }
  }, [rpc, l, showRouterError, showRouterSuccess, reloadingSkills])

  useEffect(() => {
    void refreshMeta()
    void refreshRouters()
  }, [refreshMeta, refreshRouters])

  useEffect(() => {
    const unsubs = [
      rpc.on<{ tab?: AgentSettingsTab }>('agent-settings:select-tab', (ev) => {
        if (ev?.tab) setSettingsTab(ev.tab)
      }),
      rpc.on<AppearanceState>('appearance:changed', (st) => {
        if (st) {
          setAppearance((prev) => ({ ...prev, ...st }))
          applyFontVarsLocally(st.fontSize)
        }
      }),
      rpc.on<AgentConfig>('agent:config-changed', (cfg) => {
        if (cfg) setAgentConfig(cfg)
      }),
      rpc.on<LlmProviderConfig | null>('llm:provider-changed', (p) => {
        if (p) {
          setActiveProviderId(p.id)
          setActiveProviderModel(p.model)
        } else {
          setActiveProviderId('')
          setActiveProviderModel('')
        }
      }),
      rpc.on('config:patch-changed', () => {
        void refreshMeta()
      }),
      rpc.on<WindowManagerState>('wm:state', (w) => {
        if (w?.mode) setWmMode(w.mode)
      }),
      rpc.on<LayoutMode>('shell:set-layout-mode', (mode) => {
        if (typeof mode === 'string') setWmMode(mode)
      }),
      rpc.on<TaskbarStatus>('os:taskbar-status', (st) => {
        if (st?.mode) setTaskbarMode(st.mode)
      }),
      rpc.on('router:updated', () => {
        void refreshRouters()
      }),
      rpc.on('agent:tools-updated', () => {
        setToolsRefreshTick((t) => t + 1)
        // 工具注册表变化后同步「审批与 MCP」页里的计数
        void rpc
          .invoke<AgentToolSummary[]>('agent.listTools')
          .then((list) => {
            if (Array.isArray(list)) setRegisteredTools(list)
          })
          .catch(() => undefined)
      }),
      rpc.on<RouterStatusSummary>('router:status', (st) => {
        if (st) setRouterStatus(st)
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshMeta, refreshRouters])

  /** 记录弹窗草稿快照（打开 / 切换模式 / 换预设后调用，作为 dirty 判定的基准）。 */
  const commitProviderModalSnapshot = useCallback(
    (provider: ProviderDraftState | null, acp: AcpDraftState | null) => {
      modalSnapshotRef.current = serializeProviderModalDrafts(provider, acp)
    },
    []
  )

  const isProviderModalDirty = useCallback(() => {
    const cur = modalStateRef.current
    return serializeProviderModalDrafts(cur.provider, cur.acp) !== modalSnapshotRef.current
  }, [])

  const confirmDiscardProviderModal = useCallback(
    (onDiscard: () => void) => {
      requestConfirm({
        title: l('放弃未保存的编辑？', 'Discard unsaved edits?'),
        description: l(
          '提供商弹窗里还有尚未保存的修改，继续操作会丢弃这些内容。',
          'There are unsaved changes in the provider dialog. Continuing will discard them.'
        ),
        confirmLabel: l('放弃并继续', 'Discard & Continue'),
        danger: true,
        onConfirm: onDiscard,
      })
    },
    [requestConfirm, l]
  )

  /** 硬关闭：复位弹窗全部状态，并作废在途的模型发现请求（被作废的请求不会再来复位 loading）。 */
  const resetProviderModalState = useCallback(() => {
    discoverSeqRef.current += 1
    modalSnapshotRef.current = ''
    setModalMode(null)
    setProviderDraft(null)
    setAcpDraft(null)
    setDiscoverMsg(null)
    setDiscoveredIds([])
    setDiscoveringModels(false)
    setSelectedPresetId(THIRD_PARTY_PROVIDER_PRESETS[0].id)
    setManualModelInput('')
    setShowApiKey(false)
    setAcpSubmitAttempted(false)
    clearProviderModalNotice()
  }, [clearProviderModalNotice])

  /** 关闭弹窗：有未保存修改时先二次确认，确认后才真正丢弃。 */
  const closeProviderModal = useCallback(() => {
    // 确认弹窗叠在提供商弹窗之上时，Esc 先被这里拦到：转交给确认弹窗（等价于取消确认）
    const confirmState = confirmStateRef.current
    if (confirmState.open) {
      if (!confirmState.busy) closeConfirm()
      return
    }
    if (modalStateRef.current.mode === null) return
    // 保存 / 删除请求进行中不允许关弹窗：否则失败提示会落在已经关闭的弹窗里
    if (savingModalRef.current) return
    if (isProviderModalDirty()) {
      confirmDiscardProviderModal(() => resetProviderModalState())
      return
    }
    resetProviderModalState()
  }, [
    closeConfirm,
    confirmDiscardProviderModal,
    isProviderModalDirty,
    resetProviderModalState,
  ])

  const requestClose = useCallback(() => {
    if (hasOpenDraft) {
      requestConfirm({
        title: l('放弃未保存的编辑？', 'Discard unsaved edits?'),
        description: l(
          '设置窗口里还有尚未保存的编辑内容，关闭后将会丢失。',
          'There are unsaved edits in this settings window. Closing will discard them.'
        ),
        confirmLabel: l('放弃并关闭', 'Discard & Close'),
        danger: true,
        onConfirm: () => {
          allowCloseRef.current = true
          onClose()
        },
      })
      return
    }
    allowCloseRef.current = true
    onClose()
  }, [hasOpenDraft, requestConfirm, l, onClose])

  // Esc 分层：确认弹窗 → 提供商弹窗 → 内联草稿 → 关闭窗口
  // （确认弹窗与提供商弹窗由 useModalFocus 在 capture 阶段先行拦截并 preventDefault）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      if (modalMode !== null) {
        closeProviderModal()
        return
      }
      if (routerDraft) {
        // 走草稿自己的取消逻辑：同时作废在途的模型 / 技能请求
        cancelRouterDraft()
        return
      }
      if (subagentDraft) {
        cancelSubagentDraft()
        return
      }
      if (triggerDraft) {
        setTriggerDraft(null)
        return
      }
      requestClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // cancelRouterDraft / cancelSubagentDraft 只依赖稳定的 setter 与 ref，无需列入依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modalMode, closeProviderModal, routerDraft, subagentDraft, triggerDraft, requestClose])

  // Alt+F4 / 任务栏关闭等系统路径：仍有未保存草稿时交给 Chromium 弹出离开确认
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (allowCloseRef.current || !hasOpenDraft) return
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [hasOpenDraft])

  useEffect(() => {
    rememberSettingsTab(settingsTab)
  }, [settingsTab])

  // 切页签回到顶部：<main> 是所有页签共用的滚动容器
  useEffect(() => {
    const el = mainRef.current
    if (!el || typeof el.scrollTo !== 'function') return
    el.scrollTo({ top: 0, left: 0 })
  }, [settingsTab])

  const handleSetThemeMode = async (themeMode: ThemeMode) => {
    setAppearance((prev) => ({
      ...prev,
      themeMode,
      effectiveTheme: themeMode === 'system' ? (prev.systemDark ? 'dark' : 'light') : themeMode,
    }))
    try {
      const updated = await rpc.invoke<AppearanceState>('shell.setAppearance', { themeMode })
      if (updated) setAppearance((prev) => ({ ...prev, ...updated }))
      appearanceNotice.clear()
    } catch (err) {
      appearanceNotice.showError(
        l('切换主题失败：{msg}', 'Failed to switch theme: {msg}', { msg: toErrorText(err) })
      )
    }
  }

  const handleSetLocale = async (nextLocale: LocaleMode) => {
    setAppearance((prev) => ({
      ...prev,
      locale: nextLocale,
      effectiveLocale: resolveEffectiveLocale(nextLocale, prev.systemLocale),
    }))
    try {
      const updated = await rpc.invoke<AppearanceState>('shell.setAppearance', { locale: nextLocale })
      if (updated) setAppearance((prev) => ({ ...prev, ...updated }))
      appearanceNotice.clear()
    } catch (err) {
      appearanceNotice.showError(
        l('切换语言失败：{msg}', 'Failed to switch language: {msg}', { msg: toErrorText(err) })
      )
    }
  }

  // 字号滑块：本地立即生效，写库防抖 250ms，且只采纳最后一次请求的响应
  const persistFontSize = useDebouncedCallback((clamped: number) => {
    const seq = ++fontSeqRef.current
    void rpc
      .invoke<AppearanceState>('shell.setAppearance', { fontSize: clamped })
      .then((updated) => {
        if (seq !== fontSeqRef.current) return
        if (updated) {
          setAppearance((prev) => ({ ...prev, ...updated }))
          applyFontVarsLocally(updated.fontSize)
        }
        appearanceNotice.clear()
      })
      .catch((err) => {
        if (seq !== fontSeqRef.current) return
        appearanceNotice.showError(
          l('保存字号失败：{msg}', 'Failed to save font size: {msg}', { msg: toErrorText(err) })
        )
      })
  }, 250)

  const handleSetFontSize = (fontSize: number) => {
    const clamped = Math.min(APPEARANCE_FONT_SIZE_MAX, Math.max(APPEARANCE_FONT_SIZE_MIN, Math.round(fontSize)))
    setAppearance((prev) => ({ ...prev, fontSize: clamped }))
    applyFontVarsLocally(clamped)
    persistFontSize(clamped)
  }

  /** 只改开关时复用列表快照，保留宿主已存的 Key（不传 apiKey 即沿用旧值）。 */
  const buildProviderTogglePayload = (
    p: LlmProviderConfig,
    enabled: boolean
  ): Omit<LlmProviderConfig, 'hasApiKey'> => ({
    id: p.id,
    provider: p.provider,
    api: p.api,
    label: p.label,
    baseUrl: p.baseUrl,
    model: p.model,
    models: p.models,
    enabled,
  })

  const handleToggleLlmEnabled = async (p: LlmProviderConfig, enabled: boolean) => {
    if (togglingProviderId) return
    const run = async () => {
      setTogglingProviderId(p.id)
      try {
        await rpc.invoke('llm.upsertProvider', buildProviderTogglePayload(p, enabled))
        providerNotice.showSuccess(
          enabled
            ? l('已开启提供商「{label}」', 'Enabled provider "{label}"', { label: p.label })
            : l('已关闭提供商「{label}」', 'Disabled provider "{label}"', { label: p.label })
        )
      } catch (err) {
        providerNotice.showError(
          l('更新提供商状态失败：{msg}', 'Failed to update provider status: {msg}', {
            msg: toErrorText(err),
          })
        )
      } finally {
        setTogglingProviderId(null)
        await refreshMeta()
      }
    }
    // 关闭当前生效的提供商会触发宿主自动切换到别的提供商，先让用户知情
    if (!enabled && p.id === activeProviderId) {
      requestConfirm({
        title: l('关闭当前生效的提供商「{label}」？', 'Disable the active provider "{label}"?', {
          label: p.label,
        }),
        description: l(
          '关闭后宿主会自动切换到其他已启用的提供商，后续会话使用的模型可能随之改变。',
          'Once disabled, the host will switch to another enabled provider, which may change the model used by later sessions.'
        ),
        confirmLabel: l('关闭', 'Disable'),
        danger: true,
        onConfirm: () => run(),
      })
      return
    }
    await run()
  }

  /** 设为当前：必要时先开启（宿主允许把已关闭的提供商设成当前，会出现「已关闭 + 当前启用」的矛盾态）。 */
  const handleSetActiveProvider = async (p: LlmProviderConfig) => {
    if (activatingProviderId) return
    setActivatingProviderId(p.id)
    const needsEnable = p.enabled === false
    try {
      if (needsEnable) {
        try {
          await rpc.invoke('llm.upsertProvider', buildProviderTogglePayload(p, true))
        } catch (err) {
          providerNotice.showError(
            l('启用提供商「{label}」失败：{msg}', 'Failed to enable provider "{label}": {msg}', {
              label: p.label,
              msg: toErrorText(err),
            })
          )
          return
        }
      }
      try {
        await rpc.invoke('llm.setActiveProvider', p.id)
      } catch (err) {
        providerNotice.showError(
          needsEnable
            ? l(
                '提供商「{label}」已开启，但设为当前失败：{msg}',
                'Provider "{label}" was enabled but could not be set active: {msg}',
                { label: p.label, msg: toErrorText(err) }
              )
            : l('设为当前提供商失败：{msg}', 'Failed to set the active provider: {msg}', {
                msg: toErrorText(err),
              })
        )
        return
      }
      providerNotice.showSuccess(
        l('已将「{label}」设为当前提供商', 'Set "{label}" as the active provider', {
          label: p.label,
        })
      )
    } finally {
      setActivatingProviderId(null)
      await refreshMeta()
    }
  }

  // 窗口与翻页：本地乐观更新 + 防抖写库；只采纳最后一次请求的回读结果
  const persistDeckConfig = useDebouncedCallback((partial: Partial<DeckConfig>) => {
    const seq = ++deckSeqRef.current
    void rpc
      .invoke('wm.updateDeckConfig', partial)
      .then(async () => {
        if (seq !== deckSeqRef.current) return
        const merged = await rpc.invoke<MergedDeskConfig>('config.getMerged').catch(() => null)
        if (seq !== deckSeqRef.current) return
        if (merged?.deck) setDeckConfig(merged.deck)
        deckNotice.clear()
      })
      .catch((err) => {
        if (seq !== deckSeqRef.current) return
        deckNotice.showError(
          l('保存窗口与翻页设置失败：{msg}', 'Failed to save window & pager settings: {msg}', {
            msg: toErrorText(err),
          })
        )
      })
  }, 200)

  const handleUpdateDeckConfig = (partial: Partial<DeckConfig>) => {
    setDeckConfig((prev) => (prev ? { ...prev, ...partial } : (partial as DeckConfig)))
    persistDeckConfig(partial)
  }

  const flushSmartOverlayConfig = useDebouncedCallback(() => {
    const batch = pendingSmartOverlayPatchRef.current
    pendingSmartOverlayPatchRef.current = null
    if (!batch) return
    const seq = ++deckSeqRef.current
    void rpc
      .invoke<SmartOverlayConfig>('overlayDrawer.updateConfig', batch)
      .then((next) => {
        if (seq !== deckSeqRef.current) return
        if (next) setSmartOverlayConfig(next)
        deckNotice.clear()
      })
      .catch((err) => {
        if (seq !== deckSeqRef.current) return
        deckNotice.showError(
          l('保存智能叠加设置失败：{msg}', 'Failed to save smart-overlay settings: {msg}', {
            msg: toErrorText(err),
          })
        )
      })
  }, 200)

  const handleUpdateSmartOverlayConfig = (partial: SmartOverlayConfigPatch) => {
    if ('pagerSide' in partial) {
      setSmartOverlayPagerSideOverride(
        partial.pagerSide === 'left' || partial.pagerSide === 'right' ? partial.pagerSide : null
      )
    }
    setSmartOverlayConfig((prev) => ({
      ...prev,
      ...(partial.pagerSide === null
        ? { pagerSide: undefined }
        : partial.pagerSide !== undefined
          ? { pagerSide: partial.pagerSide }
          : {}),
      ...(partial.retractedEdgeMode !== undefined ? { retractedEdgeMode: partial.retractedEdgeMode } : {}),
      ...(partial.drawerWidthRatio !== undefined ? { drawerWidthRatio: partial.drawerWidthRatio } : {}),
      ...(partial.autoRetractOnBlur !== undefined ? { autoRetractOnBlur: partial.autoRetractOnBlur } : {}),
      ...(partial.globalWinArrowPull !== undefined ? { globalWinArrowPull: partial.globalWinArrowPull } : {}),
      ...(partial.drawerDisplayTarget !== undefined ? { drawerDisplayTarget: partial.drawerDisplayTarget } : {}),
      dock: partial.dock ? { ...prev.dock, ...partial.dock } : prev.dock,
      widgets: partial.widgets ? { ...prev.widgets, ...partial.widgets } : prev.widgets,
    }))
    pendingSmartOverlayPatchRef.current = mergeSmartOverlayConfigPatches(
      pendingSmartOverlayPatchRef.current,
      partial
    )
    flushSmartOverlayConfig()
  }

  const handleSwitchLayoutMode = (mode: LayoutMode) => {
    setWmMode(mode)
    void rpc.invoke('wm.setMode', mode).catch((err) => {
      deckNotice.showError(
        l('切换运行模式失败：{msg}', 'Failed to switch mode: {msg}', {
          msg: toErrorText(err),
        })
      )
    })
  }

  const handleSetTaskbarMode = (mode: TaskbarMode) => {
    setTaskbarMode(mode)
    void rpc
      .invoke<TaskbarStatus>('os.setTaskbarMode', mode)
      .then((st) => {
        if (st?.mode) setTaskbarMode(st.mode)
      })
      .catch((err) => {
        deckNotice.showError(
          l('切换任务栏模式失败：{msg}', 'Failed to switch taskbar mode: {msg}', {
            msg: toErrorText(err),
          })
        )
      })
  }

  const handleSetApprovalPolicy = useCallback(
    (policy: AgentApprovalPolicy) => {
      void queueAgentConfigUpdate(() => ({ approvalPolicy: policy }))
        .then(() => policyNotice.showSuccess(l('已保存审批策略', 'Approval policy saved')))
        .catch((err) =>
          policyNotice.showError(
            l('保存审批策略失败：{msg}', 'Failed to save approval policy: {msg}', {
              msg: toErrorText(err),
            })
          )
        )
    },
    [queueAgentConfigUpdate, policyNotice, l]
  )

  const handleToggleMemory = useCallback(
    (enabled: boolean) => {
      void queueAgentConfigUpdate(() => ({ memoryEnabled: enabled }))
        .then(() =>
          policyNotice.showSuccess(l('已保存长期记忆设置', 'Long-term memory setting saved'))
        )
        .catch((err) =>
          policyNotice.showError(
            l('保存长期记忆设置失败：{msg}', 'Failed to save long-term memory setting: {msg}', {
              msg: toErrorText(err),
            })
          )
        )
    },
    [queueAgentConfigUpdate, policyNotice, l]
  )

  const handleToggleToolsEnabled = useCallback(
    (next: boolean) => {
      if (next) {
        handleUpdateToolsPolicy({ enabled: true })
        return
      }
      requestConfirm({
        title: l('关闭全部智能体工具？', 'Turn off all agent tools?'),
        description: l(
          '关闭后智能体无法调用任何工具（桌面、挂件、记忆、路由、插件、外部 MCP），直到重新开启。',
          'The agent will not be able to call any tool (desktop, widgets, memory, routers, plugins, external MCP) until you turn this back on.'
        ),
        confirmLabel: l('关闭全部工具', 'Turn Off All Tools'),
        danger: true,
        onConfirm: () => handleUpdateToolsPolicy({ enabled: false }),
      })
    },
    [handleUpdateToolsPolicy, requestConfirm, l]
  )

  const handleToggleExtMcpEnabled = useCallback(
    (next: boolean) => {
      if (next) {
        void handleUpdateExternalMcp({ enabled: true })
        return
      }
      requestConfirm({
        title: l('关闭外部 HTTP MCP 服务器？', 'Turn off the external HTTP MCP server?'),
        description: l(
          '已连接的外部客户端（Claude Code / Codex / 脚本）会立即断开。',
          'Connected external clients (Claude Code / Codex / scripts) will be disconnected immediately.'
        ),
        confirmLabel: l('关闭', 'Turn Off'),
        danger: true,
        onConfirm: () => handleUpdateExternalMcp({ enabled: false }),
      })
    },
    [handleUpdateExternalMcp, requestConfirm, l]
  )

  const handleToggleExtMcpAuth = useCallback(
    (next: boolean) => {
      if (next) {
        void handleUpdateExternalMcp({ requireAuth: true })
        return
      }
      requestConfirm({
        title: l('取消强制 Bearer Token 鉴权？', 'Drop mandatory Bearer Token auth?'),
        description: l(
          '取消后，任何能访问该端口的客户端都可按「无鉴权默认预设」调用工具，请仅在受信任的网络环境中这样做。',
          'Any client that can reach the port will be able to call tools under the no-auth preset. Only do this on a trusted network.'
        ),
        confirmLabel: l('取消鉴权', 'Drop Auth'),
        danger: true,
        onConfirm: () => handleUpdateExternalMcp({ requireAuth: false }),
      })
    },
    [handleUpdateExternalMcp, requestConfirm, l]
  )

  const commitQuotaDraft = useCallback(
    (providerKey: string, field: 'daily' | 'monthly') => {
      const draft = quotaDrafts[providerKey]?.[field]
      if (draft === undefined) return
      setQuotaDrafts((prev) => {
        const cur = prev[providerKey]
        if (!cur) return prev
        const next = { ...prev }
        const nextEntry = { ...cur }
        delete nextEntry[field]
        if (Object.keys(nextEntry).length > 0) next[providerKey] = nextEntry
        else delete next[providerKey]
        return next
      })
      const raw = draft.trim()
      const parsed = raw === '' ? 0 : Number(raw)
      if (!Number.isInteger(parsed) || parsed < 0) {
        usageNotice.showError(
          l(
            '配额需为不小于 0 的整数，留空表示不限额',
            'Quota must be a whole number ≥ 0; leave blank for unlimited'
          )
        )
        return
      }
      const current = agentConfigRef.current?.quotas?.[providerKey] ?? {}
      const currentValue =
        field === 'daily' ? current.dailyTokenLimit ?? 0 : current.monthlyTokenLimit ?? 0
      if (parsed === currentValue) return
      const patchKey = field === 'daily' ? 'dailyTokenLimit' : 'monthlyTokenLimit'
      void queueAgentConfigUpdate((latest) => {
        const latestQuotas = latest?.quotas ?? {}
        return {
          quotas: {
            ...latestQuotas,
            [providerKey]: {
              ...(latestQuotas[providerKey] ?? {}),
              [patchKey]: parsed || undefined,
            },
          },
        }
      })
        .then(() => {
          usageNotice.showSuccess(l('已保存配额', 'Quota saved'))
          void refreshUsage()
        })
        .catch((err) =>
          usageNotice.showError(
            l('保存配额失败：{msg}', 'Failed to save quota: {msg}', { msg: toErrorText(err) })
          )
        )
    },
    [quotaDrafts, queueAgentConfigUpdate, usageNotice, l, refreshUsage]
  )

  const handleResetUsage = useCallback(() => {
    requestConfirm({
      title: l('重置全部用量统计？', 'Reset all usage stats?'),
      description: l(
        '将清空全部会话与提供商的累计用量统计，操作无法撤销。',
        'This clears accumulated usage for all sessions and providers. It cannot be undone.'
      ),
      confirmLabel: l('重置统计', 'Reset Stats'),
      danger: true,
      onConfirm: async () => {
        setResettingUsage(true)
        try {
          const snap = await rpc.invoke<UsageOverviewSnapshot>('agent.resetUsage', 'all')
          if (snap) {
            lastUsageOverviewCache = snap
            setUsageOverview(snap)
          }
          usageNotice.showSuccess(l('已重置用量统计', 'Usage stats reset'))
        } catch (err) {
          usageNotice.showError(
            l('重置用量统计失败：{msg}', 'Failed to reset usage stats: {msg}', {
              msg: toErrorText(err),
            })
          )
        } finally {
          setResettingUsage(false)
        }
      },
    })
  }, [requestConfirm, l, rpc, usageNotice])

  const handleSaveProvider = async (activate = true) => {
    if (!providerDraft || savingProvider) return
    const rawId = normalizeDraftId(providerDraft.id)
    const id = rawId || `custom-${Date.now().toString(36)}`
    const label = providerDraft.label.trim() || id
    const baseUrl = providerDraft.baseUrl.trim()
    const modelsList =
      providerDraft.models.length > 0
        ? providerDraft.models
        : providerDraft.model.trim()
          ? [{ id: providerDraft.model.trim(), label: providerDraft.model.trim() }]
          : []
    const model = providerDraft.model.trim() || modelsList[0]?.id || ''
    if (!baseUrl || !model) {
      providerModalNotice.showError(
        l(
          '请填写 Base URL 并至少配置一个模型 ID',
          'Please enter a Base URL and configure at least one model ID'
        )
      )
      return
    }
    if (activate && providerDraft.enabled === false) {
      providerModalNotice.showError(
        l(
          '已关闭「启用」开关，无法设为当前提供商；请先开启，或改用「仅保存」。',
          'The "Enabled" switch is off, so this provider cannot be set active. Turn it on first, or use "Save Only".'
        )
      )
      return
    }
    const normalizedModels = modelsList.some((m) => m.id === model)
      ? modelsList
      : [{ id: model, label: model }, ...modelsList]
    const payload: Omit<LlmProviderConfig, 'hasApiKey'> = {
      id,
      provider: providerDraft.provider,
      api: providerDraft.api,
      label,
      baseUrl,
      model,
      models: normalizedModels,
      // 沿用表单里的开关值：编辑一个已关闭的提供商时「仅保存」不能把它悄悄打开
      enabled: providerDraft.enabled,
      ...(providerDraft.apiKey.trim() ? { apiKey: providerDraft.apiKey.trim() } : {}),
    }
    const runSave = async () => {
      setSavingProvider(true)
      try {
        await rpc.invoke('llm.upsertProvider', payload)
        if (activate) {
          try {
            await rpc.invoke('llm.setActiveProvider', payload.id)
          } catch (err) {
            // 半成品：已保存但没设成当前 —— 明确提示并保留弹窗，列表里可重试「设为当前」
            providerModalNotice.showError(
              l(
                '提供商「{label}」已保存，但设为当前失败：{msg}。可在列表里重试「设为当前」。',
                'Provider "{label}" was saved but could not be set active: {msg}. Retry "Set Active" in the list.',
                { label, msg: toErrorText(err) }
              )
            )
            await refreshMeta()
            return
          }
        }
        providerNotice.showSuccess(
          activate
            ? l('已保存并启用提供商「{label}」', 'Saved and enabled provider "{label}"', { label })
            : l('已保存提供商「{label}」', 'Saved provider "{label}"', { label })
        )
        resetProviderModalState()
        await refreshMeta()
      } catch (err) {
        providerModalNotice.showError(
          l('保存提供商失败：{msg}', 'Failed to save provider: {msg}', { msg: toErrorText(err) })
        )
      } finally {
        setSavingProvider(false)
      }
    }
    // 新建时与已有提供商重名（预设默认 ID 就是 deepseek / openai 这类固定值）→ 先确认再覆盖
    const existing = providerDraft.isNew ? providers.find((p) => p.id === id) : undefined
    if (existing) {
      requestConfirm({
        title: l('覆盖已有提供商「{label}」？', 'Overwrite existing provider "{label}"?', {
          label: existing.label,
        }),
        description: l(
          '已存在同 ID（{id}）的提供商，继续保存会覆盖它的配置。',
          'A provider with the same ID ({id}) already exists. Saving will overwrite its configuration.',
          { id }
        ),
        confirmLabel: l('覆盖并保存', 'Overwrite & Save'),
        danger: true,
        onConfirm: () => runSave(),
      })
      return
    }
    await runSave()
  }

  const applyPresetToDraft = (presetId: string) => {
    const preset = THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === presetId)
    if (!preset) return
    const next = buildPresetProviderDraft(preset)
    // 换预设等于重置表单：作废在途的模型发现请求，避免旧响应覆盖新表单
    discoverSeqRef.current += 1
    setDiscoveringModels(false)
    setSelectedPresetId(presetId)
    setDiscoverMsg(null)
    setDiscoveredIds(preset.models.map((m) => ({ ...m })))
    setManualModelInput('')
    setProviderDraft(next)
    providerModalNotice.clear()
    commitProviderModalSnapshot(next, modalStateRef.current.acp)
  }

  /** 换预设会丢弃已填内容（Key / 模型勾选），dirty 时先确认。 */
  const handleSelectPreset = (presetId: string) => {
    if (presetId === selectedPresetId) return
    if (isProviderModalDirty()) {
      confirmDiscardProviderModal(() => applyPresetToDraft(presetId))
      return
    }
    applyPresetToDraft(presetId)
  }

  /** 弹窗内三段切换：预设 / 自定义 API 会重建提供商草稿，ACP 段保留已有 ACP 草稿。 */
  const switchProviderModalMode = (next: ProviderModalMode) => {
    const cur = modalStateRef.current
    if (cur.mode === null || cur.mode === next) return
    const apply = () => {
      const latest = modalStateRef.current
      // 切换模式会作废在途的模型发现请求，并复位 loading / 提示
      discoverSeqRef.current += 1
      setDiscoveringModels(false)
      setDiscoverMsg(null)
      setManualModelInput('')
      setAcpSubmitAttempted(false)
      providerModalNotice.clear()
      if (next === 'preset') {
        const preset =
          THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === selectedPresetId) ??
          THIRD_PARTY_PROVIDER_PRESETS[0]
        const nextProvider = buildPresetProviderDraft(preset)
        setSelectedPresetId(preset.id)
        setDiscoveredIds(preset.models.map((m) => ({ ...m })))
        setProviderDraft(nextProvider)
        setModalMode('preset')
        commitProviderModalSnapshot(nextProvider, latest.acp)
        return
      }
      if (next === 'custom-api') {
        const nextProvider: ProviderDraftState = {
          id: `custom-${Date.now().toString(36).slice(-4)}`,
          provider: 'custom',
          api: 'openai-completions',
          label: '',
          baseUrl: '',
          model: '',
          models: [],
          apiKey: '',
          enabled: true,
          isNew: true,
        }
        setDiscoveredIds([])
        setProviderDraft(nextProvider)
        setModalMode('custom-api')
        commitProviderModalSnapshot(nextProvider, latest.acp)
        return
      }
      const nextAcp = latest.acp ?? buildNewAcpDraft()
      setAcpDraft(nextAcp)
      setModalMode('acp')
      commitProviderModalSnapshot(latest.provider, nextAcp)
    }
    if (isProviderModalDirty()) {
      confirmDiscardProviderModal(apply)
      return
    }
    apply()
  }

  const openAddProviderModal = () => {
    const preset = THIRD_PARTY_PROVIDER_PRESETS[0]
    const nextProvider = buildPresetProviderDraft(preset)
    const nextAcp = buildNewAcpDraft()
    discoverSeqRef.current += 1
    setDiscoveringModels(false)
    providerNotice.clear()
    providerModalNotice.clear()
    setDiscoverMsg(null)
    setManualModelInput('')
    setShowApiKey(false)
    setAcpSubmitAttempted(false)
    setSelectedPresetId(preset.id)
    setDiscoveredIds(preset.models.map((m) => ({ ...m })))
    setProviderDraft(nextProvider)
    setAcpDraft(nextAcp)
    setModalMode('preset')
    commitProviderModalSnapshot(nextProvider, nextAcp)
  }

  const openEditProviderModal = (p: LlmProviderConfig) => {
    const existingModels =
      p.models && p.models.length > 0
        ? p.models.map((m) => ({ ...m }))
        : p.model
          ? [{ id: p.model, label: p.model }]
          : []
    const next: ProviderDraftState = {
      id: p.id,
      provider: p.provider,
      api: p.api ?? 'openai-completions',
      label: p.label,
      baseUrl: p.baseUrl,
      model: p.model,
      models: existingModels,
      apiKey: '',
      // 编辑入口必须带上当前开关状态，否则「仅保存」会把已关闭的提供商重新打开
      enabled: p.enabled !== false,
      isNew: false,
    }
    discoverSeqRef.current += 1
    setDiscoveringModels(false)
    providerModalNotice.clear()
    setDiscoverMsg(null)
    setManualModelInput('')
    setShowApiKey(false)
    setAcpSubmitAttempted(false)
    setDiscoveredIds(existingModels.map((m) => ({ ...m })))
    setProviderDraft(next)
    setAcpDraft(null)
    setModalMode('custom-api')
    commitProviderModalSnapshot(next, null)
  }

  const openEditAcpModal = (id: string, cfg: AgentExternalRuntimeConfig) => {
    const next: AcpDraftState = {
      id,
      protocol: cfg.protocol,
      label: cfg.label ?? '',
      command: cfg.command ?? '',
      argsText: (cfg.args ?? []).join(' '),
      cwd: cfg.cwd ?? '',
      envText: Object.entries(cfg.env ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join('\n'),
      enabled: cfg.enabled,
      isNew: false,
    }
    // 命令 / 参数即将被改动：上一次的「连接成功」不再可信
    clearAcpTestResult(id)
    discoverSeqRef.current += 1
    setDiscoveringModels(false)
    providerModalNotice.clear()
    setDiscoverMsg(null)
    setManualModelInput('')
    setShowApiKey(false)
    setAcpSubmitAttempted(false)
    setProviderDraft(null)
    setAcpDraft(next)
    setModalMode('acp')
    commitProviderModalSnapshot(null, next)
  }

  const handleDiscoverModels = async () => {
    if (!providerDraft || discoveringModels) return
    const baseUrl = providerDraft.baseUrl.trim()
    if (!baseUrl) {
      setDiscoverMsg({ text: l('请先填写 Base URL', 'Please enter a Base URL first'), isError: true })
      return
    }
    // 序号保护：换预设 / 切模式 / 关弹窗都会作废本次请求，响应回来先比对序号
    const seq = ++discoverSeqRef.current
    setDiscoveringModels(true)
    setDiscoverMsg(null)
    try {
      const res = await rpc.invoke<ProviderModelsResponse>('llm.discoverModels', {
        api: providerDraft.api,
        baseUrl,
        ...(providerDraft.apiKey.trim() ? { apiKey: providerDraft.apiKey.trim() } : {}),
        providerId: providerDraft.id,
      })
      if (seq !== discoverSeqRef.current) return
      if (res && res.models.length > 0) {
        setDiscoveredIds(res.models)
        // 条件判断放在函数式更新里：等待期间表单可能已被用户改动
        setProviderDraft((prev) =>
          prev && prev.models.length === 0
            ? {
                ...prev,
                models: res.models.slice(0, 6),
                model: prev.model || res.models[0].id,
              }
            : prev
        )
        setDiscoverMsg({
          text:
            res.source === 'endpoint'
              ? l(
                  `已从接口获取到 ${res.models.length} 个模型，点击下方标签勾选加入`,
                  `Fetched ${res.models.length} models from endpoint. Click chips below to select.`
                )
              : l(
                  `${res.error ? `拉取失败（${res.error}），` : ''}已显示目录中 ${res.models.length} 个模型`,
                  `${res.error ? `Fetch failed (${res.error}); ` : ''}showing ${res.models.length} catalog models`
                ),
          isError: Boolean(res.error),
        })
      } else {
        setDiscoverMsg({
          text:
            res?.error ||
            l('未获取到模型，可手动输入 Model ID 添加', 'No models returned. You can add a Model ID manually.'),
          isError: true,
        })
      }
    } catch (err) {
      if (seq !== discoverSeqRef.current) return
      setDiscoverMsg({
        text: l(`获取失败：${toErrorText(err)}`, `Fetch failed: ${toErrorText(err)}`),
        isError: true,
      })
    } finally {
      // 被作废的请求不要复位 loading：后发起的请求仍在进行中
      if (seq === discoverSeqRef.current) setDiscoveringModels(false)
    }
  }

  const toggleModelInDraft = (item: LlmModelDescriptor) => {
    setProviderDraft((prev) => {
      if (!prev) return prev
      const exists = prev.models.some((m) => m.id === item.id)
      const nextModels = exists
        ? prev.models.filter((m) => m.id !== item.id)
        : [...prev.models, item]
      const nextDefault =
        exists && prev.model === item.id ? nextModels[0]?.id ?? '' : prev.model || item.id
      return { ...prev, models: nextModels, model: nextDefault }
    })
  }

  const handleAddManualModel = () => {
    const id = manualModelInput.trim()
    if (!id || !providerDraft) return
    if (providerDraft.models.some((m) => m.id === id)) {
      // 重复添加不再静默无反馈；保留输入内容方便用户改
      providerModalNotice.showWarning(
        l('模型「{id}」已在列表中，未重复添加。', 'Model "{id}" is already in the list; it was not added again.', {
          id,
        })
      )
      return
    }
    setManualModelInput('')
    setProviderDraft((prev) =>
      prev ? { ...prev, models: [...prev.models, { id, label: id }], model: prev.model || id } : prev
    )
  }

  const loadModelsForSearchBinding = useCallback(
    async (
      binding: AgentRoleBinding,
      refresh = false,
      silent = false
    ): Promise<ProviderModelsResponse | null> => {
      const cacheKey = makeModelsCacheKey(binding.providerKind, binding.providerId, binding.modelId)
      const baseKey = makeModelsCacheKey(binding.providerKind, binding.providerId)
      if (!refresh) {
        const cached =
          providerModelsCache.get(cacheKey) ?? providerModelsCache.get(baseKey)
        if (cached && cached.models.length > 0) {
          setSearchAgentModels(cached)
          if (providerModelsCache.has(cacheKey)) {
            return cached
          }
        }
      }
      const seq = ++searchModelsSeqRef.current
      if (!silent) setLoadingSearchModels(true)
      try {
        const res = await rpc.invoke<ProviderModelsResponse>(
          'agent.listModelsForProvider',
          binding.providerKind,
          binding.providerId,
          {
            ...(refresh ? { refresh: true } : {}),
            ...(binding.modelId ? { modelId: binding.modelId } : {}),
          }
        )
        if (seq !== searchModelsSeqRef.current) return null
        const finalRes = res ?? { models: [], source: 'catalog' as const }
        if (finalRes.models.length > 0) {
          providerModelsCache.set(cacheKey, finalRes)
          providerModelsCache.set(baseKey, finalRes)
        }
        setSearchAgentModels(finalRes)
        return finalRes
      } catch (err) {
        if (seq !== searchModelsSeqRef.current) return null
        const fallback: ProviderModelsResponse = {
          models: [],
          source: 'catalog',
          error: err instanceof Error ? err.message : String(err),
        }
        setSearchAgentModels(fallback)
        return fallback
      } finally {
        if (!silent && seq === searchModelsSeqRef.current) setLoadingSearchModels(false)
      }
    },
    [rpc]
  )

  const loadModelsForRouterDraft = useCallback(
    async (
      encoded: string,
      modelId?: string,
      refresh = false,
      silent = false
    ): Promise<ProviderModelsResponse | null> => {
      if (!encoded) {
        routerDraftModelsSeqRef.current += 1
        setRouterDraftModels(null)
        return null
      }
      const sep = encoded.indexOf(':')
      if (sep <= 0) return null
      const kind = encoded.slice(0, sep) as 'llm' | 'acp'
      const id = encoded.slice(sep + 1)
      const cacheKey = makeModelsCacheKey(kind, id, modelId)
      const baseKey = makeModelsCacheKey(kind, id)
      if (!refresh) {
        const cached =
          providerModelsCache.get(cacheKey) ?? providerModelsCache.get(baseKey)
        if (cached && cached.models.length > 0) {
          setRouterDraftModels(cached)
          if (providerModelsCache.has(cacheKey)) return cached
        }
      }
      const seq = ++routerDraftModelsSeqRef.current
      if (!silent) setLoadingRouterDraftModels(true)
      try {
        const res = await rpc.invoke<ProviderModelsResponse>(
          'agent.listModelsForProvider',
          kind,
          id,
          {
            ...(refresh ? { refresh: true } : {}),
            ...(modelId ? { modelId } : {}),
          }
        )
        if (seq !== routerDraftModelsSeqRef.current) return null
        const finalRes = res ?? { models: [], source: 'catalog' as const }
        if (finalRes.models.length > 0) {
          providerModelsCache.set(cacheKey, finalRes)
          providerModelsCache.set(baseKey, finalRes)
        }
        setRouterDraftModels(finalRes)
        return finalRes
      } catch (err) {
        if (seq !== routerDraftModelsSeqRef.current) return null
        const fallback: ProviderModelsResponse = {
          models: [],
          source: 'catalog',
          error: err instanceof Error ? err.message : String(err),
        }
        setRouterDraftModels(fallback)
        return fallback
      } finally {
        if (!silent && seq === routerDraftModelsSeqRef.current) setLoadingRouterDraftModels(false)
      }
    },
    [rpc]
  )

  const loadModelsForSubagentDraft = useCallback(
    async (
      encoded: string,
      modelId?: string,
      refresh = false,
      silent = false
    ): Promise<ProviderModelsResponse | null> => {
      if (!encoded) {
        subagentDraftModelsSeqRef.current += 1
        setSubagentDraftModels(null)
        return null
      }
      const sep = encoded.indexOf(':')
      if (sep <= 0) return null
      const kind = encoded.slice(0, sep) as 'llm' | 'acp'
      const id = encoded.slice(sep + 1)
      const cacheKey = makeModelsCacheKey(kind, id, modelId)
      const baseKey = makeModelsCacheKey(kind, id)
      if (!refresh) {
        const cached =
          providerModelsCache.get(cacheKey) ?? providerModelsCache.get(baseKey)
        if (cached && cached.models.length > 0) {
          setSubagentDraftModels(cached)
          if (providerModelsCache.has(cacheKey)) return cached
        }
      }
      const seq = ++subagentDraftModelsSeqRef.current
      if (!silent) setLoadingSubagentDraftModels(true)
      try {
        const res = await rpc.invoke<ProviderModelsResponse>(
          'agent.listModelsForProvider',
          kind,
          id,
          {
            ...(refresh ? { refresh: true } : {}),
            ...(modelId ? { modelId } : {}),
          }
        )
        if (seq !== subagentDraftModelsSeqRef.current) return null
        const finalRes = res ?? { models: [], source: 'catalog' as const }
        if (finalRes.models.length > 0) {
          providerModelsCache.set(cacheKey, finalRes)
          providerModelsCache.set(baseKey, finalRes)
        }
        setSubagentDraftModels(finalRes)
        return finalRes
      } catch (err) {
        if (seq !== subagentDraftModelsSeqRef.current) return null
        const fallback: ProviderModelsResponse = {
          models: [],
          source: 'catalog',
          error: err instanceof Error ? err.message : String(err),
        }
        setSubagentDraftModels(fallback)
        return fallback
      } finally {
        if (!silent && seq === subagentDraftModelsSeqRef.current) {
          setLoadingSubagentDraftModels(false)
        }
      }
    },
    [rpc]
  )

  const subagentsList: SubagentProfile[] = agentConfig?.agents?.subagents ?? []

  /** 已有未保存草稿时先二次确认，避免打开另一个编辑目标时静默覆盖。 */
  const confirmDiscardDraft = (what: string, onDiscard: () => void) => {
    requestConfirm({
      title: l('放弃未保存的编辑？', 'Discard unsaved edits?'),
      description: l(
        '{what}里还有尚未保存的修改，继续操作会丢弃这些内容。',
        'There are unsaved changes in {what}. Continuing will discard them.',
        { what }
      ),
      confirmLabel: l('放弃并继续', 'Discard & Continue'),
      danger: true,
      onConfirm: onDiscard,
    })
  }

  const applySubagentDraft = (next: SubagentDraftState, silent: boolean) => {
    // 作废上一次草稿遗留的在途模型请求，并复位 loading（被作废的请求不会再来复位）
    subagentDraftModelsSeqRef.current += 1
    setLoadingSubagentDraftModels(false)
    setSubagentDraft(next)
    if (next.providerEncoded) {
      void loadModelsForSubagentDraft(next.providerEncoded, next.modelId, false, silent)
    } else {
      setSubagentDraftModels(null)
    }
  }

  const openSubagentDraft = (next: SubagentDraftState, silent: boolean) => {
    if (subagentDraft) {
      // 已经在编辑同一个子智能体：不要用列表快照覆盖未保存的修改
      if (next.id !== undefined && subagentDraft.id === next.id) return
      confirmDiscardDraft(l('子智能体表单', 'the subagent form'), () =>
        applySubagentDraft(next, silent)
      )
      return
    }
    applySubagentDraft(next, silent)
  }

  const cancelSubagentDraft = () => {
    subagentDraftModelsSeqRef.current += 1
    setLoadingSubagentDraftModels(false)
    setSubagentDraft(null)
    setSubagentDraftModels(null)
  }

  const handleSaveSubagentDraft = async () => {
    if (!subagentDraft || savingSubagent) return
    const name = subagentDraft.name.trim()
    const sep = subagentDraft.providerEncoded.indexOf(':')
    const providerId = sep > 0 ? subagentDraft.providerEncoded.slice(sep + 1).trim() : ''
    if (!name || !providerId) {
      subagentNotice.showError(
        l('请填写子智能体名称并选择提供商', 'Please enter a subagent name and pick a provider')
      )
      return
    }
    const kind = subagentDraft.providerEncoded.slice(0, sep) as 'llm' | 'acp'
    const id =
      subagentDraft.id ||
      `sub-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
    const subResolvedForSave = resolveReasoningForModel(
      subagentDraftModels,
      subagentDraft.modelId
    )
    const nextSubEffort =
      subagentDraftModels === null
        ? subagentDraft.reasoningEffort || 'default'
        : subResolvedForSave.options.length > 0
          ? subResolvedForSave.options.some((o) => o.id === subagentDraft.reasoningEffort)
            ? subagentDraft.reasoningEffort
            : 'default'
          : undefined
    const nextItem: SubagentProfile = {
      id,
      name,
      description: subagentDraft.description.trim(),
      providerKind: kind,
      providerId,
      modelId: subagentDraft.modelId.trim() || (kind === 'acp' ? 'default' : ''),
      ...(nextSubEffort !== undefined ? { reasoningEffort: nextSubEffort } : {}),
      enabled: subagentDraft.enabled,
    }
    setSavingSubagent(true)
    try {
      // 列表在队列里基于最新配置计算，避免连续保存互相覆盖
      await queueAgentConfigUpdate((latest) => {
        const curList = latest?.agents?.subagents ?? []
        const exists = curList.some((s) => s.id === id)
        const nextList = exists
          ? curList.map((s) => (s.id === id ? nextItem : s))
          : [...curList, nextItem]
        return { agents: { subagents: nextList } }
      })
      cancelSubagentDraft()
      subagentNotice.showSuccess(l('已保存子智能体配置', 'Saved subagent profile'))
    } catch (err) {
      // 失败时保留表单内容，方便改完重试
      subagentNotice.showError(
        l('保存子智能体失败：{msg}', 'Failed to save subagent: {msg}', { msg: toErrorText(err) })
      )
    } finally {
      setSavingSubagent(false)
    }
  }

  const handleToggleSubagent = async (id: string, enabled: boolean) => {
    if (togglingSubagentId) return
    setTogglingSubagentId(id)
    try {
      await queueAgentConfigUpdate((latest) => ({
        agents: {
          subagents: (latest?.agents?.subagents ?? []).map((s) =>
            s.id === id ? { ...s, enabled } : s
          ),
        },
      }))
      // 行开关即时写库后同步已打开的草稿，避免保存表单把开关改回旧值
      setSubagentDraft((d) => (d && d.id === id ? { ...d, enabled } : d))
      subagentNotice.showSuccess(
        enabled
          ? l('已启用子智能体', 'Subagent enabled')
          : l('已停用子智能体', 'Subagent disabled')
      )
    } catch (err) {
      subagentNotice.showError(
        l('更新子智能体状态失败：{msg}', 'Failed to update subagent status: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setTogglingSubagentId(null)
    }
  }

  const handleDeleteSubagent = (sub: SubagentProfile) => {
    requestConfirm({
      title: l('删除子智能体「{name}」？', 'Delete subagent "{name}"?', { name: sub.name }),
      description: l(
        '删除后无法撤销；路由 Agent 将无法再创建该子智能体（已存在的子会话不受影响）。',
        'This cannot be undone. Router Agents will no longer be able to create this subagent (existing child sessions are unaffected).'
      ),
      confirmLabel: l('删除', 'Delete'),
      danger: true,
      onConfirm: async () => {
        setDeletingSubagentId(sub.id)
        try {
          await queueAgentConfigUpdate((latest) => ({
            agents: {
              subagents: (latest?.agents?.subagents ?? []).filter((s) => s.id !== sub.id),
            },
          }))
          if (subagentDraft?.id === sub.id) cancelSubagentDraft()
          subagentNotice.showSuccess(l('已删除子智能体', 'Deleted subagent profile'))
        } catch (err) {
          subagentNotice.showError(
            l('删除子智能体失败：{msg}', 'Failed to delete subagent: {msg}', {
              msg: toErrorText(err),
            })
          )
        } finally {
          setDeletingSubagentId(null)
        }
      },
    })
  }

  const searchAgentBinding = agentConfig?.agents?.searchAgent ?? null
  const activeSettingsBindingsRef = useRef<{
    search: AgentRoleBinding | null
    routerRuntime: string
    subagentProvider: string
  }>({ search: null, routerRuntime: '', subagentProvider: '' })
  activeSettingsBindingsRef.current = {
    search: searchAgentBinding,
    routerRuntime: routerDraft?.providerEncoded ?? '',
    subagentProvider: subagentDraft?.providerEncoded ?? '',
  }

  useEffect(() => {
    return rpc.on<{
      providerKind: 'llm' | 'acp'
      providerId: string
      data: ProviderModelsResponse
    }>('agent:provider-discovery-updated', (ev) => {
      if (!ev?.providerId || !ev.data) return
      const prefix = `${ev.providerKind}:${ev.providerId}:`
      for (const key of Array.from(providerModelsCache.keys())) {
        if (key.startsWith(prefix)) providerModelsCache.delete(key)
      }
      providerModelsCache.set(makeModelsCacheKey(ev.providerKind, ev.providerId), ev.data)
      const encoded = `${ev.providerKind}:${ev.providerId}`
      const bindings = activeSettingsBindingsRef.current
      if (
        bindings.search &&
        bindings.search.providerKind === ev.providerKind &&
        bindings.search.providerId === ev.providerId
      ) {
        setSearchAgentModels(ev.data)
      }
      if (bindings.routerRuntime === encoded) {
        setRouterDraftModels(ev.data)
      }
      if (bindings.subagentProvider === encoded) {
        setSubagentDraftModels(ev.data)
      }
    })
  }, [rpc])

  useEffect(() => {
    if (
      settingsTab !== 'agents' ||
      searchAgentBinding?.routerId !== '' ||
      !searchAgentBinding?.providerId
    ) {
      return
    }
    const key = makeModelsCacheKey(
      searchAgentBinding.providerKind,
      searchAgentBinding.providerId,
      searchAgentBinding.modelId
    )
    const cached = providerModelsCache.get(key)
    if (cached) {
      setSearchAgentModels(cached)
      lastLoadedSearchBindingKeyRef.current = key
      return
    }
    if (lastLoadedSearchBindingKeyRef.current === key) return
    lastLoadedSearchBindingKeyRef.current = key
    void loadModelsForSearchBinding(searchAgentBinding, false, Boolean(searchAgentBinding.modelId))
  }, [
    settingsTab,
    searchAgentBinding?.routerId,
    searchAgentBinding?.providerKind,
    searchAgentBinding?.providerId,
    searchAgentBinding?.modelId,
    loadModelsForSearchBinding,
  ])

  const handleChangeSearchProvider = async (encoded: string) => {
    if (savingSearchBinding) return
    const keepRouterId =
      searchAgentBinding?.routerId !== undefined
        ? { routerId: searchAgentBinding.routerId }
        : {}
    // 立刻作废上一个提供商的在途请求并清空列表：否则写库期间下拉里还挂着旧提供商的模型
    searchModelsSeqRef.current += 1
    setLoadingSearchModels(false)
    setSearchAgentModels(null)
    setSavingSearchBinding(true)
    try {
      if (!encoded) {
        lastLoadedSearchBindingKeyRef.current = null
        await queueAgentConfigUpdate(() => ({ agents: { searchAgent: undefined } }))
        searchAgentNotice.showSuccess(l('已清除搜索智能体绑定', 'Cleared search agent binding'))
        return
      }
      const sep = encoded.indexOf(':')
      if (sep <= 0) return
      const kind = encoded.slice(0, sep) as 'llm' | 'acp'
      const id = encoded.slice(sep + 1)
      const fallbackModel =
        kind === 'llm' ? providers.find((p) => p.id === id)?.model ?? '' : 'default'
      const nextBinding: AgentRoleBinding = {
        providerKind: kind,
        providerId: id,
        modelId: fallbackModel,
        reasoningEffort: 'default',
        ...keepRouterId,
      }
      lastLoadedSearchBindingKeyRef.current = makeModelsCacheKey(
        nextBinding.providerKind,
        nextBinding.providerId,
        nextBinding.modelId
      )
      await queueAgentConfigUpdate(() => ({ agents: { searchAgent: nextBinding } }))
      searchAgentNotice.showSuccess(l('已保存搜索智能体配置', 'Saved search agent config'))

      const res = await loadModelsForSearchBinding(nextBinding, false)
      if (res === null) return
      const resolvedModel =
        res.models.length > 0
          ? res.models.some((m) => m.id === fallbackModel)
            ? fallbackModel
            : res.currentModel && res.models.some((m) => m.id === res.currentModel)
              ? res.currentModel
              : res.models[0].id
          : fallbackModel
      if (resolvedModel !== fallbackModel) {
        const finalBinding: AgentRoleBinding = { ...nextBinding, modelId: resolvedModel }
        await queueAgentConfigUpdate(() => ({ agents: { searchAgent: finalBinding } }))
        lastLoadedSearchBindingKeyRef.current = makeModelsCacheKey(
          finalBinding.providerKind,
          finalBinding.providerId,
          finalBinding.modelId
        )
        void loadModelsForSearchBinding(finalBinding, false, true)
        searchAgentNotice.showSuccess(l('已保存搜索智能体配置', 'Saved search agent config'))
      }
    } catch (err) {
      searchAgentNotice.showError(
        l('保存搜索智能体配置失败：{msg}', 'Failed to save search agent config: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setSavingSearchBinding(false)
    }
  }

  const handleChangeSearchModel = async (modelId: string) => {
    if (!searchAgentBinding || savingSearchBinding) return
    const finalBinding: AgentRoleBinding = { ...searchAgentBinding, modelId }
    setSavingSearchBinding(true)
    try {
      await queueAgentConfigUpdate(() => ({ agents: { searchAgent: finalBinding } }))
      lastLoadedSearchBindingKeyRef.current = `${finalBinding.providerKind}:${finalBinding.providerId}:${finalBinding.modelId}`
      searchAgentNotice.showSuccess(l('已保存搜索智能体配置', 'Saved search agent config'))
      const res = await loadModelsForSearchBinding(finalBinding, false, true)
      if (res) {
        const curEffort = finalBinding.reasoningEffort ?? 'default'
        const nextEffortOptions = resolveReasoningForModel(res, modelId).options
        if (curEffort !== 'default' && !nextEffortOptions.some((o) => o.id === curEffort)) {
          // 新模型不支持当前思考强度：回落默认，避免保存一个无效组合
          const resetBinding: AgentRoleBinding = { ...finalBinding, reasoningEffort: 'default' }
          await queueAgentConfigUpdate(() => ({ agents: { searchAgent: resetBinding } }))
        }
      }
    } catch (err) {
      searchAgentNotice.showError(
        l('保存搜索智能体模型失败：{msg}', 'Failed to save search agent model: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setSavingSearchBinding(false)
    }
  }

  const handleChangeSearchReasoning = async (reasoningEffort: string) => {
    if (!searchAgentBinding || savingSearchBinding) return
    const finalBinding: AgentRoleBinding = { ...searchAgentBinding, reasoningEffort }
    setSavingSearchBinding(true)
    try {
      await queueAgentConfigUpdate(() => ({ agents: { searchAgent: finalBinding } }))
      searchAgentNotice.showSuccess(l('已保存搜索智能体配置', 'Saved search agent config'))
    } catch (err) {
      searchAgentNotice.showError(
        l('保存思考强度失败：{msg}', 'Failed to save reasoning effort: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setSavingSearchBinding(false)
    }
  }

  const handleChangeSearchRouter = async (routerId: string) => {
    if (savingSearchBinding) return
    const baseBinding: AgentRoleBinding = searchAgentBinding ?? {
      providerKind: 'llm',
      providerId: activeProviderId || '',
      modelId: activeProviderModel || '',
    }
    setSavingSearchBinding(true)
    try {
      await queueAgentConfigUpdate(() => ({
        agents: { searchAgent: { ...baseBinding, routerId } },
      }))
      searchAgentNotice.showSuccess(l('已保存搜索路由绑定', 'Saved search router binding'))
    } catch (err) {
      searchAgentNotice.showError(
        l('保存搜索路由绑定失败：{msg}', 'Failed to save search router binding: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setSavingSearchBinding(false)
    }
  }

  const applyRouterDraft = (next: RouterDraftState, silent: boolean) => {
    // 作废上一张草稿遗留的在途请求（模型列表 / 技能列表）并复位 loading
    routerDraftModelsSeqRef.current += 1
    routerSkillsSeqRef.current += 1
    setLoadingRouterDraftModels(false)
    setLoadingRouterSkills(false)
    setRouterDraft(next)
    if (next.providerEncoded) {
      void loadModelsForRouterDraft(next.providerEncoded, next.modelId, false, silent)
    } else {
      setRouterDraftModels(null)
    }
  }

  const openRouterDraft = (next: RouterDraftState, silent: boolean) => {
    if (routerDraft) {
      // 已经在编辑同一个路由：不要用列表快照覆盖未保存的修改
      if (next.id !== undefined && routerDraft.id === next.id) return
      confirmDiscardDraft(l('路由表单', 'the router form'), () => applyRouterDraft(next, silent))
      return
    }
    applyRouterDraft(next, silent)
  }

  const cancelRouterDraft = () => {
    routerDraftModelsSeqRef.current += 1
    routerSkillsSeqRef.current += 1
    setLoadingRouterDraftModels(false)
    setLoadingRouterSkills(false)
    setRouterDraft(null)
    setRouterDraftModels(null)
  }

  const handleToggleRouterEnabled = async (r: RouterAgentConfig, next: boolean) => {
    if (togglingRouterId) return
    setTogglingRouterId(r.id)
    try {
      const updated = await rpc.invoke<RouterAgentConfig | null>('router.update', r.id, {
        enabled: next,
      })
      if (!updated) throw new Error(l('路由不存在或已被删除', 'Router no longer exists'))
      // 行开关即时写库后同步已打开的草稿，避免保存表单把开关改回旧值
      setRouterDraft((d) => (d && d.id === r.id ? { ...d, enabled: next } : d))
      routerNotice.showSuccess(
        next
          ? l('已启用路由「{name}」', 'Enabled router "{name}"', { name: r.name })
          : l('已停用路由「{name}」', 'Disabled router "{name}"', { name: r.name })
      )
      await refreshRouters()
    } catch (err) {
      routerNotice.showError(
        l('更新路由状态失败：{msg}', 'Failed to update router status: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setTogglingRouterId(null)
    }
  }

  const handleRestoreSubrouter = async (r: RouterAgentConfig) => {
    try {
      const res = await rpc.invoke<{
        ok: boolean
        router?: RouterAgentConfig
        errorCode?: string
        error?: string
      }>('router.restoreSubrouter', r.id, { clampToParent: true })
      if (!res?.ok) {
        if (res?.errorCode === 'SCOPE_REQUIRES_EXPLICIT_OVERRIDE') {
          routerNotice.showError(
            l(
              '父路由作用域已收紧，请先编辑该子路由的作用域并保存，再执行恢复。',
              'Parent scope was tightened. Please edit and save this subrouter scope before restoring.'
            )
          )
          setSelectedRouterId(r.id)
          openRouterDraft(
            {
              id: r.id,
              name: r.name,
              description: r.description ?? '',
              enabled: r.enabled,
              priority: r.priority,
              providerEncoded: encodeRouterRuntime(r.runtime),
              modelId: r.runtime?.modelId ?? '',
              reasoningEffort: r.runtime?.reasoningEffort ?? 'default',
              scopeMode: r.scope.mode,
              scopeTargets: (
                r.scope.workspaceIds ??
                r.scope.tags ??
                r.scope.pathPatterns ??
                []
              ).join(', '),
              allowCreateWorkspace: Boolean(r.scope.allowCreateWorkspace),
              sessionStrategy: r.sessionStrategy,
              toolAllow: (r.toolPolicy?.allow ?? DEFAULT_ROUTER_TOOL_POLICY.allow).join(', '),
              includeDesktopTools: Boolean(r.toolPolicy?.includeDesktopTools),
              includePluginTools: Boolean(r.toolPolicy?.includePluginTools),
              includeMcpTools: Boolean(r.toolPolicy?.includeMcpTools),
              memoryPolicy: r.memoryPolicy
                ? { ...r.memoryPolicy }
                : { ...DEFAULT_CUSTOM_ROUTER_MEMORY_POLICY },
              skillPolicy: r.skillPolicy
                ? {
                    ...DEFAULT_ROUTER_SKILL_POLICY,
                    ...r.skillPolicy,
                    ...(r.skillPolicy.allow ? { allow: [...r.skillPolicy.allow] } : {}),
                    ...(r.skillPolicy.deny ? { deny: [...r.skillPolicy.deny] } : {}),
                  }
                : { ...DEFAULT_ROUTER_SKILL_POLICY },
              systemPrompt: r.systemPrompt,
            },
            Boolean(r.runtime?.modelId)
          )
          return
        }
        routerNotice.showError(res?.error || l('恢复子路由失败', 'Failed to restore subrouter'))
        return
      }
      routerNotice.showSuccess(
        l('已恢复子路由「{name}」', 'Restored subrouter "{name}"', { name: r.name })
      )
      await refreshRouters()
    } catch (err) {
      routerNotice.showError(
        l('恢复子路由失败：{msg}', 'Failed to restore subrouter: {msg}', {
          msg: toErrorText(err),
        })
      )
    }
  }

  const handleDeleteRouter = (r: RouterAgentConfig) => {
    const childList = routers.filter((x) => x.parentRouterId === r.id)
    const archivedChildCount = childList.filter((x) => x.archived).length
    const activeChildCount = childList.length - archivedChildCount
    requestConfirm({
      title: l('删除路由「{name}」？', 'Delete router "{name}"?', { name: r.name }),
      description:
        childList.length > 0
          ? l(
              '删除后无法撤销：将连带永久删除下属 {total} 个子路由（活跃 {active}，已归档 {archived}）及其全部触发器，绑定到它的搜索入口将回落到默认路由。',
              'This cannot be undone. {total} subrouter(s) ({active} active, {archived} archived) and all triggers will be permanently deleted, and any search binding falls back to the default router.',
              { total: childList.length, active: activeChildCount, archived: archivedChildCount }
            )
          : l(
              '删除后无法撤销：该路由下的触发器会一并停止并删除，绑定到它的搜索入口将回落到默认路由。',
              'This cannot be undone. Its triggers are stopped and deleted, and any search binding falls back to the default router.'
            ),
      confirmLabel: l('删除', 'Delete'),
      danger: true,
      onConfirm: async () => {
        setDeletingRouterId(r.id)
        try {
          const ok = await rpc.invoke<boolean>('router.delete', r.id)
          if (ok === false) {
            throw new Error(l('路由不存在或已被删除', 'Router no longer exists'))
          }
          // 正在编辑该路由时一并清掉草稿，避免保存到已删除的路由上
          if (routerDraft?.id === r.id) cancelRouterDraft()
          routerNotice.showSuccess(
            l('已删除路由「{name}」', 'Deleted router "{name}"', { name: r.name })
          )
          await refreshRouters()
        } catch (err) {
          routerNotice.showError(
            l('删除路由失败：{msg}', 'Failed to delete router: {msg}', {
              msg: toErrorText(err),
            })
          )
        } finally {
          setDeletingRouterId(null)
        }
      },
    })
  }

  const handleSaveRouterDraft = async () => {
    if (!routerDraft || savingRouter) return
    if (!routerDraft.name.trim()) {
      routerNotice.showError(l('请填写路由名称', 'Please enter a router name'))
      return
    }
    const existing = routerDraft.id
      ? routers.find((r) => r.id === routerDraft.id)
      : undefined
    const listTargets = routerDraft.scopeTargets
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const needsScopeTargets =
      routerDraft.scopeMode === 'explicit' ||
      routerDraft.scopeMode === 'tags' ||
      routerDraft.scopeMode === 'path-glob'
    if (needsScopeTargets && listTargets.length === 0) {
      routerNotice.showError(
        l(
          '当前范围模式需要至少一个目标（工作区 ID / 标签 / 路径通配），否则该路由不会匹配任何工作区。',
          'This scope mode needs at least one target (workspace ID / tag / path glob); otherwise the router matches no workspace.'
        )
      )
      return
    }
    const scope: RouterAgentConfig['scope'] = {
      ...(existing?.scope ?? {}),
      mode: routerDraft.scopeMode,
      allowCreateWorkspace: routerDraft.allowCreateWorkspace,
      includeUngrouped:
        routerDraft.scopeMode === 'all'
          ? true
          : (existing?.scope.includeUngrouped ?? false),
    }
    if (routerDraft.scopeMode === 'explicit') {
      scope.workspaceIds = listTargets
      delete scope.tags
      delete scope.tagMatch
      delete scope.pathPatterns
    } else if (routerDraft.scopeMode === 'tags') {
      scope.tags = listTargets
      scope.tagMatch = existing?.scope.tagMatch ?? 'any'
      delete scope.workspaceIds
      delete scope.pathPatterns
    } else if (routerDraft.scopeMode === 'path-glob') {
      scope.pathPatterns = listTargets
      delete scope.workspaceIds
      delete scope.tags
      delete scope.tagMatch
    } else {
      delete scope.workspaceIds
      delete scope.tags
      delete scope.tagMatch
      delete scope.pathPatterns
    }
    const toolAllow = routerDraft.toolAllow
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    let runtime: RouterAgentConfig['runtime'] = { runtimeId: 'builtin' }
    if (routerDraft.providerEncoded) {
      const sep = routerDraft.providerEncoded.indexOf(':')
      if (sep > 0) {
        const kind = routerDraft.providerEncoded.slice(0, sep) as 'llm' | 'acp'
        const id = routerDraft.providerEncoded.slice(sep + 1)
        const routerResolvedForSave = resolveReasoningForModel(
          routerDraftModels,
          routerDraft.modelId
        )
        const allowRouterEffort =
          routerDraft.reasoningEffort !== undefined &&
          routerDraft.reasoningEffort !== 'default' &&
          (routerDraftModels === null ||
            (routerResolvedForSave.options.length > 0 &&
              routerResolvedForSave.options.some((o) => o.id === routerDraft.reasoningEffort)))
        runtime =
          kind === 'acp'
            ? {
                runtimeId: id,
                providerKind: 'acp',
                providerId: id,
                ...(routerDraft.modelId.trim() ? { modelId: routerDraft.modelId.trim() } : {}),
                ...(allowRouterEffort ? { reasoningEffort: routerDraft.reasoningEffort } : {}),
              }
            : {
                runtimeId: 'builtin',
                providerKind: 'llm',
                providerId: id,
                ...(routerDraft.modelId.trim() ? { modelId: routerDraft.modelId.trim() } : {}),
                ...(allowRouterEffort ? { reasoningEffort: routerDraft.reasoningEffort } : {}),
              }
      }
    }

    const payload: Partial<RouterAgentConfig> & { name: string } = {
      name: routerDraft.name.trim(),
      description: routerDraft.description.trim() || undefined,
      enabled: routerDraft.enabled,
      // 输入框清空（NaN）时回落默认优先级，而不是静默变成 0
      priority: Number.isFinite(routerDraft.priority)
        ? Math.min(
            ROUTER_PRIORITY_MAX,
            Math.max(ROUTER_PRIORITY_MIN, Math.round(routerDraft.priority))
          )
        : ROUTER_PRIORITY_FALLBACK,
      runtime,
      scope,
      sessionStrategy: routerDraft.sessionStrategy,
      toolPolicy: {
        ...(existing?.toolPolicy ?? {}),
        allow: toolAllow.length > 0 ? toolAllow : [...DEFAULT_ROUTER_TOOL_POLICY.allow],
        includeDesktopTools: routerDraft.includeDesktopTools,
        includePluginTools: routerDraft.includePluginTools,
        includeMcpTools: routerDraft.includeMcpTools,
      },
      memoryPolicy: { ...routerDraft.memoryPolicy },
      skillPolicy: {
        enabled: routerDraft.skillPolicy.enabled,
        ...(routerDraft.skillPolicy.allow && routerDraft.skillPolicy.allow.length > 0
          ? { allow: [...routerDraft.skillPolicy.allow] }
          : {}),
        deny: [...(routerDraft.skillPolicy.deny ?? [])],
        maxIndexItems: routerDraft.skillPolicy.maxIndexItems ?? DEFAULT_ROUTER_SKILL_POLICY.maxIndexItems,
      },
      systemPrompt: routerDraft.systemPrompt,
    }
    setSavingRouter(true)
    try {
      if (routerDraft.id) {
        const updated = await rpc.invoke<RouterAgentConfig | null>('router.update', routerDraft.id, payload)
        if (!updated) throw new Error(l('路由不存在或已被删除', 'Router no longer exists'))
        routerNotice.showSuccess(
          l('已更新路由「{name}」', 'Updated router "{name}"', { name: payload.name })
        )
      } else {
        const created = await rpc.invoke<RouterAgentConfig>('router.create', payload)
        if (created?.id) setSelectedRouterId(created.id)
        routerNotice.showSuccess(
          l('已新建路由「{name}」', 'Created router "{name}"', { name: payload.name })
        )
      }
      cancelRouterDraft()
      await refreshRouters()
    } catch (err) {
      // 失败时保留表单内容，方便改完重试
      routerNotice.showError(
        l('保存路由失败：{msg}', 'Failed to save router: {msg}', { msg: toErrorText(err) })
      )
    } finally {
      setSavingRouter(false)
    }
  }

  const openTriggerDraft = () => {
    const apply = () => {
      const firstProv = triggerProviders[0]?.type ?? 'git.local'
      const firstEvents =
        triggerProviders
          .find((p) => p.type === firstProv)
          ?.events.slice(0, 2)
          .map((e) => e.name) ?? ['commit']
      setTriggerDraft({
        // 锁定目标路由：整张路由卡片可点，不能再靠「当前选中」决定归属
        routerId: selectedRouterId,
        providerType: firstProv,
        name: '',
        events: firstEvents,
        workspaceId: '',
        repoPath: '',
        owner: '',
        repo: '',
        authMode: 'gh-cli',
        tokenEnvVar: 'GITHUB_TOKEN',
        pollIntervalMs: firstProv === 'git.local' ? 15000 : 60000,
        customConfigJson: '{}',
      })
    }
    if (triggerDraft) {
      confirmDiscardDraft(l('触发器表单', 'the trigger form'), apply)
      return
    }
    apply()
  }

  const handleSaveTriggerDraft = async () => {
    if (!triggerDraft || savingTrigger) return
    const routerId = triggerDraft.routerId
    if (!routerId) {
      triggerNotice.showError(l('请先选择目标路由', 'Please pick a target router first'))
      return
    }
    if (!triggerDraft.name.trim()) {
      triggerNotice.showError(l('请填写触发器名称', 'Please enter a trigger name'))
      return
    }
    if (triggerDraft.events.length === 0) {
      triggerNotice.showError(l('请至少勾选一个事件', 'Please select at least one event'))
      return
    }
    const clampPoll = (raw: number, min: number, fallback: number): number => {
      const value = Number.isFinite(raw) ? Math.round(raw) : fallback
      return Math.min(TRIGGER_POLL_MAX_MS, Math.max(min, value))
    }
    let config: Record<string, unknown> = {}
    if (triggerDraft.providerType === 'git.local') {
      if (!triggerDraft.repoPath.trim() && !triggerDraft.workspaceId.trim()) {
        triggerNotice.showError(
          l('git.local 触发器需要填写 repoPath 或 workspaceId', 'git.local triggers need a repoPath or workspaceId')
        )
        return
      }
      config = {
        ...(triggerDraft.workspaceId.trim() ? { workspaceId: triggerDraft.workspaceId.trim() } : {}),
        ...(triggerDraft.repoPath.trim() ? { repoPath: triggerDraft.repoPath.trim() } : {}),
        pollIntervalMs: clampPoll(triggerDraft.pollIntervalMs, TRIGGER_POLL_MIN_MS, 15000),
      }
    } else if (triggerDraft.providerType === 'github.repo') {
      if (!triggerDraft.owner.trim() || !triggerDraft.repo.trim()) {
        triggerNotice.showError(
          l('github.repo 触发器需要填写 owner 与 repo', 'github.repo triggers need both owner and repo')
        )
        return
      }
      const anonymous = triggerDraft.authMode === 'anonymous'
      config = {
        owner: triggerDraft.owner.trim(),
        repo: triggerDraft.repo.trim(),
        authMode: triggerDraft.authMode,
        tokenEnvVar: triggerDraft.tokenEnvVar.trim() || 'GITHUB_TOKEN',
        pollIntervalMs: clampPoll(
          triggerDraft.pollIntervalMs,
          anonymous ? 300000 : 15000,
          anonymous ? 300000 : 60000
        ),
      }
    } else {
      try {
        config = JSON.parse(triggerDraft.customConfigJson || '{}') as Record<string, unknown>
      } catch {
        triggerNotice.showError(
          l('触发器自定义配置 JSON 格式无效', 'Invalid JSON format in custom trigger config')
        )
        return
      }
    }
    setSavingTrigger(true)
    try {
      await rpc.invoke('router.createTrigger', {
        routerId,
        providerType: triggerDraft.providerType,
        name: triggerDraft.name.trim(),
        events: triggerDraft.events,
        config,
        enabled: true,
        ...(triggerDraft.workspaceId.trim() ? { workspaceId: triggerDraft.workspaceId.trim() } : {}),
      })
      setTriggerDraft(null)
      triggerNotice.showSuccess(l('已创建并启动触发器', 'Created and started trigger'))
      await refreshRouters()
    } catch (err) {
      // 失败时保留表单内容，方便改完重试
      triggerNotice.showError(
        l('创建触发器失败：{msg}', 'Failed to create trigger: {msg}', { msg: toErrorText(err) })
      )
    } finally {
      setSavingTrigger(false)
    }
  }

  const handleToggleTrigger = async (
    trigger: TriggerInstanceConfig & { runtime?: TriggerInstanceStatus },
    next: boolean
  ) => {
    if (togglingTriggerId) return
    setTogglingTriggerId(trigger.id)
    try {
      const updated = await rpc.invoke<TriggerInstanceConfig | null>(
        'router.toggleTrigger',
        trigger.id,
        next
      )
      if (!updated) throw new Error(l('触发器不存在或已被删除', 'Trigger no longer exists'))
      triggerNotice.showSuccess(
        next
          ? l('已启用触发器「{name}」', 'Enabled trigger "{name}"', { name: trigger.name })
          : l('已停用触发器「{name}」', 'Disabled trigger "{name}"', { name: trigger.name })
      )
      await refreshRouters()
    } catch (err) {
      triggerNotice.showError(
        l('更新触发器状态失败：{msg}', 'Failed to update trigger status: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setTogglingTriggerId(null)
    }
  }

  const handleProbeTrigger = async (triggerId: string) => {
    if (probingTriggerId) return
    setProbingTriggerId(triggerId)
    try {
      const res = await rpc.invoke<TriggerProbeResult>('router.probeTrigger', triggerId, {
        dryRun: true,
      })
      if (res) {
        setProbeResults((prev) => ({ ...prev, [triggerId]: res }))
      } else {
        triggerNotice.showWarning(l('探测未返回结果', 'Probe returned no result'))
      }
    } catch (err) {
      triggerNotice.showError(
        l('探测触发器失败：{msg}', 'Failed to probe trigger: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setProbingTriggerId(null)
    }
  }

  const handleDeleteTrigger = (
    trigger: TriggerInstanceConfig & { runtime?: TriggerInstanceStatus }
  ) => {
    requestConfirm({
      title: l('删除触发器「{name}」？', 'Delete trigger "{name}"?', { name: trigger.name }),
      description: l(
        '删除后无法撤销：触发器会立即停止，已产生的历史事件不受影响。',
        'This cannot be undone. The trigger stops immediately; already delivered events are unaffected.'
      ),
      confirmLabel: l('删除', 'Delete'),
      danger: true,
      onConfirm: async () => {
        setDeletingTriggerId(trigger.id)
        try {
          const ok = await rpc.invoke<boolean>('router.deleteTrigger', trigger.id)
          if (ok === false) {
            throw new Error(l('触发器不存在或已被删除', 'Trigger no longer exists'))
          }
          setProbeResults((prev) => {
            if (!(trigger.id in prev)) return prev
            const next = { ...prev }
            delete next[trigger.id]
            return next
          })
          triggerNotice.showSuccess(
            l('已删除触发器「{name}」', 'Deleted trigger "{name}"', { name: trigger.name })
          )
          await refreshRouters()
        } catch (err) {
          triggerNotice.showError(
            l('删除触发器失败：{msg}', 'Failed to delete trigger: {msg}', {
              msg: toErrorText(err),
            })
          )
        } finally {
          setDeletingTriggerId(null)
        }
      },
    })
  }

  const handleDeleteProvider = (p: LlmProviderConfig) => {
    if (deletingProviderId) return
    const isActive = p.id === activeProviderId
    requestConfirm({
      title: l('删除提供商「{label}」？', 'Delete provider "{label}"?', { label: p.label }),
      description: isActive
        ? l(
            '该提供商当前正在生效，删除后宿主会自动切换到其他已启用的提供商。删除后无法撤销。',
            'This provider is currently active. After deletion the host will switch to another enabled provider. This cannot be undone.'
          )
        : l('删除后无法撤销。', 'This cannot be undone.'),
      confirmLabel: l('删除', 'Delete'),
      danger: true,
      onConfirm: async () => {
        setDeletingProviderId(p.id)
        try {
          const removed = await rpc.invoke<boolean>('llm.deleteProvider', p.id)
          if (removed === false) {
            providerNotice.showWarning(
              l('提供商「{label}」已不存在', 'Provider "{label}" no longer exists', {
                label: p.label,
              })
            )
          } else {
            providerNotice.showSuccess(
              l('已删除提供商「{label}」', 'Deleted provider "{label}"', { label: p.label })
            )
          }
        } catch (err) {
          providerNotice.showError(
            l('删除提供商失败：{msg}', 'Failed to delete provider: {msg}', {
              msg: toErrorText(err),
            })
          )
        } finally {
          setDeletingProviderId(null)
          await refreshMeta()
        }
      },
    })
  }

  const handleSaveAcp = async () => {
    if (!acpDraft || savingAcp) return
    setAcpSubmitAttempted(true)
    if (!agentConfigRef.current) {
      providerModalNotice.showError(
        l(
          '智能体配置尚未加载完成，请稍后重试。',
          'The agent configuration has not finished loading. Please try again.'
        )
      )
      return
    }
    const id = normalizeDraftId(acpDraft.id)
    const command = acpDraft.command.trim()
    if (!id || !command) {
      providerModalNotice.showError(
        l('请填写 ID 与启动命令', 'Please enter an ID and a launch command')
      )
      return
    }
    const { env, invalidLines } = parseAcpEnvText(acpDraft.envText)
    if (invalidLines.length > 0) {
      // 之前格式写错的行会被静默丢弃；现在拦下来让用户先修正
      providerModalNotice.showError(
        l(
          '环境变量第 {lines} 行格式不正确（应为 KEY=VALUE），请修正后再保存。',
          'Environment variable line(s) {lines} are malformed (expected KEY=VALUE). Please fix them before saving.',
          { lines: invalidLines.join(', ') }
        )
      )
      return
    }
    const args = acpDraft.argsText
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    const label = acpDraft.label.trim() || id
    const runSave = async () => {
      setSavingAcp(true)
      try {
        await queueAgentConfigUpdate((latest) => {
          const base = latest?.externalRuntimes ?? {}
          const prevProto = base[id]?.protocol
          const entry: AgentExternalRuntimeConfig = {
            enabled: acpDraft.enabled,
            protocol:
              acpDraft.protocol ?? (prevProto === 'codex-app-server' ? 'codex-app-server' : 'acp'),
            label,
            command,
            args,
            ...(acpDraft.cwd.trim() ? { cwd: acpDraft.cwd.trim() } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {}),
          }
          // externalRuntimes 是整份 map 覆盖：必须在队列里基于最新配置现算
          return { externalRuntimes: { ...base, [id]: entry } }
        })
        clearAcpTestResult(id)
        providerNotice.showSuccess(
          l('已保存 ACP 智能体「{label}」', 'Saved ACP agent "{label}"', { label })
        )
        resetProviderModalState()
        await refreshMeta()
      } catch (err) {
        // 失败时保留弹窗与表单内容，错误显示在弹窗固定区
        providerModalNotice.showError(
          l('保存 ACP 智能体失败：{msg}', 'Failed to save ACP agent: {msg}', {
            msg: toErrorText(err),
          })
        )
      } finally {
        setSavingAcp(false)
      }
    }
    // 新建时与已有运行时重名 → 先确认再覆盖
    const existing = acpDraft.isNew ? agentConfigRef.current?.externalRuntimes?.[id] : undefined
    if (existing) {
      requestConfirm({
        title: l('覆盖已有 ACP 智能体「{label}」？', 'Overwrite existing ACP agent "{label}"?', {
          label: existing.label || id,
        }),
        description: l(
          '已存在同 ID（{id}）的本地智能体，继续保存会覆盖它的配置。',
          'A local agent with the same ID ({id}) already exists. Saving will overwrite its configuration.',
          { id }
        ),
        confirmLabel: l('覆盖并保存', 'Overwrite & Save'),
        danger: true,
        onConfirm: () => runSave(),
      })
      return
    }
    await runSave()
  }

  const handleDeleteAcp = (id: string, label: string) => {
    if (deletingAcpId) return
    const displayLabel = label || id
    requestConfirm({
      title: l('删除 ACP 智能体「{label}」？', 'Delete ACP agent "{label}"?', {
        label: displayLabel,
      }),
      description: l(
        '删除后无法撤销；「智能体」页签与顶栏 Runtime 下拉将不再显示该项。',
        'This cannot be undone. The agent will no longer appear in the Agents tab or the Runtime dropdown.'
      ),
      confirmLabel: l('删除', 'Delete'),
      danger: true,
      onConfirm: async () => {
        if (!agentConfigRef.current) {
          providerNotice.showError(
            l(
              '智能体配置尚未加载完成，请稍后重试。',
              'The agent configuration has not finished loading. Please try again.'
            )
          )
          return
        }
        setDeletingAcpId(id)
        try {
          await queueAgentConfigUpdate((latest) => {
            const next = { ...(latest?.externalRuntimes ?? {}) }
            delete next[id]
            return { externalRuntimes: next }
          })
          clearAcpTestResult(id)
          providerNotice.showSuccess(
            l('已删除 ACP 智能体「{label}」', 'Deleted ACP agent "{label}"', {
              label: displayLabel,
            })
          )
        } catch (err) {
          providerNotice.showError(
            l('删除 ACP 智能体失败：{msg}', 'Failed to delete ACP agent: {msg}', {
              msg: toErrorText(err),
            })
          )
        } finally {
          setDeletingAcpId(null)
          await refreshMeta()
        }
      },
    })
  }

  const handleToggleAcpEnabled = async (id: string, enabled: boolean) => {
    if (togglingAcpId) return
    if (!agentConfigRef.current?.externalRuntimes?.[id]) return
    setTogglingAcpId(id)
    try {
      await queueAgentConfigUpdate((latest) => {
        const base = latest?.externalRuntimes ?? {}
        const prev = base[id]
        return { externalRuntimes: prev ? { ...base, [id]: { ...prev, enabled } } : base }
      })
      providerNotice.showSuccess(
        enabled
          ? l('已开启 ACP 智能体「{id}」', 'Enabled ACP agent "{id}"', { id })
          : l('已关闭 ACP 智能体「{id}」', 'Disabled ACP agent "{id}"', { id })
      )
    } catch (err) {
      providerNotice.showError(
        l('更新 ACP 智能体状态失败：{msg}', 'Failed to update ACP agent status: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setTogglingAcpId(null)
      await refreshMeta()
    }
  }

  const handleTestAcp = async (id: string) => {
    const seq = (acpTestSeqRef.current[id] = (acpTestSeqRef.current[id] ?? 0) + 1)
    setAcpTestResults((prev) => ({ ...prev, [id]: 'testing' }))
    let res: AcpTestResult
    try {
      const raw = await rpc.invoke<AcpTestResult>('agent.testAcpRuntime', id)
      // 宿主返回空值时不能只把按钮从「测试中…」变回去：兜底成失败结果并给出文案
      res = raw ?? {
        ok: false,
        error: l('宿主未返回测试结果', 'The host returned no test result'),
      }
    } catch (err) {
      res = { ok: false, error: toErrorText(err) }
    }
    // 测试期间该项被编辑 / 保存 / 删除过 → 旧结果作废
    if (acpTestSeqRef.current[id] !== seq) return
    setAcpTestResults((prev) => ({ ...prev, [id]: res }))
  }

  /** 弹窗内除「手动模型」输入框外，回车触发主操作（输入法组字中的回车不算）。 */
  const submitProviderOnEnter = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
    e.preventDefault()
    void handleSaveProvider(true)
  }

  const submitAcpOnEnter = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
    e.preventDefault()
    void handleSaveAcp()
  }

  const handleReloadMcp = async () => {
    if (reloadingMcp) return
    setReloadingMcp(true)
    try {
      const next = await rpc.invoke<McpServerHealth[]>('agent.reloadMcpServers')
      if (Array.isArray(next)) setMcpHealth(next)
      policyNotice.showSuccess(l('已重连 MCP 服务', 'MCP servers reconnected'))
    } catch (err) {
      // 失败时保留原列表，避免把「加载失败」显示成「未配置」
      policyNotice.showError(
        l('重连 MCP 服务失败：{msg}', 'Failed to reconnect MCP servers: {msg}', {
          msg: toErrorText(err),
        })
      )
    } finally {
      setReloadingMcp(false)
    }
  }

  const detectedSystemLocale = resolveSystemLocale(appearance.systemLocale)
  const currentLocaleMode: LocaleMode = appearance.locale ?? DEFAULT_APPEARANCE_CONFIG.locale

  const languageOptions: Array<{
    id: LocaleMode
    label: string
    desc: string
    icon: React.ComponentType<{ size?: number }>
  }> = [
    {
      id: 'system',
      label: t('appearance.languageSystem'),
      desc: t('appearance.languageSystemDesc', {
        locale: LOCALE_DISPLAY_NAMES[detectedSystemLocale],
      }),
      icon: Monitor,
    },
    {
      id: 'zh-CN',
      label: '简体中文',
      desc: t('appearance.languageZhDesc'),
      icon: Globe,
    },
    {
      id: 'en-US',
      label: 'English',
      desc: t('appearance.languageEnDesc'),
      icon: Globe,
    },
  ]

  const themeOptions: Array<{
    id: ThemeMode
    label: string
    desc: string
    icon: React.ComponentType<{ size?: number }>
  }> = [
    { id: 'light', label: t('appearance.themeLight'), desc: l('明亮纯白扁平界面', 'Bright flat light interface'), icon: Sun },
    { id: 'dark', label: t('appearance.themeDark'), desc: l('低眩光深灰界面', 'Low-glare dark gray interface'), icon: Moon },
    {
      id: 'system',
      label: t('appearance.themeSystem'),
      desc: l(
        `当前系统：${appearance.systemDark ? '深色' : '浅色'}`,
        `System: ${appearance.systemDark ? 'Dark' : 'Light'}`
      ),
      icon: Monitor,
    },
  ]

  const fontScalePercent = Math.round((appearance.fontSize / 13) * 100)
  const overlayOpen = modalMode !== null || confirmDialogProps.open
  const providerModalRef = useModalFocus({
    open: modalMode !== null,
    onEscape: () => closeProviderModal(),
    initialFocusSelector: '[data-modal-autofocus]',
  })

  return (
    <div
      className="relative w-screen h-screen flex flex-col overflow-hidden"
      style={{ background: 'var(--desk-bg-solid)', color: 'var(--desk-text-primary)' }}
    >
      {/* 弹窗打开时让背景不可聚焦 / 不可点击（inert），焦点只留在弹窗内 */}
      <div className="flex-1 min-h-0 flex flex-col" inert={overlayOpen || undefined}>
      {/* 独立窗口自定义可拖拽标题栏 */}
      <header
        className="h-12 shrink-0 flex items-center justify-between px-4 select-none"
        style={{
          borderBottom: '1px solid var(--desk-separator)',
          WebkitAppRegion: 'drag',
        } as React.CSSProperties}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Settings size={16} style={{ color: 'var(--desk-accent)' }} className="shrink-0" />
          <span className="desk-title truncate">{t('window.agentSettings')}</span>
        </div>
        <div
          className="flex items-center gap-1 shrink-0"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {onMinimize && (
            <button
              type="button"
              onClick={onMinimize}
              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
              title={t('common.minimize')}
              aria-label={t('common.minimize')}
            >
              <Minus size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={requestClose}
            className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
            title={l('关闭 (Esc)', 'Close (Esc)')}
            aria-label={l('关闭设置', 'Close Settings')}
          >
            <X size={14} />
          </button>
        </div>
      </header>

      {/* 主体：左侧导航 + 右侧设置内容 */}
      <div className="flex-1 min-h-0 flex">
        <div
          role="tablist"
          aria-label={l('设置导航', 'Settings navigation')}
          aria-orientation="vertical"
          className="w-[184px] shrink-0 p-3 flex flex-col gap-1 overflow-y-auto"
          style={{
            borderRight: '1px solid var(--desk-separator)',
            background: 'var(--desk-bg-card-solid)',
          }}
        >
          {navItems.map((item) => {
            const Icon = item.icon
            const active = settingsTab === item.id
            return (
              <button
                key={item.id}
                id={`settings-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls="settings-tabpanel"
                tabIndex={active ? 0 : -1}
                data-active={active}
                onClick={() => setSettingsTab(item.id)}
                onKeyDown={handleRadioGroupKeyDown}
                className="w-full h-9 px-3 rounded-lg flex items-center gap-2.5 text-left transition-colors cursor-pointer desk-pressable"
                style={{
                  fontSize: 'var(--desk-fs-sm)',
                  fontWeight: active ? 600 : 500,
                  background: active ? 'var(--desk-accent-soft)' : 'transparent',
                  color: active ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
                }}
              >
                <Icon size={15} />
                <span className="truncate">{item.label}</span>
              </button>
            )
          })}
        </div>

        <main
          ref={mainRef}
          id="settings-tabpanel"
          role="tabpanel"
          aria-labelledby={`settings-tab-${settingsTab}`}
          tabIndex={-1}
          className="flex-1 min-w-0 overflow-y-auto p-5 flex flex-col gap-4"
          style={{ fontSize: 'var(--desk-fs-sm)' }}
        >
          {metaFailures.length > 0 && (
            <div className="flex items-start gap-2">
              <SettingsNoticeBar
                className="flex-1"
                notice={{
                  kind: 'warning',
                  text: l('部分设置加载失败：{items}', 'Some settings failed to load: {items}', {
                    items: metaFailures
                      .map((key) => getMetaFailureLabel(key, l))
                      .join(l('、', ', ')),
                  }),
                }}
              />
              <button
                type="button"
                onClick={() => void refreshMeta()}
                className="desk-btn desk-btn-sm shrink-0"
              >
                <RefreshCw size={11} /> {t('common.retry')}
              </button>
            </div>
          )}
          {settingsTab === 'appearance' && (
            <div className="flex flex-col gap-4 max-w-[680px]">
              <div>
                <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-lg)' }}>
                  {t('appearance.title')}
                </div>
                <div className="mt-0.5" style={{ fontSize: 'var(--desk-fs-sm)', color: 'var(--desk-text-secondary)' }}>
                  {t('appearance.subtitle')}
                </div>
              </div>

              <SettingsNoticeBar notice={appearanceNotice.notice} onDismiss={appearanceNotice.clear} />

              {/* 主题模式 */}
              <div className="desk-card p-4 flex flex-col gap-3">
                <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-md)' }}>
                  {t('appearance.themeMode')}
                </div>
                <div className="grid grid-cols-3 gap-2.5" role="radiogroup" aria-label={t('appearance.themeMode')}>
                  {themeOptions.map((opt) => {
                    const Icon = opt.icon
                    const active = appearance.themeMode === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        tabIndex={active ? 0 : -1}
                        onKeyDown={handleRadioGroupKeyDown}
                        onClick={() => void handleSetThemeMode(opt.id)}
                        className="p-3 rounded-xl flex flex-col items-start gap-1.5 text-left transition-colors cursor-pointer desk-pressable"
                        style={{
                          background: active ? 'var(--desk-bg-raised)' : 'var(--desk-bg-solid)',
                          border: `1.5px solid ${active ? 'var(--desk-border-active)' : 'var(--desk-separator)'}`,
                        }}
                      >
                        <div
                          className="w-8 h-8 rounded-lg flex items-center justify-center"
                          style={{
                            background: active ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
                            color: active ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
                          }}
                        >
                          <Icon size={16} />
                        </div>
                        <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-base)' }}>
                          {opt.label}
                        </div>
                        <div style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}>
                          {opt.desc}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* 界面语言 */}
              <div className="desk-card p-4 flex flex-col gap-3">
                <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-md)' }}>
                  {t('appearance.language')}
                </div>
                <div className="grid grid-cols-3 gap-2.5" role="radiogroup" aria-label={t('appearance.language')}>
                  {languageOptions.map((opt) => {
                    const Icon = opt.icon
                    const active = currentLocaleMode === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        tabIndex={active ? 0 : -1}
                        onKeyDown={handleRadioGroupKeyDown}
                        onClick={() => void handleSetLocale(opt.id)}
                        className="p-3 rounded-xl flex flex-col items-start gap-1.5 text-left transition-colors cursor-pointer desk-pressable"
                        style={{
                          background: active ? 'var(--desk-bg-raised)' : 'var(--desk-bg-solid)',
                          border: `1.5px solid ${active ? 'var(--desk-border-active)' : 'var(--desk-separator)'}`,
                        }}
                      >
                        <div
                          className="w-8 h-8 rounded-lg flex items-center justify-center"
                          style={{
                            background: active ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
                            color: active ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
                          }}
                        >
                          <Icon size={16} />
                        </div>
                        <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-base)' }}>
                          {opt.label}
                        </div>
                        <div style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}>
                          {opt.desc}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* 字号设置 */}
              <div className="desk-card p-4 flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-md)' }}>
                      {t('appearance.fontSize')}
                    </div>
                    <div className="mt-0.5" style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}>
                      {l(
                        `范围 ${APPEARANCE_FONT_SIZE_MIN}px – ${APPEARANCE_FONT_SIZE_MAX}px，按比例缩放对话、Markdown、侧栏与设置文字`,
                        `Range ${APPEARANCE_FONT_SIZE_MIN}px – ${APPEARANCE_FONT_SIZE_MAX}px, scaling chat, Markdown, sidebar, and settings text proportionally`
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="desk-chip tabular-nums">
                      {appearance.fontSize}px · {fontScalePercent}%
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleSetFontSize(DEFAULT_APPEARANCE_CONFIG.fontSize)}
                      disabled={appearance.fontSize === DEFAULT_APPEARANCE_CONFIG.fontSize}
                      className="desk-btn desk-btn-sm desk-pressable disabled:opacity-45"
                    >
                      <RotateCcw size={11} /> {t('common.resetDefault')}
                    </button>
                  </div>
                </div>

                <div className="desk-segmented w-full" role="group" aria-label={l('字号快捷档位', 'Font size presets')}>
                  {fontSizePresets.map((p) => (
                    <button
                      key={p.size}
                      type="button"
                      data-active={appearance.fontSize === p.size}
                      onClick={() => void handleSetFontSize(p.size)}
                      className="desk-segmented-item flex-1 justify-center"
                    >
                      {p.label} ({p.size})
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-3 pt-1">
                  <span style={{ fontSize: '11px', color: 'var(--desk-text-secondary)' }}>A</span>
                  <input
                    type="range"
                    aria-label={l('字号大小滑块', 'Font size slider')}
                    min={APPEARANCE_FONT_SIZE_MIN}
                    max={APPEARANCE_FONT_SIZE_MAX}
                    step={1}
                    value={appearance.fontSize}
                    onChange={(e) => void handleSetFontSize(Number(e.target.value))}
                    className="flex-1"
                  />
                  <span style={{ fontSize: '17px', color: 'var(--desk-text-secondary)' }}>A</span>
                </div>
              </div>

              {/* 实时预览 */}
              <div className="desk-card p-4 flex flex-col gap-3">
                <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-sm)', color: 'var(--desk-text-secondary)' }}>
                  {l('实时效果预览', 'Live Preview')}
                </div>
                <div className="flex flex-col items-end">
                  <div
                    className="max-w-[80%] px-3.5 py-2 rounded-2xl rounded-tr-sm"
                    style={{
                      fontSize: 'var(--desk-fs-base)',
                      background: 'var(--desk-accent)',
                      color: 'var(--desk-text-on-accent)',
                    }}
                  >
                    {l(
                      `调整到 ${appearance.fontSize}px 后的对话气泡预览`,
                      `Chat bubble preview at ${appearance.fontSize}px`
                    )}
                  </div>
                </div>
                <div
                  className="px-3.5 py-2.5 rounded-xl"
                  style={{
                    background: 'var(--desk-bg-solid)',
                    border: '1px solid var(--desk-separator)',
                  }}
                >
                  <MarkdownMessage content={previewMarkdown} />
                </div>
              </div>
            </div>
          )}

          {settingsTab === 'providers' && (() => {
            const builtinAcpSet = new Set<string>(BUILTIN_ACP_AGENT_IDS)
            const acpEntries = Object.entries(agentConfig?.externalRuntimes ?? {})
              .filter(([, cfg]) => isLocalAgentRuntimeConfig(cfg))
              .sort(([a], [b]) => {
                const ai = BUILTIN_ACP_AGENT_IDS.indexOf(a as (typeof BUILTIN_ACP_AGENT_IDS)[number])
                const bi = BUILTIN_ACP_AGENT_IDS.indexOf(b as (typeof BUILTIN_ACP_AGENT_IDS)[number])
                if (ai >= 0 && bi >= 0) return ai - bi
                if (ai >= 0) return -1
                if (bi >= 0) return 1
                return a.localeCompare(b)
              })

            return (
              <>
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-md)' }}>
                      {l('模型提供商与本地 ACP 智能体', 'Model Providers & Local ACP Agents')}
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l(
                        '默认内置本地智能体（opencode / agy / dsh / codex）；DeepSeek、OpenAI、Claude、Gemini、Ollama 等请通过「添加自定义提供商」按预设或自定义 API 添加',
                        'Local agents (opencode / agy / dsh / codex) are built in by default. Add DeepSeek, OpenAI, Claude, Gemini, Ollama, etc. via "Add Custom Provider".'
                      )}
                    </div>
                  </div>
                  <button
                    onClick={openAddProviderModal}
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable shrink-0"
                  >
                    <Plus size={12} /> {l('添加自定义提供商', 'Add Custom Provider')}
                  </button>
                </div>

                <SettingsNoticeBar notice={providerNotice.notice} onDismiss={providerNotice.clear} />

                <div
                  className="flex flex-col"
                  style={{ borderTop: '1px solid var(--desk-separator)' }}
                >
                  {providers.map((p) => {
                    const isActive = p.id === activeProviderId
                    const modelCount = p.models?.length ?? (p.model ? 1 : 0)
                    const isToggling = togglingProviderId === p.id
                    const isActivating = activatingProviderId === p.id
                    const isDeleting = deletingProviderId === p.id
                    const rowBusy = isToggling || isActivating || isDeleting
                    return (
                      <div
                        key={`llm-${p.id}`}
                        className="py-3 flex items-center justify-between gap-3"
                        style={{ borderBottom: '1px solid var(--desk-separator)' }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-semibold truncate">{p.label}</span>
                            <span className="desk-chip">{p.api || p.provider}</span>
                            <span className={`desk-chip ${p.enabled !== false ? 'desk-chip-success' : ''}`}>
                              {p.enabled !== false ? l('已开启', 'On') : l('已关闭', 'Off')}
                            </span>
                            {isActive &&
                              (p.enabled !== false ? (
                                <span className="desk-chip desk-chip-success">{l('当前启用', 'Active')}</span>
                              ) : (
                                // 宿主允许「已关闭 + 当前生效」共存：把矛盾态标出来，而不是并排显示两个矛盾标签
                                <span className="desk-chip desk-chip-warning">
                                  {l('当前生效（已关闭）', 'Active (disabled)')}
                                </span>
                              ))}
                            {p.hasApiKey && <span className="desk-chip">{l('已配置 Key', 'Key Set')}</span>}
                          </div>
                          <div className="text-[11px] font-mono mt-0.5 truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                            {l(
                              `${p.model}（${modelCount} 个模型）· ${p.baseUrl}`,
                              `${p.model} (${modelCount} model${modelCount === 1 ? '' : 's'}) · ${p.baseUrl}`
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <PillSwitch
                            checked={p.enabled !== false}
                            onChange={(next) => void handleToggleLlmEnabled(p, next)}
                            ariaLabel={l(`启用 ${p.label}`, `Enable ${p.label}`)}
                            disabled={rowBusy}
                          />
                          {!isActive && (
                            <button
                              onClick={() => void handleSetActiveProvider(p)}
                              disabled={rowBusy}
                              className="desk-btn desk-btn-sm desk-pressable disabled:opacity-45"
                            >
                              {isActivating && <Loader2 size={11} className="animate-spin" />}
                              {l('设为当前', 'Set Active')}
                            </button>
                          )}
                          <button
                            onClick={() => openEditProviderModal(p)}
                            disabled={rowBusy}
                            className="desk-btn desk-btn-sm desk-pressable disabled:opacity-45"
                          >
                            {t('common.edit')}
                          </button>
                          <button
                            onClick={() => handleDeleteProvider(p)}
                            disabled={rowBusy}
                            className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable disabled:opacity-45"
                            title={l('删除提供商', 'Delete provider')}
                            aria-label={l(`删除 ${p.label}`, `Delete ${p.label}`)}
                          >
                            {isDeleting ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Trash2 size={12} />
                            )}
                          </button>
                        </div>
                      </div>
                    )
                  })}

                  {acpEntries.map(([id, cfg]) => {
                    const testSt = acpTestResults[id]
                    const isBuiltin = builtinAcpSet.has(id)
                    const isToggling = togglingAcpId === id
                    const isDeleting = deletingAcpId === id
                    const rowBusy = isToggling || isDeleting
                    return (
                      <div
                        key={`acp-${id}`}
                        className="py-3 flex flex-col gap-1.5"
                        style={{ borderBottom: '1px solid var(--desk-separator)' }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex items-center gap-2 flex-wrap">
                            <span className="font-semibold truncate">{cfg.label || `${id} (ACP)`}</span>
                            <span className="desk-chip">
                              {cfg.protocol === 'codex-app-server'
                                ? l('Codex 本地智能体', 'Codex Local Agent')
                                : l('ACP 本地智能体', 'Local ACP Agent')}
                            </span>
                            {isBuiltin && <span className="desk-chip">{l('默认内置', 'Built-in')}</span>}
                            <span className={`desk-chip ${cfg.enabled ? 'desk-chip-success' : ''}`}>
                              {cfg.enabled ? l('已开启', 'On') : l('已关闭', 'Off')}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <PillSwitch
                              checked={cfg.enabled}
                              onChange={(next) => void handleToggleAcpEnabled(id, next)}
                              ariaLabel={l(`启用 ${cfg.label || id}`, `Enable ${cfg.label || id}`)}
                              disabled={rowBusy}
                            />
                            <button
                              onClick={() => void handleTestAcp(id)}
                              disabled={testSt === 'testing' || rowBusy}
                              className="desk-btn desk-btn-sm desk-pressable disabled:opacity-45"
                            >
                              {testSt === 'testing' ? l('测试中...', 'Testing...') : l('测试连接', 'Test Connection')}
                            </button>
                            <button
                              onClick={() => openEditAcpModal(id, cfg)}
                              disabled={rowBusy}
                              className="desk-btn desk-btn-sm desk-pressable disabled:opacity-45"
                            >
                              {t('common.edit')}
                            </button>
                            {!isBuiltin && (
                              <button
                                onClick={() => handleDeleteAcp(id, cfg.label || id)}
                                disabled={rowBusy}
                                className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable disabled:opacity-45"
                                title={t('common.delete')}
                                aria-label={l(`删除 ${id}`, `Delete ${id}`)}
                              >
                                {isDeleting ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <Trash2 size={12} />
                                )}
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="text-[11px] font-mono truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                          {cfg.command || l('(未设置命令)', '(no command set)')} {(cfg.args ?? []).join(' ')}
                          {cfg.cwd ? ` · cwd: ${cfg.cwd}` : ''}
                        </div>
                        {testSt && testSt !== 'testing' && (
                          <div
                            className="text-[11px]"
                            role={testSt.ok ? 'status' : 'alert'}
                            style={{ color: testSt.ok ? 'var(--desk-success)' : 'var(--desk-danger)' }}
                          >
                            {testSt.ok
                              ? l(
                                  `连接成功：${testSt.agentName ?? id}${testSt.agentVersion ? ` v${testSt.agentVersion}` : ''}（ACP v${testSt.protocolVersion ?? '?'}）`,
                                  `Connected: ${testSt.agentName ?? id}${testSt.agentVersion ? ` v${testSt.agentVersion}` : ''} (ACP v${testSt.protocolVersion ?? '?'})`
                                )
                              : l(`连接失败：${testSt.error}`, `Connection failed: ${testSt.error}`)}
                          </div>
                        )}
                      </div>
                    )
                  })}

                  {providers.length === 0 && acpEntries.length === 0 && (
                    <div className="desk-empty text-center">
                      <div className="text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {l(
                          '还没有模型提供商或本地 ACP 智能体。添加一个提供商后即可在会话里选择模型。',
                          'No model providers or local ACP agents yet. Add a provider to pick models in conversations.'
                        )}
                      </div>
                      <button
                        onClick={openAddProviderModal}
                        className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                      >
                        <Plus size={12} /> {l('添加第一个提供商', 'Add your first provider')}
                      </button>
                    </div>
                  )}
                </div>
              </>
            )
          })()}

          {settingsTab === 'agents' && (() => {
            const acpEntries = Object.entries(agentConfig?.externalRuntimes ?? {}).filter(
              ([, cfg]) => isLocalAgentRuntimeConfig(cfg)
            )
            const selectedProviderValue = searchAgentBinding?.providerId
              ? `${searchAgentBinding.providerKind}:${searchAgentBinding.providerId}`
              : ''
            const availableModels = searchAgentModels?.models ?? []
            const currentModelValue = searchAgentBinding?.modelId ?? ''
            const hasModelInList = availableModels.some((m) => m.id === currentModelValue)
            const resolvedSearchReasoning = resolveReasoningForModel(
              searchAgentModels,
              currentModelValue
            )
            const effortOptions = buildSettingsReasoningOptions(
              resolvedSearchReasoning.options,
              resolvedSearchReasoning.current,
              l
            )
            const currentEffortValue = searchAgentBinding?.reasoningEffort ?? 'default'
            const effectiveEffortValue = resolveEffectiveSettingsEffort(
              effortOptions,
              currentEffortValue
            )

            const boundRouterId =
              searchAgentBinding?.routerId === undefined
                ? DEFAULT_SEARCH_ROUTER_ID
                : searchAgentBinding.routerId
            const isDirectSearchMode = boundRouterId === ''
            const boundRouter = boundRouterId
              ? routers.find((r) => r.id === boundRouterId)
              : undefined
            const boundRouterRuntimeText = (() => {
              if (!boundRouter) return null
              const enc = encodeRouterRuntime(boundRouter.runtime)
              if (enc) {
                const sep = enc.indexOf(':')
                const kind = enc.slice(0, sep)
                const pid = enc.slice(sep + 1)
                const label =
                  kind === 'acp'
                    ? agentConfig?.externalRuntimes?.[pid]?.label || pid
                    : providers.find((p) => p.id === pid)?.label || pid
                return `${kind === 'acp' ? 'ACP' : 'LLM'} · ${label}${boundRouter.runtime.modelId ? ` / ${formatAcpModelDisplay(boundRouter.runtime.modelId)}` : ''}`
              }
              if (boundRouter.id === DEFAULT_SEARCH_ROUTER_ID && searchAgentBinding?.providerId) {
                const label =
                  searchAgentBinding.providerKind === 'acp'
                    ? agentConfig?.externalRuntimes?.[searchAgentBinding.providerId]?.label ||
                      searchAgentBinding.providerId
                    : providers.find((p) => p.id === searchAgentBinding.providerId)?.label ||
                      searchAgentBinding.providerId
                return `${searchAgentBinding.providerKind === 'acp' ? 'ACP' : 'LLM'} · ${label}${searchAgentBinding.modelId ? ` / ${formatAcpModelDisplay(searchAgentBinding.modelId)}` : ''}`
              }
              return l('跟随全局默认模型', 'Follow global default model')
            })()

            /** 子智能体编辑表单；inline=true 时作为「当前项展开」嵌在该项卡片内。 */
            const renderSubagentForm = (inline: boolean) => {
              if (!subagentDraft) return null
              const subModels = subagentDraftModels?.models ?? []
              const hasSubModel = subModels.some((m) => m.id === subagentDraft.modelId)
              const resolvedSubReasoning = resolveReasoningForModel(
                subagentDraftModels,
                subagentDraft.modelId
              )
              const subEffortOpts = buildSettingsReasoningOptions(
                resolvedSubReasoning.options,
                resolvedSubReasoning.current,
                l
              )
              const effectiveSubEffort = resolveEffectiveSettingsEffort(
                subEffortOpts,
                subagentDraft.reasoningEffort
              )
              const canSaveSubagent = Boolean(
                subagentDraft.name.trim() && subagentDraft.providerEncoded.includes(':')
              )
              return (
                <div
                  className={
                    inline
                      ? 'flex flex-col gap-2.5 pt-2.5'
                      : 'desk-card p-3.5 flex flex-col gap-2.5'
                  }
                  style={inline ? { borderTop: '1px solid var(--desk-separator)' } : undefined}
                >
                  {!inline && (
                    <div className="font-semibold text-[12px]">
                      {subagentDraft.id
                        ? l('编辑子智能体', 'Edit Subagent')
                        : l('新建子智能体', 'New Subagent')}
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      aria-label={l('子智能体名称', 'Subagent name')}
                      className="desk-field h-8 text-[12px]"
                      placeholder={l('名称（如：代码诊断代理）', 'Name (e.g., Code Diagnostics)')}
                      value={subagentDraft.name}
                      onChange={(e) =>
                        setSubagentDraft((d) => (d ? { ...d, name: e.target.value } : d))
                      }
                    />
                    <select
                      aria-label={l('子智能体提供商', 'Subagent provider')}
                      className="desk-field h-8 text-[12px] py-0 px-2.5"
                      value={subagentDraft.providerEncoded}
                      onChange={(e) => {
                        const encoded = e.target.value
                        if (!encoded) {
                          // 清空模型：作废在途请求，避免慢响应把旧提供商的模型写回来
                          subagentDraftModelsSeqRef.current += 1
                          setLoadingSubagentDraftModels(false)
                          setSubagentDraft((d) =>
                            d
                              ? {
                                  ...d,
                                  providerEncoded: '',
                                  modelId: '',
                                  reasoningEffort: 'default',
                                }
                              : d
                          )
                          setSubagentDraftModels(null)
                          return
                        }
                        const sep = encoded.indexOf(':')
                        const kind = encoded.slice(0, sep) as 'llm' | 'acp'
                        const pid = encoded.slice(sep + 1)
                        const fallbackModel =
                          kind === 'llm'
                            ? providers.find((p) => p.id === pid)?.model ?? ''
                            : 'default'
                        setSubagentDraft((d) =>
                          d
                            ? {
                                ...d,
                                providerEncoded: encoded,
                                modelId: fallbackModel,
                                reasoningEffort: 'default',
                              }
                            : d
                        )
                        void loadModelsForSubagentDraft(encoded, fallbackModel, false).then(
                          (res) => {
                            if (!res || res.models.length === 0) return
                            const resolved = res.models.some((m) => m.id === fallbackModel)
                              ? fallbackModel
                              : res.currentModel &&
                                  res.models.some((m) => m.id === res.currentModel)
                                ? res.currentModel
                                : res.models[0].id
                            setSubagentDraft((d) =>
                              d && d.providerEncoded === encoded
                                ? { ...d, modelId: resolved }
                                : d
                            )
                          }
                        )
                      }}
                    >
                      <option value="">{l('选择提供商...', 'Select provider...')}</option>
                      <optgroup label={l('模型 API 提供商', 'Model API Providers')}>
                        {providers.map((p) => (
                          <option key={`sub-llm-${p.id}`} value={`llm:${p.id}`}>
                            {p.label}
                          </option>
                        ))}
                      </optgroup>
                      {acpEntries.length > 0 && (
                        <optgroup label={l('本地 ACP 智能体', 'Local ACP Agents')}>
                          {acpEntries.map(([id, cfg]) => (
                            <option key={`sub-acp-${id}`} value={`acp:${id}`}>
                              {cfg.label || `${id} (ACP)`}
                              {!cfg.enabled ? l('（未开启）', ' (Off)') : ''}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                  </div>

                  {subagentDraft.providerEncoded && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <select
                        aria-label={l('子智能体模型', 'Subagent model')}
                        className="desk-field h-8 text-[12px] py-0 px-2.5 flex-1 min-w-[160px] disabled:opacity-60"
                        disabled={loadingSubagentDraftModels}
                        value={subagentDraft.modelId}
                        onChange={(e) => {
                          const nextModel = e.target.value
                          setSubagentDraft((d) => (d ? { ...d, modelId: nextModel } : d))
                          void loadModelsForSubagentDraft(
                            subagentDraft.providerEncoded,
                            nextModel,
                            false,
                            true
                          ).then((res) => {
                            if (!res) return
                            const nextOpts = resolveReasoningForModel(res, nextModel).options
                            setSubagentDraft((d) =>
                              d &&
                              d.modelId === nextModel &&
                              d.reasoningEffort !== 'default' &&
                              !nextOpts.some((o) => o.id === d.reasoningEffort)
                                ? { ...d, reasoningEffort: 'default' }
                                : d
                            )
                          })
                        }}
                      >
                        {loadingSubagentDraftModels && (
                          <option value={subagentDraft.modelId}>
                            {l('正在加载模型...', 'Loading models...')}
                          </option>
                        )}
                        {!loadingSubagentDraftModels &&
                          subModels.length === 0 &&
                          !subagentDraft.modelId && (
                            <option value="">{l('暂无可用模型', 'No models available')}</option>
                          )}
                        {!hasSubModel && subagentDraft.modelId && (
                          <option value={subagentDraft.modelId}>
                            {formatAcpModelDisplay(subagentDraft.modelId)}
                          </option>
                        )}
                        {subModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {formatModelOptionLabel(m)}
                          </option>
                        ))}
                      </select>
                      {subEffortOpts.length > 0 && (
                        <>
                          <span
                            className="text-[11px] shrink-0 pl-1"
                            style={{ color: 'var(--desk-text-secondary)' }}
                          >
                            {l('思考强度', 'Reasoning')}
                          </span>
                          <select
                            aria-label={l('子智能体思考强度', 'Subagent reasoning effort')}
                            className="desk-field h-8 text-[12px] py-0 px-2.5 w-[112px] shrink-0"
                            value={effectiveSubEffort}
                            onChange={(e) =>
                              setSubagentDraft((d) =>
                                d ? { ...d, reasoningEffort: e.target.value } : d
                              )
                            }
                          >
                            {subEffortOpts.map((o) => (
                              <option key={o.id} value={o.id}>
                                {getReasoningOptionLabel(o, l)}
                              </option>
                            ))}
                          </select>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={loadingSubagentDraftModels}
                        onClick={() =>
                          void loadModelsForSubagentDraft(
                            subagentDraft.providerEncoded,
                            subagentDraft.modelId,
                            true
                          )
                        }
                        className="desk-btn desk-btn-sm desk-btn-icon desk-pressable shrink-0"
                        title={l('刷新模型列表', 'Refresh model list')}
                        aria-label={l('刷新子智能体模型列表', 'Refresh subagent model list')}
                      >
                        {loadingSubagentDraftModels ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <RefreshCw size={12} />
                        )}
                      </button>
                    </div>
                  )}

                  <textarea
                    aria-label={l('子智能体用途描述', 'Subagent purpose description')}
                    className="desk-field text-[12px] py-1.5 min-h-[60px] resize-y"
                    placeholder={l(
                      '用途描述（告诉路由 Agent 何时选择该子智能体，例如：负责仓库代码修改、Git 与 CI 失败排查）',
                      'Purpose description (guides Router Agents on when to pick this subagent, e.g., code editing, Git, and CI diagnostics)'
                    )}
                    value={subagentDraft.description}
                    onChange={(e) =>
                      setSubagentDraft((d) => (d ? { ...d, description: e.target.value } : d))
                    }
                  />

                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <label className="flex items-center gap-2 text-[11.5px] cursor-pointer select-none">
                      <PillSwitch
                        checked={subagentDraft.enabled}
                        ariaLabel={l('启用该子智能体', 'Enable this subagent')}
                        onChange={(next) =>
                          setSubagentDraft((d) => (d ? { ...d, enabled: next } : d))
                        }
                      />
                      <span>{l('启用', 'Enabled')}</span>
                    </label>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="desk-btn desk-btn-sm desk-pressable"
                        disabled={savingSubagent}
                        onClick={cancelSubagentDraft}
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        disabled={!canSaveSubagent || savingSubagent}
                        className="desk-btn desk-btn-sm desk-btn-primary desk-pressable disabled:opacity-50"
                        onClick={() => void handleSaveSubagentDraft()}
                      >
                        {savingSubagent && <Loader2 size={12} className="animate-spin" />}
                        {t('common.save')}
                      </button>
                    </div>
                  </div>
                </div>
              )
            }

            /** 路由编辑表单；inline=true 时作为「当前项展开」嵌在该项卡片内。 */
            const renderRouterForm = (inline: boolean) => {
              if (!routerDraft) return null
              return (
                <div
                  className={
                    inline
                      ? 'flex flex-col gap-2.5 pt-2.5'
                      : 'desk-card p-3.5 flex flex-col gap-2.5'
                  }
                  style={inline ? { borderTop: '1px solid var(--desk-separator)' } : undefined}
                >
                  {!inline && (
                    <div className="font-semibold text-[12px]">
                      {routerDraft.id ? l('编辑路由 Agent', 'Edit Router Agent') : l('新建路由 Agent', 'New Router Agent')}
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      aria-label={l('路由名称', 'Router name')}
                      className="desk-field h-8 text-[12px]"
                      placeholder={l('路由名称', 'Router name')}
                      value={routerDraft.name}
                      onChange={(e) =>
                        setRouterDraft((d) => (d ? { ...d, name: e.target.value } : d))
                      }
                    />
                    <input
                      aria-label={l('路由优先级', 'Router priority')}
                      className="desk-field h-8 text-[12px]"
                      type="number"
                      min={ROUTER_PRIORITY_MIN}
                      max={ROUTER_PRIORITY_MAX}
                      step={1}
                      placeholder={l('优先级', 'Priority')}
                      // 清空时保持 NaN（保存回落默认值），而不是静默变成 0
                      value={Number.isFinite(routerDraft.priority) ? routerDraft.priority : ''}
                      onChange={(e) => {
                        const raw = e.target.value
                        setRouterDraft((d) =>
                          d ? { ...d, priority: raw === '' ? Number.NaN : Number(raw) } : d
                        )
                      }}
                    />
                    <select
                      aria-label={l('路由工作区范围模式', 'Router workspace scope mode')}
                      className="desk-field h-8 text-[12px]"
                      value={routerDraft.scopeMode}
                      onChange={(e) =>
                        setRouterDraft((d) =>
                          d
                            ? {
                                ...d,
                                scopeMode: e.target.value as RouterWorkspaceScopeMode,
                              }
                            : d
                        )
                      }
                    >
                      <option value="all">{l('全部工作区 (all)', 'All workspaces (all)')}</option>
                      <option value="explicit">{l('指定 ID (explicit)', 'Explicit IDs (explicit)')}</option>
                      <option value="tags">{l('按标签 (tags)', 'By tags (tags)')}</option>
                      <option value="path-glob">{l('按路径 (path-glob)', 'By path glob (path-glob)')}</option>
                      <option value="owned">{l('仅自有 (owned)', 'Owned only (owned)')}</option>
                    </select>
                    <select
                      aria-label={l('路由会话策略', 'Router session strategy')}
                      className="desk-field h-8 text-[12px]"
                      value={routerDraft.sessionStrategy}
                      onChange={(e) =>
                        setRouterDraft((d) =>
                          d
                            ? {
                                ...d,
                                sessionStrategy: e.target.value as
                                  | 'persistent'
                                  | 'per-trigger'
                                  | 'per-correlation',
                              }
                            : d
                        )
                      }
                    >
                      <option value="persistent">{l('持久化会话 (persistent)', 'Persistent session (persistent)')}</option>
                      <option value="per-trigger">{l('按触发新建 (per-trigger)', 'New per trigger (per-trigger)')}</option>
                      <option value="per-correlation">{l('按关联复用 (per-correlation)', 'Reuse by correlation (per-correlation)')}</option>
                    </select>
                  </div>
                  {routerDraft.scopeMode !== 'all' && routerDraft.scopeMode !== 'owned' && (
                    <div className="flex flex-col gap-1">
                      <input
                        aria-label={l('路由范围目标', 'Router scope targets')}
                        className="desk-field h-8 text-[12px]"
                        placeholder={l(
                          '范围目标（逗号分隔 workspaceIds / tags / pathPatterns）',
                          'Scope targets (comma-separated workspaceIds / tags / pathPatterns)'
                        )}
                        value={routerDraft.scopeTargets}
                        onChange={(e) =>
                          setRouterDraft((d) =>
                            d ? { ...d, scopeTargets: e.target.value } : d
                          )
                        }
                      />
                      {routerDraft.scopeTargets.trim() === '' && (
                        <div className="text-[10.5px]" style={{ color: 'var(--desk-warning)' }}>
                          {l(
                            '当前范围模式需要至少一个目标，否则该路由不会匹配任何工作区，保存时会被拦截。',
                            'This scope mode needs at least one target; otherwise the router matches no workspace and saving is blocked.'
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {(() => {
                    const draftModels = routerDraftModels?.models ?? []
                    const hasDraftModel = draftModels.some(
                      (m) => m.id === routerDraft.modelId
                    )
                    const resolvedDraftReasoning = resolveReasoningForModel(
                      routerDraftModels,
                      routerDraft.modelId
                    )
                    const draftEffortOpts = buildSettingsReasoningOptions(
                      resolvedDraftReasoning.options,
                      resolvedDraftReasoning.current,
                      l
                    )
                    const effectiveDraftEffort = resolveEffectiveSettingsEffort(
                      draftEffortOpts,
                      routerDraft.reasoningEffort
                    )
                    const usesAcpDirect =
                      routerDraft.providerEncoded.startsWith('acp:') ||
                      (!routerDraft.providerEncoded &&
                        routerDraft.id === DEFAULT_SEARCH_ROUTER_ID &&
                        searchAgentBinding?.providerKind === 'acp')
                    return (
                      <div className="flex flex-col gap-1.5">
                        <div className="text-[11px] font-medium" style={{ color: 'var(--desk-text-secondary)' }}>
                          {l('模型供应商与模型', 'Model Provider & Model')}
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <select
                            aria-label={l('路由模型供应商', 'Router model provider')}
                            className="desk-field h-8 text-[12px] py-0 px-2.5 min-w-[200px]"
                            value={routerDraft.providerEncoded}
                            onChange={(e) => {
                              const encoded = e.target.value
                              if (!encoded) {
                                // 清空模型：作废在途请求，避免慢响应把旧提供商的模型 / 技能写回来
                                routerDraftModelsSeqRef.current += 1
                                routerSkillsSeqRef.current += 1
                                setLoadingRouterDraftModels(false)
                                setLoadingRouterSkills(false)
                                setRouterDraft((d) =>
                                  d
                                    ? {
                                        ...d,
                                        providerEncoded: '',
                                        modelId: '',
                                        reasoningEffort: 'default',
                                      }
                                    : d
                                )
                                setRouterDraftModels(null)
                                return
                              }
                              const sep = encoded.indexOf(':')
                              const kind = encoded.slice(0, sep) as 'llm' | 'acp'
                              const pid = encoded.slice(sep + 1)
                              const fallbackModel =
                                kind === 'llm'
                                  ? providers.find((p) => p.id === pid)?.model ?? ''
                                  : 'default'
                              setRouterDraft((d) =>
                                d
                                  ? {
                                      ...d,
                                      providerEncoded: encoded,
                                      modelId: fallbackModel,
                                      reasoningEffort: 'default',
                                    }
                                  : d
                              )
                              void loadModelsForRouterDraft(encoded, fallbackModel, false).then(
                                (res) => {
                                  if (!res || res.models.length === 0) return
                                  const resolved = res.models.some((m) => m.id === fallbackModel)
                                    ? fallbackModel
                                    : res.currentModel &&
                                        res.models.some((m) => m.id === res.currentModel)
                                      ? res.currentModel
                                      : res.models[0].id
                                  setRouterDraft((d) =>
                                    d && d.providerEncoded === encoded
                                      ? { ...d, modelId: resolved }
                                      : d
                                  )
                                }
                              )
                            }}
                          >
                            <option value="">
                              {l('跟随默认模型（无单独指定）', 'Follow default model (unassigned)')}
                            </option>
                            <optgroup label={l('模型 API 提供商', 'Model API Providers')}>
                              {providers.map((p) => (
                                <option key={`r-opt-llm-${p.id}`} value={`llm:${p.id}`}>
                                  {p.label}
                                </option>
                              ))}
                            </optgroup>
                            {acpEntries.length > 0 && (
                              <optgroup label={l('本地 ACP 智能体', 'Local ACP Agents')}>
                                {acpEntries.map(([id, cfg]) => (
                                  <option key={`r-opt-acp-${id}`} value={`acp:${id}`}>
                                    {cfg.label || `${id} (ACP)`}
                                    {!cfg.enabled ? l('（未开启）', ' (Off)') : ''}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>

                          {routerDraft.providerEncoded && (
                            <>
                              <select
                                aria-label={l('路由模型', 'Router model')}
                                className="desk-field h-8 text-[12px] py-0 px-2.5 flex-1 min-w-[140px] disabled:opacity-60"
                                value={routerDraft.modelId}
                                disabled={loadingRouterDraftModels}
                                onChange={(e) => {
                                  const nextModel = e.target.value
                                  setRouterDraft((d) =>
                                    d ? { ...d, modelId: nextModel } : d
                                  )
                                  void loadModelsForRouterDraft(
                                    routerDraft.providerEncoded,
                                    nextModel,
                                    false,
                                    true
                                  ).then((res) => {
                                    if (!res) return
                                    const nextOpts = resolveReasoningForModel(res, nextModel).options
                                    setRouterDraft((d) =>
                                      d &&
                                      d.modelId === nextModel &&
                                      d.reasoningEffort !== 'default' &&
                                      !nextOpts.some((o) => o.id === d.reasoningEffort)
                                        ? { ...d, reasoningEffort: 'default' }
                                        : d
                                    )
                                  })
                                }}
                              >
                                {loadingRouterDraftModels && (
                                  <option value={routerDraft.modelId}>
                                    {l('正在加载模型...', 'Loading models...')}
                                  </option>
                                )}
                                {!loadingRouterDraftModels &&
                                  draftModels.length === 0 &&
                                  !routerDraft.modelId && (
                                    <option value="">{l('暂无可用模型', 'No models available')}</option>
                                  )}
                                {!hasDraftModel && routerDraft.modelId && (
                                  <option value={routerDraft.modelId}>
                                    {formatAcpModelDisplay(routerDraft.modelId)}
                                  </option>
                                )}
                                {draftModels.map((m) => (
                                  <option key={m.id} value={m.id}>
                                    {formatModelOptionLabel(m)}
                                  </option>
                                ))}
                              </select>
                              {draftEffortOpts.length > 0 && (
                                <select
                                  aria-label={l('路由思考强度', 'Router reasoning effort')}
                                  className="desk-field h-8 text-[12px] py-0 px-2.5 w-[108px] shrink-0"
                                  value={effectiveDraftEffort}
                                  onChange={(e) =>
                                    setRouterDraft((d) =>
                                      d ? { ...d, reasoningEffort: e.target.value } : d
                                    )
                                  }
                                >
                                  {draftEffortOpts.map((o) => (
                                    <option key={o.id} value={o.id}>
                                      {getReasoningOptionLabel(o, l)}
                                    </option>
                                  ))}
                                </select>
                              )}
                              <button
                                type="button"
                                disabled={loadingRouterDraftModels}
                                onClick={() =>
                                  void loadModelsForRouterDraft(
                                    routerDraft.providerEncoded,
                                    routerDraft.modelId,
                                    true
                                  )
                                }
                                className="desk-btn desk-btn-sm desk-btn-icon desk-pressable shrink-0"
                                title={l('刷新模型列表', 'Refresh model list')}
                                aria-label={l('刷新路由模型列表', 'Refresh router model list')}
                              >
                                {loadingRouterDraftModels ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <RefreshCw size={12} />
                                )}
                              </button>
                            </>
                          )}
                        </div>
                        {usesAcpDirect && (
                          <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            {l(
                              '提示：当前路由将通过内置本地 MCP 桥接向外部 ACP 智能体注入允许的宿主工具（如 router.* 编排工具），并继续受作用域与审批策略管控。',
                              'Note: This router exposes allowed host tools (such as router.* orchestration tools) to the external ACP agent via the built-in local MCP bridge, still governed by scope and approval policies.'
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })()}
                  <input
                    aria-label={l('路由工具白名单', 'Router tool allowlist')}
                    className="desk-field h-8 text-[12px]"
                    placeholder={l('工具白名单（逗号分隔，默认 router.*, widget.*, plugin.*）', 'Tool allowlist (comma-separated, default router.*, widget.*, plugin.*)')}
                    value={routerDraft.toolAllow}
                    onChange={(e) =>
                      setRouterDraft((d) => (d ? { ...d, toolAllow: e.target.value } : d))
                    }
                  />
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11.5px]">
                    <label className="flex items-center gap-1.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={routerDraft.includeDesktopTools}
                        onChange={(e) =>
                          setRouterDraft((d) =>
                            d ? { ...d, includeDesktopTools: e.target.checked } : d
                          )
                        }
                      />
                      <span>{l('内置桌面/挂件/记忆工具 (includeDesktopTools)', 'Built-in desktop/widget/memory tools (includeDesktopTools)')}</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={routerDraft.includePluginTools}
                        onChange={(e) =>
                          setRouterDraft((d) =>
                            d ? { ...d, includePluginTools: e.target.checked } : d
                          )
                        }
                      />
                      <span>{l('插件工具 (includePluginTools)', 'Plugin tools (includePluginTools)')}</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={routerDraft.includeMcpTools}
                        onChange={(e) =>
                          setRouterDraft((d) =>
                            d ? { ...d, includeMcpTools: e.target.checked } : d
                          )
                        }
                      />
                      <span>{l('外部 MCP 工具 (includeMcpTools)', 'External MCP tools (includeMcpTools)')}</span>
                    </label>
                  </div>
                  <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                    {l(
                      '提示：启用上述开关后，还需在上方工具白名单包含对应前缀（如 ',
                      'Note: After enabling the toggles above, also include the matching prefixes in the tool allowlist (e.g. '
                    )}
                    <code>desktop.*, widget.*, plugin.*, memory.*, mcp.*</code>
                    {l(' 或 ', ' or ')}
                    <code>*</code>
                    {l('），对应工具与内置指引技能才会解锁。', ') to unlock those tools and built-in guide skills.')}
                  </div>
                  <label className="flex items-center gap-2 text-[11.5px] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={routerDraft.allowCreateWorkspace}
                      onChange={(e) =>
                        setRouterDraft((d) =>
                          d ? { ...d, allowCreateWorkspace: e.target.checked } : d
                        )
                      }
                    />
                    <span>{l('允许该路由新建工作区', 'Allow this router to create workspaces')}</span>
                  </label>
                  <div
                    className="rounded-lg p-2.5 flex flex-col gap-1.5"
                    style={{
                      background: 'var(--desk-bg-control)',
                      border: '1px solid var(--desk-separator)',
                    }}
                  >
                    <label className="flex items-center gap-2 text-[11.5px] font-medium cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={routerDraft.memoryPolicy.enabled}
                        onChange={(e) =>
                          setRouterDraft((d) =>
                            d
                              ? {
                                  ...d,
                                  memoryPolicy: {
                                    ...d.memoryPolicy,
                                    enabled: e.target.checked,
                                  },
                                }
                              : d
                          )
                        }
                      />
                      <span>{l('启用长期记忆策略（与右侧记忆抽屉共用，最多 20 行）', 'Enable long-term memory policy (shared with memory drawer, max 20 lines)')}</span>
                    </label>
                    {routerDraft.memoryPolicy.enabled && (
                      <div className="pl-5 flex flex-col gap-1 text-[11px]">
                        <label className="flex items-center gap-2 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={routerDraft.memoryPolicy.injectOnNewSession}
                            onChange={(e) =>
                              setRouterDraft((d) =>
                                d
                                  ? {
                                      ...d,
                                      memoryPolicy: {
                                        ...d.memoryPolicy,
                                        injectOnNewSession: e.target.checked,
                                      },
                                    }
                                  : d
                              )
                            }
                          />
                          <span>{l('新建路由会话时自动注入并锁定记忆快照', 'Auto-inject and lock a memory snapshot for new router sessions')}</span>
                        </label>
                        <label className="flex items-center gap-2 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={routerDraft.memoryPolicy.distillOnReset}
                            onChange={(e) =>
                              setRouterDraft((d) =>
                                d
                                  ? {
                                      ...d,
                                      memoryPolicy: {
                                        ...d.memoryPolicy,
                                        distillOnReset: e.target.checked,
                                      },
                                    }
                                  : d
                              )
                            }
                          />
                          <span>{l('使用 /new、/clear 或新建路由会话时后台提炼更新记忆', 'Distill and update memory in the background on /new, /clear, or new router session')}</span>
                        </label>
                      </div>
                    )}
                  </div>
                  <div
                    className="rounded-lg p-2.5 flex flex-col gap-2"
                    style={{
                      background: 'var(--desk-bg-control)',
                      border: '1px solid var(--desk-separator)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <label className="flex items-center gap-2 text-[11.5px] font-medium cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={routerDraft.skillPolicy.enabled}
                          onChange={(e) =>
                            setRouterDraft((d) =>
                              d
                                ? {
                                    ...d,
                                    skillPolicy: {
                                      ...d.skillPolicy,
                                      enabled: e.target.checked,
                                    },
                                  }
                                : d
                            )
                          }
                        />
                        <span>{l('启用路由技能系统（按需加载工具使用指引与自定义技能）', 'Enable router skills system (load tool guides and custom skills on demand)')}</span>
                      </label>
                      <button
                        type="button"
                        disabled={reloadingSkills}
                        onClick={() => void handleReloadRouterSkills()}
                        className="desk-btn desk-btn-sm desk-pressable shrink-0"
                      >
                        <RefreshCw size={11} className={reloadingSkills ? 'animate-spin' : undefined} />
                        <span>{l('重新扫描', 'Rescan')}</span>
                      </button>
                    </div>
                    <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l('自定义技能目录：', 'Custom skills directory: ')}
                      <code>userdata/agent/skills/&lt;skill-id&gt;/SKILL.md</code>
                    </div>
                    {routerDraft.skillPolicy.enabled && (
                      <input
                        aria-label={l('技能白名单', 'Skill allowlist')}
                        className="desk-field h-7 text-[11px] font-mono"
                        placeholder={l(
                          '技能白名单（逗号分隔的技能 ID，留空 = 允许全部）',
                          'Skill allowlist (comma-separated skill IDs; blank = allow all)'
                        )}
                        value={
                          skillAllowInput ?? (routerDraft.skillPolicy.allow ?? []).join(', ')
                        }
                        onChange={(e) => {
                          const raw = e.target.value
                          setSkillAllowInput(raw)
                          const list = raw
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean)
                          setRouterDraft((d) =>
                            d
                              ? {
                                  ...d,
                                  skillPolicy: {
                                    ...d.skillPolicy,
                                    allow: list.length > 0 ? list : undefined,
                                  },
                                }
                              : d
                          )
                        }}
                      />
                    )}
                    {routerDraft.skillPolicy.enabled && (
                      <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {l(
                          '勾选 = 允许该技能；标记「不在白名单」的技能需先加入上方白名单才可勾选。',
                          'Checked = allowed. Skills marked "Not in allowlist" must be added to the allowlist above before they can be checked.'
                        )}
                      </div>
                    )}
                    {routerDraft.skillPolicy.enabled && loadingRouterSkills && (
                      <div
                        className="flex items-center gap-1.5 text-[10.5px]"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        <Loader2 size={11} className="animate-spin" />
                        {l('正在按当前草稿预览可用技能...', 'Previewing skills for the current draft...')}
                      </div>
                    )}
                    {routerDraft.skillPolicy.enabled && routerSkills.length > 0 && (
                      <div className="flex flex-col gap-1 max-h-[200px] overflow-y-auto pr-0.5">
                        {routerSkills.map((sk) => {
                          const deniedSet = new Set(routerDraft.skillPolicy.deny ?? [])
                          // 「不在白名单」的技能实际不可用：显示为未勾选且不可勾选，避免与真实策略不一致
                          const notAllowed = sk.disabledReason === 'not-allowed'
                          const checked = !notAllowed && !deniedSet.has(sk.id)
                          const reasonLabel =
                            sk.disabledReason === 'tools-unavailable'
                              ? l('未放行对应工具', 'Required tools not allowed')
                              : sk.disabledReason === 'router-mismatch'
                                ? l('不适用此路由', 'Not applicable to this router')
                                : sk.disabledReason === 'not-allowed'
                                  ? l('不在白名单', 'Not in allowlist')
                                  : sk.disabledReason === 'policy-disabled'
                                    ? l('策略已关闭', 'Disabled by policy')
                                    : null
                          return (
                            <label
                              key={sk.id}
                              className={`flex items-start gap-2 rounded-md px-2 py-1.5 select-none ${
                                notAllowed ? 'cursor-not-allowed' : 'cursor-pointer'
                              }`}
                              style={{
                                background: 'var(--desk-bg-raised)',
                                border: '1px solid var(--desk-border)',
                                opacity: sk.disabledReason === 'tools-unavailable' || notAllowed ? 0.72 : 1,
                              }}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5 shrink-0"
                                checked={checked}
                                disabled={notAllowed}
                                aria-label={l(`允许技能 ${sk.name}`, `Allow skill ${sk.name}`)}
                                onChange={(e) => {
                                  const nextDenied = new Set(routerDraft.skillPolicy.deny ?? [])
                                  if (e.target.checked) nextDenied.delete(sk.id)
                                  else nextDenied.add(sk.id)
                                  setRouterDraft((d) =>
                                    d
                                      ? {
                                          ...d,
                                          skillPolicy: {
                                            ...d.skillPolicy,
                                            deny: Array.from(nextDenied),
                                          },
                                        }
                                      : d
                                  )
                                }}
                              />
                              <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-[11.5px] font-medium">{sk.name}</span>
                                  <code
                                    className="text-[10px]"
                                    style={{ color: 'var(--desk-text-secondary)' }}
                                  >
                                    {sk.id}
                                  </code>
                                  <span className="desk-chip">
                                    {sk.source === 'user' ? l('自定义', 'Custom') : l('内置', 'Built-in')}
                                  </span>
                                  {reasonLabel && (
                                    <span className="desk-chip desk-chip-warning">{reasonLabel}</span>
                                  )}
                                </div>
                                <div
                                  className="text-[10.5px] leading-snug"
                                  style={{ color: 'var(--desk-text-secondary)' }}
                                >
                                  {sk.description}
                                </div>
                              </div>
                            </label>
                          )
                        })}
                      </div>
                    )}
                  </div>
                  <textarea
                    rows={3}
                    aria-label={l('路由 System Prompt', 'Router System Prompt')}
                    className="desk-field text-[12px]"
                    placeholder={l('路由 System Prompt', 'Router System Prompt')}
                    value={routerDraft.systemPrompt}
                    onChange={(e) =>
                      setRouterDraft((d) =>
                        d ? { ...d, systemPrompt: e.target.value } : d
                      )
                    }
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      className="desk-btn desk-btn-sm"
                      disabled={savingRouter}
                      onClick={cancelRouterDraft}
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      className="desk-btn desk-btn-sm desk-btn-primary disabled:opacity-50"
                      disabled={savingRouter}
                      onClick={() => void handleSaveRouterDraft()}
                    >
                      {savingRouter && <Loader2 size={12} className="animate-spin" />}
                      {l('保存路由', 'Save Router')}
                    </button>
                  </div>
                </div>
              )
            }

            return (
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-md)' }}>
                      {l('智能体绑定', 'Agent Bindings')}
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l(
                        '设置 Spotlight 搜索提问由路由 Agent 接管，或直接绑定模型运行',
                        'Route Spotlight queries through a Router Agent or run directly with a selected model'
                      )}
                    </div>
                  </div>
                </div>

                <div className="desk-card px-4 py-3 flex flex-col gap-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-[220px] flex-1 basis-[240px]">
                      <div
                        className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                        style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
                      >
                        <Search size={15} />
                      </div>
                      <div className="min-w-0">
                        <div className="font-semibold text-[12.5px]">
                          {l('Spotlight 搜索入口', 'Spotlight Search Entry')}
                        </div>
                        <div className="text-[11px] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                          {l(
                            'Spotlight (Alt + 空格) 中按 Ctrl + Enter 发起提问时使用',
                            'Used when asking a question with Ctrl + Enter in Spotlight (Alt + Space)'
                          )}
                        </div>
                      </div>
                    </div>

                    <select
                      aria-label={l('Spotlight 搜索执行方式', 'Spotlight search target')}
                      value={boundRouterId}
                      disabled={savingSearchBinding}
                      onChange={(e) => void handleChangeSearchRouter(e.target.value)}
                      className="desk-field h-8 text-[12px] py-0 px-2.5 min-w-[220px] shrink-0 disabled:opacity-60"
                    >
                      <option value="">{l('不使用路由（直连模型）', 'No router (direct model)')}</option>
                      {routers.map((r) => (
                        <option key={`sr-${r.id}`} value={r.id}>
                          {r.name}
                          {!r.enabled ? l('（已停用）', ' (Disabled)') : ''}
                        </option>
                      ))}
                    </select>
                  </div>

                  {!isDirectSearchMode ? (
                    <div
                      className="text-[11px] flex flex-wrap items-center gap-x-2 gap-y-1 pt-2 border-t"
                      style={{
                        borderColor: 'var(--desk-separator)',
                        color: 'var(--desk-text-secondary)',
                      }}
                    >
                      {boundRouterRuntimeText && (
                        <span className="desk-chip">{boundRouterRuntimeText}</span>
                      )}
                      <span>
                        {l(
                          '可在下方「路由 Agent 管理」中直接编辑该路由配置。',
                          'Edit this router directly in "Router Agent Management" below.'
                        )}
                      </span>
                    </div>
                  ) : (
                    <div
                      className="flex flex-col gap-2 pt-2 border-t"
                      style={{ borderColor: 'var(--desk-separator)' }}
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <select
                          aria-label={l('搜索智能体提供商', 'Search agent provider')}
                          value={selectedProviderValue}
                          disabled={savingSearchBinding}
                          onChange={(e) => void handleChangeSearchProvider(e.target.value)}
                          className="desk-field h-8 text-[12px] py-0 px-2.5 w-[190px] shrink-0 disabled:opacity-60"
                        >
                          <option value="">{l('选择提供商...', 'Select provider...')}</option>
                          <optgroup label={l('模型 API 提供商', 'Model API Providers')}>
                            {providers.map((p) => (
                              <option key={`opt-llm-${p.id}`} value={`llm:${p.id}`}>
                                {p.label}
                              </option>
                            ))}
                          </optgroup>
                          {acpEntries.length > 0 && (
                            <optgroup label={l('本地 ACP 智能体', 'Local ACP Agents')}>
                              {acpEntries.map(([id, cfg]) => (
                                <option key={`opt-acp-${id}`} value={`acp:${id}`}>
                                  {cfg.label || `${id} (ACP)`}
                                  {!cfg.enabled ? l('（未开启）', ' (Off)') : ''}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </select>

                        {selectedProviderValue && (
                          <>
                            <select
                              aria-label={l('搜索智能体模型', 'Search agent model')}
                              value={currentModelValue}
                              disabled={loadingSearchModels || savingSearchBinding}
                              onChange={(e) => void handleChangeSearchModel(e.target.value)}
                              className="desk-field h-8 text-[12px] py-0 px-2.5 flex-1 min-w-[140px] disabled:opacity-60"
                            >
                              {(loadingSearchModels || savingSearchBinding) && (
                                <option value={currentModelValue}>
                                  {l('正在加载模型...', 'Loading models...')}
                                </option>
                              )}
                              {!loadingSearchModels &&
                                !savingSearchBinding &&
                                availableModels.length === 0 &&
                                !currentModelValue && (
                                  <option value="">{l('暂无可用模型', 'No models available')}</option>
                                )}
                              {!hasModelInList && currentModelValue && (
                                <option value={currentModelValue}>
                                  {formatAcpModelDisplay(currentModelValue)}
                                </option>
                              )}
                              {availableModels.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {formatModelOptionLabel(m)}
                                </option>
                              ))}
                            </select>
                            {effortOptions.length > 0 && (
                              <>
                                <span
                                  className="text-[11px] shrink-0 pl-1"
                                  style={{ color: 'var(--desk-text-secondary)' }}
                                >
                                  {l('思考强度', 'Reasoning')}
                                </span>
                                <select
                                  aria-label={l('搜索智能体思考强度', 'Search agent reasoning effort')}
                                  title={l('思考强度', 'Reasoning effort')}
                                  value={effectiveEffortValue}
                                  disabled={savingSearchBinding}
                                  onChange={(e) => void handleChangeSearchReasoning(e.target.value)}
                                  className="desk-field h-8 text-[12px] py-0 px-2.5 w-[112px] shrink-0 disabled:opacity-60"
                                >
                                  {effortOptions.map((o) => (
                                    <option key={o.id} value={o.id}>
                                      {getReasoningOptionLabel(o, l)}
                                    </option>
                                  ))}
                                </select>
                              </>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                searchAgentBinding &&
                                void loadModelsForSearchBinding(searchAgentBinding, true)
                              }
                              disabled={loadingSearchModels || savingSearchBinding}
                              className="desk-btn desk-btn-sm desk-btn-icon desk-pressable shrink-0"
                              title={l('刷新模型列表', 'Refresh model list')}
                              aria-label={l('刷新模型列表', 'Refresh model list')}
                            >
                              {loadingSearchModels || savingSearchBinding ? (
                                <Loader2 size={12} className="animate-spin" />
                              ) : (
                                <RefreshCw size={12} />
                              )}
                            </button>
                          </>
                        )}
                      </div>

                      {searchAgentModels?.error && (
                        <div className="text-[11px]" style={{ color: 'var(--desk-warning)' }}>
                          {l(
                            `拉取模型提示：${searchAgentModels.error}`,
                            `Model fetch notice: ${searchAgentModels.error}`
                          )}
                        </div>
                      )}
                      {selectedProviderValue &&
                        !loadingSearchModels &&
                        !savingSearchBinding &&
                        searchAgentModels && (
                          <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            {l('模型来源：', 'Model source: ')}
                            {searchAgentModels.source === 'endpoint'
                              ? l('API 实时获取', 'Live from API')
                              : searchAgentModels.source === 'acp'
                                ? l('ACP 智能体上报', 'Reported by ACP agent')
                                : l('内置目录 / 默认值', 'Built-in catalog / default')}
                          </div>
                        )}
                    </div>
                  )}
                  <SettingsNoticeBar
                    notice={searchAgentNotice.notice}
                    onDismiss={searchAgentNotice.clear}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 pt-2">
                  <div>
                    <div className="font-semibold">{l('子智能体设置', 'Subagent Profiles')}</div>
                    <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l(
                        '配置可被路由 Agent 创建和调度的子智能体（提供商、模型、思考强度与用途描述）；路由创建的子智能体只能从这里选择',
                        'Configure subagents that Router Agents can create and dispatch (provider, model, reasoning effort, and purpose); routers can only pick from this list'
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable shrink-0"
                    onClick={() => {
                      const defaultProvider =
                        providers.find((p) => p.enabled !== false) ?? providers[0]
                      const encoded = defaultProvider ? `llm:${defaultProvider.id}` : ''
                      const defaultModel = defaultProvider?.model ?? ''
                      openSubagentDraft(
                        {
                          name: '',
                          description: '',
                          providerEncoded: encoded,
                          modelId: defaultModel,
                          reasoningEffort: 'default',
                          enabled: true,
                        },
                        false
                      )
                    }}
                  >
                    <Plus size={12} /> {l('新建子智能体', 'New Subagent')}
                  </button>
                </div>

                {subagentsList.length === 0 && !subagentDraft && (
                  <div
                    className="desk-card px-4 py-3 text-[11.5px]"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    {l(
                      '尚未配置任何子智能体。添加后，路由 Agent 将根据用途描述从中选择并创建子会话。',
                      'No subagent profiles configured yet. Once added, Router Agents will pick from them by purpose when creating child sessions.'
                    )}
                  </div>
                )}

                {subagentsList.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {subagentsList.map((sub) => {
                      const provLabel =
                        sub.providerKind === 'acp'
                          ? agentConfig?.externalRuntimes?.[sub.providerId]?.label || sub.providerId
                          : providers.find((p) => p.id === sub.providerId)?.label || sub.providerId
                      const effortLabel =
                        sub.reasoningEffort && sub.reasoningEffort !== 'default'
                          ? sub.reasoningEffort
                          : l('默认', 'Default')
                      const isEditing = subagentDraft?.id === sub.id
                      return (
                        <div
                          key={sub.id}
                          className="desk-card px-3.5 py-2.5 flex flex-col gap-2.5"
                          style={{
                            borderColor: isEditing ? 'var(--desk-border-active)' : undefined,
                          }}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1 flex flex-col gap-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-semibold text-[12.5px] truncate">{sub.name}</span>
                                <span className="desk-chip">
                                  {sub.providerKind === 'acp' ? 'ACP' : 'LLM'} · {provLabel}
                                </span>
                                {sub.modelId && (
                                  <span className="desk-chip">
                                    {formatAcpModelDisplay(sub.modelId)}
                                  </span>
                                )}
                                {sub.reasoningEffort && sub.reasoningEffort !== 'default' && (
                                  <span className="desk-chip">
                                    {l('思考', 'Reasoning')}: {effortLabel}
                                  </span>
                                )}
                              </div>
                              {sub.description && (
                                <div
                                  className="text-[11px] leading-snug"
                                  style={{ color: 'var(--desk-text-secondary)' }}
                                >
                                  {sub.description}
                                </div>
                              )}
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <PillSwitch
                                checked={sub.enabled !== false}
                                ariaLabel={l(`启用子智能体 ${sub.name}`, `Enable subagent ${sub.name}`)}
                                disabled={togglingSubagentId === sub.id}
                                onChange={(next) => void handleToggleSubagent(sub.id, next)}
                              />
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm desk-pressable"
                                aria-expanded={isEditing}
                                onClick={() => {
                                  if (isEditing) {
                                    // 已展开：再点一次收起（等价于表单里的「取消」）
                                    cancelSubagentDraft()
                                    return
                                  }
                                  const encoded = `${sub.providerKind}:${sub.providerId}`
                                  openSubagentDraft(
                                    {
                                      id: sub.id,
                                      name: sub.name,
                                      description: sub.description,
                                      providerEncoded: encoded,
                                      modelId: sub.modelId,
                                      reasoningEffort: sub.reasoningEffort ?? 'default',
                                      enabled: sub.enabled !== false,
                                    },
                                    Boolean(sub.modelId)
                                  )
                                }}
                              >
                                {isEditing ? l('收起', 'Collapse') : t('common.edit')}
                              </button>
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                                aria-label={l(`删除子智能体 ${sub.name}`, `Delete subagent ${sub.name}`)}
                                disabled={deletingSubagentId === sub.id}
                                onClick={() => handleDeleteSubagent(sub)}
                              >
                                {deletingSubagentId === sub.id ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <Trash2 size={12} />
                                )}
                              </button>
                            </div>
                          </div>
                          {isEditing && (
                            <>
                              <SettingsNoticeBar
                                notice={subagentNotice.notice}
                                onDismiss={subagentNotice.clear}
                              />
                              {renderSubagentForm(true)}
                            </>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {(!subagentDraft || subagentDraft.id === undefined) && (
                  <SettingsNoticeBar
                    notice={subagentNotice.notice}
                    onDismiss={subagentNotice.clear}
                  />
                )}

                {subagentDraft && subagentDraft.id === undefined && renderSubagentForm(false)}

                <div className="flex items-center justify-between gap-2 pt-2">
                  <div>
                    <div className="font-semibold">{l('路由 Agent 管理', 'Router Agent Management')}</div>
                    <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l(
                        '配置多个带工作区范围隔离的路由 Agent、触发器（git.local / github.repo / 插件）与调度历史',
                        'Configure workspace-scoped Router Agents, triggers (git.local / github.repo / plugins), and dispatch history'
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setShowDispatchHistory((v) => !v)}
                      className="desk-btn desk-btn-sm desk-pressable"
                      aria-expanded={showDispatchHistory}
                    >
                      {showDispatchHistory
                        ? l('隐藏历史', 'Hide History')
                        : l(
                            `全局调度历史 (${routerDispatches.length})`,
                            `Global History (${routerDispatches.length})`
                          )}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        openRouterDraft(
                          {
                            name: '',
                            description: '',
                            enabled: true,
                            priority: ROUTER_PRIORITY_FALLBACK,
                            providerEncoded: '',
                            modelId: '',
                            reasoningEffort: 'default',
                            scopeMode: 'explicit',
                            scopeTargets: '',
                            allowCreateWorkspace: false,
                            sessionStrategy: 'persistent',
                            toolAllow: DEFAULT_ROUTER_TOOL_POLICY.allow.join(', '),
                            includeDesktopTools: Boolean(DEFAULT_ROUTER_TOOL_POLICY.includeDesktopTools),
                            includePluginTools: Boolean(DEFAULT_ROUTER_TOOL_POLICY.includePluginTools),
                            includeMcpTools: Boolean(DEFAULT_ROUTER_TOOL_POLICY.includeMcpTools),
                            memoryPolicy: { ...DEFAULT_CUSTOM_ROUTER_MEMORY_POLICY },
                            skillPolicy: { ...DEFAULT_ROUTER_SKILL_POLICY },
                            systemPrompt: '',
                          },
                          false
                        )
                      }
                      className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                    >
                      <Plus size={12} /> {l('新建路由', 'New Router')}
                    </button>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  {routers.length === 0 && (
                    <div
                      className="desk-card px-4 py-3 text-[11.5px]"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      {l(
                        '暂无路由 Agent。点击「新建路由」添加一个，或重启宿主以恢复默认搜索路由。',
                        'No Router Agents yet. Use "New Router" to add one, or restart the host to restore the default search router.'
                      )}
                    </div>
                  )}
                  {routers.map((r) => {
                    const st = routerStatus?.routers.find((x) => x.id === r.id)
                    const isSelected = r.id === selectedRouterId
                    const isEditing = routerDraft?.id === r.id
                    return (
                      <div
                        key={r.id}
                        className="desk-card px-3.5 py-2.5 flex flex-col gap-2.5"
                        style={{
                          borderColor:
                            isSelected || isEditing ? 'var(--desk-border-active)' : undefined,
                        }}
                      >
                        {/* 展开编辑时整张卡片不再充当按钮（表单控件不能嵌在 role="button" 里） */}
                        <div
                          role={isEditing ? undefined : 'button'}
                          tabIndex={isEditing ? undefined : 0}
                          aria-pressed={isEditing ? undefined : isSelected}
                          aria-label={l(`选择路由 ${r.name}`, `Select router ${r.name}`)}
                          onClick={isEditing ? undefined : () => setSelectedRouterId(r.id)}
                          onKeyDown={
                            isEditing
                              ? undefined
                              : (e) => {
                                  // 只在卡片本身获得焦点时响应，避免抢走行内按钮的 Enter / 空格
                                  if (e.target !== e.currentTarget) return
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    setSelectedRouterId(r.id)
                                  }
                                }
                          }
                          className={`flex items-center justify-between gap-3 ${
                            isEditing ? '' : 'cursor-pointer'
                          }`}
                        >
                          <div className="min-w-0 flex items-center gap-2 flex-wrap">
                            <span className="font-semibold text-[12.5px] truncate">{r.name}</span>
                            {r.id === DEFAULT_SEARCH_ROUTER_ID && (
                              <span className="desk-chip desk-chip-accent">
                                {l('默认', 'Default')}
                              </span>
                            )}
                            {r.parentRouterId && (
                              <span className="desk-chip">
                                {l('子路由 · 隶属 {parent}', 'Subrouter · {parent}', {
                                  parent:
                                    routers.find((x) => x.id === r.parentRouterId)?.name ??
                                    r.parentRouterId,
                                })}
                              </span>
                            )}
                            {r.archived && (
                              <span className="desk-chip desk-chip-warning">
                                {l('已归档', 'Archived')}
                              </span>
                            )}
                            <span className="desk-chip">{r.scope.mode}</span>
                            <span className="desk-chip">P{r.priority}</span>
                            <span className="desk-chip">
                              {(() => {
                                const enc = encodeRouterRuntime(r.runtime)
                                if (!enc) {
                                  if (r.id === DEFAULT_SEARCH_ROUTER_ID && searchAgentBinding?.providerId) {
                                    const label =
                                      searchAgentBinding.providerKind === 'acp'
                                        ? agentConfig?.externalRuntimes?.[searchAgentBinding.providerId]?.label ||
                                          searchAgentBinding.providerId
                                        : providers.find((p) => p.id === searchAgentBinding.providerId)?.label ||
                                          searchAgentBinding.providerId
                                    return l(
                                      `跟随搜索智能体 · ${label}${searchAgentBinding.modelId ? ` / ${formatAcpModelDisplay(searchAgentBinding.modelId)}` : ''}`,
                                      `Follow Search Agent · ${label}${searchAgentBinding.modelId ? ` / ${formatAcpModelDisplay(searchAgentBinding.modelId)}` : ''}`
                                    )
                                  }
                                  return l('跟随全局默认模型', 'Follow global default model')
                                }
                                const sep = enc.indexOf(':')
                                const kind = enc.slice(0, sep)
                                const pid = enc.slice(sep + 1)
                                const label =
                                  kind === 'acp'
                                    ? agentConfig?.externalRuntimes?.[pid]?.label || pid
                                    : providers.find((p) => p.id === pid)?.label || pid
                                return `${kind === 'acp' ? 'ACP' : 'LLM'} · ${label}${r.runtime.modelId ? ` / ${formatAcpModelDisplay(r.runtime.modelId)}` : ''}`
                              })()}
                            </span>
                            {st && (st.activeRuns > 0 || st.queuedCount > 0) && (
                              <span className="desk-chip">
                                {l(
                                  `运行 ${st.activeRuns} / 排队 ${st.queuedCount}`,
                                  `Running ${st.activeRuns} / Queued ${st.queuedCount}`
                                )}
                              </span>
                            )}
                          </div>
                          <div
                            className="flex items-center gap-2 shrink-0"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <PillSwitch
                              checked={r.enabled && !r.archived}
                              ariaLabel={l(`启用路由 ${r.name}`, `Enable router ${r.name}`)}
                              disabled={togglingRouterId === r.id || Boolean(r.archived)}
                              onChange={(next) => void handleToggleRouterEnabled(r, next)}
                            />
                            {r.archived && r.parentRouterId && (
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                                onClick={() => void handleRestoreSubrouter(r)}
                              >
                                {l('恢复', 'Restore')}
                              </button>
                            )}
                            <button
                              type="button"
                              className="desk-btn desk-btn-sm desk-pressable"
                              aria-expanded={isEditing}
                              onClick={() => {
                                if (isEditing) {
                                  // 已展开：再点一次收起（等价于表单里的「取消」）
                                  cancelRouterDraft()
                                  return
                                }
                                const encoded = encodeRouterRuntime(r.runtime)
                                setSelectedRouterId(r.id)
                                openRouterDraft(
                                  {
                                    id: r.id,
                                    name: r.name,
                                    description: r.description ?? '',
                                    enabled: r.enabled,
                                    priority: r.priority,
                                    providerEncoded: encoded,
                                    modelId: r.runtime?.modelId ?? '',
                                    reasoningEffort: r.runtime?.reasoningEffort ?? 'default',
                                    scopeMode: r.scope.mode,
                                    scopeTargets: (
                                      r.scope.workspaceIds ??
                                      r.scope.tags ??
                                      r.scope.pathPatterns ??
                                      []
                                    ).join(', '),
                                    allowCreateWorkspace: Boolean(r.scope.allowCreateWorkspace),
                                    sessionStrategy: r.sessionStrategy,
                                    toolAllow: (r.toolPolicy?.allow ?? DEFAULT_ROUTER_TOOL_POLICY.allow).join(', '),
                                    includeDesktopTools: Boolean(r.toolPolicy?.includeDesktopTools),
                                    includePluginTools: Boolean(r.toolPolicy?.includePluginTools),
                                    includeMcpTools: Boolean(r.toolPolicy?.includeMcpTools),
                                    memoryPolicy: r.memoryPolicy
                                      ? { ...r.memoryPolicy }
                                      : r.id === DEFAULT_SEARCH_ROUTER_ID
                                        ? { ...DEFAULT_SEARCH_ROUTER_MEMORY_POLICY }
                                        : { ...DEFAULT_CUSTOM_ROUTER_MEMORY_POLICY },
                                    skillPolicy: r.skillPolicy
                                      ? {
                                          ...DEFAULT_ROUTER_SKILL_POLICY,
                                          ...r.skillPolicy,
                                          ...(r.skillPolicy.allow ? { allow: [...r.skillPolicy.allow] } : {}),
                                          ...(r.skillPolicy.deny ? { deny: [...r.skillPolicy.deny] } : {}),
                                        }
                                      : { ...DEFAULT_ROUTER_SKILL_POLICY },
                                    systemPrompt: r.systemPrompt,
                                  },
                                  Boolean(r.runtime?.modelId)
                                )
                              }}
                            >
                              {isEditing ? l('收起', 'Collapse') : t('common.edit')}
                            </button>
                            {r.id !== DEFAULT_SEARCH_ROUTER_ID && (
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                                aria-label={l(`删除路由 ${r.name}`, `Delete router ${r.name}`)}
                                disabled={deletingRouterId === r.id}
                                onClick={() => handleDeleteRouter(r)}
                              >
                                {deletingRouterId === r.id ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <Trash2 size={12} />
                                )}
                              </button>
                            )}
                          </div>
                        </div>
                        {isEditing && (
                          <>
                            <SettingsNoticeBar
                              notice={routerNotice.notice}
                              onDismiss={routerNotice.clear}
                            />
                            {renderRouterForm(true)}
                          </>
                        )}
                      </div>
                    )
                  })}
                </div>

                {(!routerDraft || routerDraft.id === undefined) && (
                  <SettingsNoticeBar notice={routerNotice.notice} onDismiss={routerNotice.clear} />
                )}

                {routerDraft && routerDraft.id === undefined && renderRouterForm(false)}

                {(() => {
                  const routerTriggers = triggers.filter(
                    (t) => t.routerId === selectedRouterId
                  )
                  const selectedRouter = routers.find((r) => r.id === selectedRouterId)
                  return (
                    <div className="desk-card p-3.5 flex flex-col gap-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="font-semibold text-[12px]">
                          {l(
                            `触发器管理（${selectedRouter?.name ?? selectedRouterId}）`,
                            `Triggers (${selectedRouter?.name ?? selectedRouterId})`
                          )}
                        </div>
                        <button
                          type="button"
                          className="desk-btn desk-btn-sm desk-pressable"
                          disabled={!selectedRouterId}
                          title={
                            !selectedRouterId
                              ? l('请先在上方选择一个路由', 'Pick a router above first')
                              : undefined
                          }
                          onClick={openTriggerDraft}
                        >
                          <Plus size={12} /> {l('添加触发器', 'Add Trigger')}
                        </button>
                      </div>

                      <SettingsNoticeBar
                        notice={triggerNotice.notice}
                        onDismiss={triggerNotice.clear}
                      />

                      {routerTriggers.length === 0 ? (
                        <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                          {l(
                            '暂无触发器；可添加 git.local / github.repo 或插件注册的触发器。',
                            'No triggers yet. Add git.local, github.repo, or a plugin-registered trigger.'
                          )}
                        </div>
                      ) : (
                        routerTriggers.map((t) => {
                          const probe = probeResults[t.id]
                          return (
                            <div
                              key={t.id}
                              className="py-2 flex flex-col gap-1"
                              style={{ borderTop: '1px solid var(--desk-separator)' }}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                  <span className="font-medium text-[12px] truncate">
                                    {t.name}
                                  </span>
                                  <span className="desk-chip">{t.providerType}</span>
                                  <span
                                    className={`desk-chip ${t.runtime?.status === 'active' ? 'desk-chip-success' : ''}`}
                                  >
                                    {t.runtime?.status ?? (t.enabled ? 'active' : 'paused')}
                                  </span>
                                  <span
                                    className="text-[10.5px]"
                                    style={{ color: 'var(--desk-text-secondary)' }}
                                  >
                                    {l(`命中 ${t.runtime?.hitCount ?? 0}`, `Hits ${t.runtime?.hitCount ?? 0}`)}
                                  </span>
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <PillSwitch
                                    checked={t.enabled}
                                    ariaLabel={l(`启用触发器 ${t.name}`, `Enable trigger ${t.name}`)}
                                    disabled={togglingTriggerId === t.id}
                                    onChange={(next) => void handleToggleTrigger(t, next)}
                                  />
                                  <button
                                    type="button"
                                    className="desk-btn desk-btn-sm"
                                    disabled={probingTriggerId === t.id}
                                    onClick={() => void handleProbeTrigger(t.id)}
                                  >
                                    {probingTriggerId === t.id ? (
                                      <Loader2 size={12} className="animate-spin" />
                                    ) : null}
                                    {l('探测', 'Probe')}
                                  </button>
                                  <button
                                    type="button"
                                    className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon"
                                    aria-label={l(`删除触发器 ${t.name}`, `Delete trigger ${t.name}`)}
                                    disabled={deletingTriggerId === t.id}
                                    onClick={() => handleDeleteTrigger(t)}
                                  >
                                    {deletingTriggerId === t.id ? (
                                      <Loader2 size={12} className="animate-spin" />
                                    ) : (
                                      <Trash2 size={12} />
                                    )}
                                  </button>
                                </div>
                              </div>
                              {t.runtime?.lastError && (
                                <div
                                  className="text-[11px]"
                                  style={{ color: 'var(--desk-danger)' }}
                                >
                                  {l(`错误：${t.runtime.lastError}`, `Error: ${t.runtime.lastError}`)}
                                </div>
                              )}
                              {probe && (
                                <div
                                  className="text-[11px]"
                                  style={{
                                    color: probe.ok
                                      ? 'var(--desk-success)'
                                      : 'var(--desk-danger)',
                                  }}
                                >
                                  {l(`探测结果：${probe.summary}`, `Probe result: ${probe.summary}`)}
                                </div>
                              )}
                            </div>
                          )
                        })
                      )}

                      {triggerDraft && (() => {
                        const spec = triggerProviders.find(
                          (p) => p.type === triggerDraft.providerType
                        )
                        const draftRouterName =
                          routers.find((r) => r.id === triggerDraft.routerId)?.name ??
                          triggerDraft.routerId
                        const isBuiltinTrigger =
                          triggerDraft.providerType === 'git.local' ||
                          triggerDraft.providerType === 'github.repo'
                        const pollMin =
                          triggerDraft.providerType === 'github.repo'
                            ? triggerDraft.authMode === 'anonymous'
                              ? 300000
                              : 15000
                            : TRIGGER_POLL_MIN_MS
                        return (
                          <div
                            className="pt-2.5 flex flex-col gap-2"
                            style={{ borderTop: '1px solid var(--desk-separator)' }}
                          >
                            <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                              {l(
                                '将创建到路由：{name}（保存时按此路由提交，不随上方选中项变化）',
                                'Will be created on router: {name} (saved to this router regardless of the selection above)',
                                { name: draftRouterName }
                              )}
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <select
                                aria-label={l('触发器类型', 'Trigger provider type')}
                                className="desk-field h-8 text-[12px]"
                                value={triggerDraft.providerType}
                                onChange={(e) => {
                                  const nextType = e.target.value
                                  const nextSpec = triggerProviders.find(
                                    (p) => p.type === nextType
                                  )
                                  setTriggerDraft((d) =>
                                    d
                                      ? {
                                          ...d,
                                          providerType: nextType,
                                          events:
                                            nextSpec?.events.slice(0, 2).map((x) => x.name) ??
                                            [],
                                          pollIntervalMs:
                                            nextType === 'git.local' ? 15000 : 60000,
                                        }
                                      : d
                                  )
                                }}
                              >
                                {triggerProviders.map((p) => (
                                  <option key={p.type} value={p.type}>
                                    {p.label} ({p.type})
                                  </option>
                                ))}
                              </select>
                              <input
                                aria-label={l('触发器名称', 'Trigger name')}
                                className="desk-field h-8 text-[12px]"
                                placeholder={l('触发器名称', 'Trigger name')}
                                value={triggerDraft.name}
                                onChange={(e) =>
                                  setTriggerDraft((d) =>
                                    d ? { ...d, name: e.target.value } : d
                                  )
                                }
                              />
                            </div>
                            {triggerDraft.providerType === 'git.local' && (
                              <div className="grid grid-cols-2 gap-2">
                                <input
                                  aria-label={l('本地仓库路径 repoPath', 'Local repo path (repoPath)')}
                                  className="desk-field h-8 text-[12px]"
                                  placeholder={l('repoPath（本地仓库路径）', 'repoPath (local repo path)')}
                                  value={triggerDraft.repoPath}
                                  onChange={(e) =>
                                    setTriggerDraft((d) =>
                                      d ? { ...d, repoPath: e.target.value } : d
                                    )
                                  }
                                />
                                <input
                                  aria-label={l('工作区 ID workspaceId', 'Workspace ID (workspaceId)')}
                                  className="desk-field h-8 text-[12px]"
                                  placeholder={l('或 workspaceId', 'or workspaceId')}
                                  value={triggerDraft.workspaceId}
                                  onChange={(e) =>
                                    setTriggerDraft((d) =>
                                      d ? { ...d, workspaceId: e.target.value } : d
                                    )
                                  }
                                />
                              </div>
                            )}
                            {triggerDraft.providerType === 'github.repo' && (
                              <div className="grid grid-cols-3 gap-2">
                                <input
                                  aria-label={l('GitHub owner', 'GitHub owner')}
                                  className="desk-field h-8 text-[12px]"
                                  placeholder="owner"
                                  value={triggerDraft.owner}
                                  onChange={(e) =>
                                    setTriggerDraft((d) =>
                                      d ? { ...d, owner: e.target.value } : d
                                    )
                                  }
                                />
                                <input
                                  aria-label={l('GitHub repo', 'GitHub repo')}
                                  className="desk-field h-8 text-[12px]"
                                  placeholder="repo"
                                  value={triggerDraft.repo}
                                  onChange={(e) =>
                                    setTriggerDraft((d) =>
                                      d ? { ...d, repo: e.target.value } : d
                                    )
                                  }
                                />
                                <select
                                  aria-label={l('GitHub 鉴权方式', 'GitHub auth mode')}
                                  className="desk-field h-8 text-[12px]"
                                  value={triggerDraft.authMode}
                                  onChange={(e) =>
                                    setTriggerDraft((d) =>
                                      d
                                        ? {
                                            ...d,
                                            authMode: e.target.value as
                                              | 'gh-cli'
                                              | 'token-env'
                                              | 'anonymous',
                                          }
                                        : d
                                    )
                                  }
                                >
                                  <option value="gh-cli">gh CLI</option>
                                  <option value="token-env">{l('环境变量 Token', 'Env Token')}</option>
                                  <option value="anonymous">{l('匿名（≥5m）', 'Anonymous (≥5m)')}</option>
                                </select>
                              </div>
                            )}
                            {triggerDraft.providerType === 'github.repo' &&
                              triggerDraft.authMode === 'token-env' && (
                                <input
                                  aria-label={l('Token 环境变量名', 'Token environment variable name')}
                                  className="desk-field h-8 text-[12px] font-mono"
                                  placeholder={l(
                                    'tokenEnvVar（默认 GITHUB_TOKEN）',
                                    'tokenEnvVar (default GITHUB_TOKEN)'
                                  )}
                                  value={triggerDraft.tokenEnvVar}
                                  onChange={(e) =>
                                    setTriggerDraft((d) =>
                                      d ? { ...d, tokenEnvVar: e.target.value } : d
                                    )
                                  }
                                />
                              )}
                            {isBuiltinTrigger && (
                              <label className="flex items-center gap-2 text-[11.5px]">
                                <span
                                  className="shrink-0"
                                  style={{ color: 'var(--desk-text-secondary)' }}
                                >
                                  {l('轮询间隔 (ms)', 'Poll interval (ms)')}
                                </span>
                                <input
                                  aria-label={l('触发器轮询间隔（毫秒）', 'Trigger poll interval (ms)')}
                                  type="number"
                                  min={pollMin}
                                  max={TRIGGER_POLL_MAX_MS}
                                  step={1000}
                                  className="desk-field h-8 text-[12px] w-[140px]"
                                  value={
                                    Number.isFinite(triggerDraft.pollIntervalMs)
                                      ? triggerDraft.pollIntervalMs
                                      : ''
                                  }
                                  onChange={(e) => {
                                    const raw = e.target.value
                                    setTriggerDraft((d) =>
                                      d
                                        ? {
                                            ...d,
                                            pollIntervalMs:
                                              raw === '' ? Number.NaN : Number(raw),
                                          }
                                        : d
                                    )
                                  }}
                                />
                                <span
                                  className="text-[10.5px]"
                                  style={{ color: 'var(--desk-text-secondary)' }}
                                >
                                  {l(
                                    `范围 ${pollMin}–${TRIGGER_POLL_MAX_MS}`,
                                    `Range ${pollMin}–${TRIGGER_POLL_MAX_MS}`
                                  )}
                                </span>
                              </label>
                            )}
                            {triggerDraft.providerType !== 'git.local' &&
                              triggerDraft.providerType !== 'github.repo' && (
                                <textarea
                                  rows={2}
                                  aria-label={l('触发器自定义配置 JSON', 'Custom trigger config JSON')}
                                  className="desk-field text-[11.5px] font-mono"
                                  value={triggerDraft.customConfigJson}
                                  onChange={(e) =>
                                    setTriggerDraft((d) =>
                                      d ? { ...d, customConfigJson: e.target.value } : d
                                    )
                                  }
                                />
                              )}
                            {spec && (
                              <div className="flex flex-wrap gap-2">
                                {spec.events.map((ev) => {
                                  const checked = triggerDraft.events.includes(ev.name)
                                  return (
                                    <label
                                      key={ev.name}
                                      className="flex items-center gap-1 text-[11px] cursor-pointer"
                                    >
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={(e) =>
                                          setTriggerDraft((d) => {
                                            if (!d) return d
                                            const next = e.target.checked
                                              ? Array.from(new Set([...d.events, ev.name]))
                                              : d.events.filter((x) => x !== ev.name)
                                            return { ...d, events: next }
                                          })
                                        }
                                      />
                                      <span>{ev.label}</span>
                                    </label>
                                  )
                                })}
                              </div>
                            )}
                            <div className="flex items-center justify-end gap-2">
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm"
                                disabled={savingTrigger}
                                onClick={() => setTriggerDraft(null)}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm desk-btn-primary disabled:opacity-50"
                                disabled={savingTrigger}
                                onClick={() => void handleSaveTriggerDraft()}
                              >
                                {savingTrigger && <Loader2 size={12} className="animate-spin" />}
                                {l('保存并启动', 'Save & Start')}
                              </button>
                            </div>
                          </div>
                        )
                      })()}
                    </div>
                  )
                })()}

                {showDispatchHistory && (
                  <div className="desk-card p-3 flex flex-col gap-1.5">
                    <div className="font-semibold text-[12px]">
                      {l('最近调度历史（全部路由）', 'Recent Dispatch History (all routers)')}
                    </div>
                    <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l(
                        `展示最近 ${DISPATCH_HISTORY_LIMIT} 条跨路由调度记录，不按当前选中路由过滤。`,
                        `Shows the latest ${DISPATCH_HISTORY_LIMIT} cross-router dispatches; not filtered by the selected router.`
                      )}
                    </div>
                    {routerDispatches.length === 0 ? (
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {l('暂无调度记录', 'No dispatch records yet')}
                      </div>
                    ) : (
                      routerDispatches.slice(0, DISPATCH_HISTORY_LIMIT).map((d) => (
                        <div
                          key={d.dispatchId}
                          className="text-[11px] flex items-center justify-between gap-2 py-1"
                          style={{ borderTop: '1px solid var(--desk-separator)' }}
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="desk-chip">{d.mode}</span>
                            <span className="desk-chip">{d.status}</span>
                            <span className="truncate">
                              {d.fromRouterId} → {d.targetKind}:{d.targetId}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="desk-btn desk-btn-sm shrink-0"
                            onClick={() => void rpc.invoke('shell.toggleOverlay', 'agent')}
                          >
                            {l('打开对话', 'Open Chat')}
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            )
          })()}

          {settingsTab === 'policy' && (() => {
            const toolsPolicy = agentConfig?.tools ?? DEFAULT_AGENT_TOOLS_POLICY
            const extCfg = agentConfig?.externalMcpServer ?? DEFAULT_EXTERNAL_MCP_SERVER_CONFIG
            const groupCounts: Record<AgentToolGroupId, number> = {
              desktop: 0,
              widgets: 0,
              memory: 0,
              orchestration: 0,
              plugins: 0,
              externalMcp: 0,
            }
            for (const t of registeredTools) {
              groupCounts[classifySummaryToolGroup(t)] += 1
            }
            const runtimeIds = [
              { id: 'builtin', label: l('内置桌面智体 (builtin)', 'Built-in Desktop Agent (builtin)') },
              ...Object.entries(agentConfig?.externalRuntimes ?? {}).map(([id, entry]) => ({
                id,
                label: `${entry.label || id} (${id})`,
              })),
            ]
            return (
            <div className="flex flex-col gap-4 max-w-[660px]">
              <SettingsNoticeBar notice={policyNotice.notice} onDismiss={policyNotice.clear} />
              <div className="flex flex-col gap-1.5">
                <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-md)' }}>
                  {l('工具审批策略', 'Tool Approval Policy')}
                </div>
                <div
                  className="desk-segmented w-full"
                  role="radiogroup"
                  aria-label={l('工具审批策略', 'Tool Approval Policy')}
                >
                  {policyOptions.map((opt) => {
                    const active = agentConfig?.approvalPolicy === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        tabIndex={active ? 0 : -1}
                        data-active={active}
                        onKeyDown={handleRadioGroupKeyDown}
                        onClick={() => handleSetApprovalPolicy(opt.id)}
                        className="desk-segmented-item flex-1 justify-center text-[11.5px]"
                        title={opt.desc}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
                <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                  {policyOptions.find((p) => p.id === agentConfig?.approvalPolicy)?.desc ??
                    l(
                      'dangerous 危险工具在任何策略下都需人工确认',
                      'Dangerous tools always require manual confirmation under every policy'
                    )}
                </div>
              </div>

              <label className="flex items-center justify-between cursor-pointer desk-card px-3 py-2.5">
                <span>{l('启用路由长期记忆（全局总开关）', 'Enable Router Long-Term Memory (global switch)')}</span>
                <input
                  type="checkbox"
                  checked={agentConfig?.memoryEnabled !== false}
                  onChange={(e) => handleToggleMemory(e.target.checked)}
                />
              </label>

              {/* Paseo 风格：智能体工具总开关与分组开关 */}
              <div className="desk-card p-3 flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    aria-expanded={toolsExpanded}
                    aria-controls="settings-tools-panel"
                    onClick={() => setToolsExpanded((v) => !v)}
                    className="flex items-center gap-1.5 text-left cursor-pointer min-w-0"
                  >
                    {toolsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <Wrench size={14} style={{ color: 'var(--desk-accent)' }} />
                    <span className="font-semibold text-[13px]">{l('智能体工具', 'Agent Tools')}</span>
                    <span className="desk-chip tabular-nums">{registeredTools.length}</span>
                    {pendingToolsPolicy > 0 && (
                      <Loader2
                        size={12}
                        className="animate-spin"
                        aria-label={l('保存中', 'Saving')}
                      />
                    )}
                  </button>
                  <label className="flex items-center gap-2 text-[11.5px] cursor-pointer shrink-0">
                    <span>{l('启用工具', 'Enable Tools')}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={toolsPolicy.enabled}
                      data-on={toolsPolicy.enabled}
                      aria-label={l('启用工具', 'Enable Tools')}
                      className="desk-switch"
                      onClick={() => handleToggleToolsEnabled(!toolsPolicy.enabled)}
                    />
                  </label>
                </div>

                {toolsExpanded && (
                  <div
                    id="settings-tools-panel"
                    className="flex flex-col gap-2 pt-1"
                    style={{ borderTop: '1px solid var(--desk-separator)' }}
                  >
                    <div className="grid grid-cols-2 gap-2">
                      {AGENT_TOOL_GROUP_IDS.map((gid) => {
                        const meta = toolGroupMeta[gid]
                        const on = toolsPolicy.groups?.[gid] !== false
                        return (
                          <div
                            key={gid}
                            className="rounded-lg px-2.5 py-2 flex items-start justify-between gap-2"
                            style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 text-[11.5px] font-medium">
                                <span>{meta.title}</span>
                                <span className="desk-chip h-4 px-1.5 text-[9.5px] tabular-nums">
                                  {groupCounts[gid]}
                                </span>
                              </div>
                              <div className="text-[10px] leading-snug mt-0.5" style={{ color: 'var(--desk-text-secondary)' }}>
                                {meta.hint}
                              </div>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={on}
                              data-on={on}
                              disabled={!toolsPolicy.enabled}
                              title={
                                !toolsPolicy.enabled
                                  ? l('请先开启「启用工具」', 'Turn on "Enable Tools" first')
                                  : undefined
                              }
                              aria-label={l(`切换工具组：${meta.title}`, `Toggle tool group: ${meta.title}`)}
                              className="desk-switch shrink-0 mt-0.5"
                              onClick={() => handleUpdateToolsPolicy({ groups: { [gid]: !on } })}
                            />
                          </div>
                        )
                      })}
                    </div>

                    <div className="pt-2 flex flex-col gap-1.5" style={{ borderTop: '1px solid var(--desk-separator)' }}>
                      <div className="text-[11px] font-semibold" style={{ color: 'var(--desk-text-secondary)' }}>
                        {l('按运行时覆写（禁用指定工具或整组关闭）', 'Per-runtime overrides (disable specific tools or turn off all host tools)')}
                      </div>
                      {runtimeIds.map((rt) => {
                        const override = toolsPolicy.perRuntime?.[rt.id] ?? {}
                        const rtEnabled = override.enabled !== false
                        return (
                          <div
                            key={rt.id}
                            className="rounded-lg px-2.5 py-2 flex flex-col gap-1.5"
                            style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
                          >
                            <div className="flex items-center justify-between gap-2 text-[11.5px]">
                              <span className="font-medium truncate">{rt.label}</span>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={rtEnabled}
                                data-on={rtEnabled}
                                disabled={!toolsPolicy.enabled}
                                title={
                                  !toolsPolicy.enabled
                                    ? l('请先开启「启用工具」', 'Turn on "Enable Tools" first')
                                    : undefined
                                }
                                aria-label={l(`为 ${rt.id} 启用宿主工具`, `Enable host tools for ${rt.id}`)}
                                className="desk-switch"
                                onClick={() =>
                                  handleUpdateToolsPolicy({
                                    perRuntime: { [rt.id]: { ...override, enabled: !rtEnabled } },
                                  })
                                }
                              />
                            </div>
                            <input
                              type="text"
                              value={
                                disabledToolsDrafts[rt.id] ?? (override.disabledTools ?? []).join(', ')
                              }
                              onChange={(e) =>
                                setDisabledToolsDrafts((prev) => ({
                                  ...prev,
                                  [rt.id]: e.target.value,
                                }))
                              }
                              onBlur={() => commitDisabledToolsDraft(rt.id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  commitDisabledToolsDraft(rt.id)
                                }
                              }}
                              aria-label={l(
                                `为 ${rt.id} 按工具名禁用`,
                                `Disable tools by name for ${rt.id}`
                              )}
                              placeholder={l(
                                '按工具名禁用（逗号分隔，如 os.close_window, config.patch）',
                                'Disable by tool name (comma-separated, e.g. os.close_window, config.patch)'
                              )}
                              className="desk-field h-7 text-[11px] font-mono"
                            />
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Paseo 风格：外部 HTTP MCP 服务器 */}
              <div className="desk-card p-3 flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Server size={14} style={{ color: 'var(--desk-accent)' }} />
                    <span className="font-semibold text-[13px]">{l('外部 HTTP MCP 服务器', 'External HTTP MCP Server')}</span>
                    <span
                      className={`desk-chip ${
                        extMcpStatus?.running
                          ? 'desk-chip-success'
                          : extMcpStatus?.lastError
                            ? 'desk-chip-danger'
                            : ''
                      }`}
                    >
                      {extMcpStatus?.running
                        ? l('运行中', 'Running')
                        : extMcpStatus?.lastError
                          ? l('异常', 'Error')
                          : metaFailures.includes('extMcpStatus')
                            ? l('状态未知', 'Status unknown')
                            : l('已关闭', 'Stopped')}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={extCfg.enabled}
                    data-on={extCfg.enabled}
                    disabled={savingExtMcp}
                    aria-label={l('启用外部 HTTP MCP 服务器', 'Enable external HTTP MCP server')}
                    className="desk-switch"
                    onClick={() => handleToggleExtMcpEnabled(!extCfg.enabled)}
                  />
                </div>

                <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                  {l(
                    '向外部客户端（Claude Code / Codex / 脚本）暴露受权限与 Token 管控的 HTTP MCP 端点。浏览器 Origin 请求一律拒绝 (403)。',
                    'Expose a permission- and token-gated HTTP MCP endpoint to external clients (Claude Code / Codex / scripts). Requests with a browser Origin header are rejected (403).'
                  )}
                </div>

                {extMcpStatus?.url && (
                  <div
                    className="rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 font-mono text-[11px]"
                    style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
                  >
                    <span className="truncate">{extMcpStatus.url}</span>
                    <button
                      type="button"
                      onClick={() => void copySecretText(extMcpStatus.url!, 'mcp-url')}
                      className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
                    >
                      {copiedFlag === 'mcp-url' ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedFlag === 'mcp-url' ? t('common.copied') : t('common.copy')}</span>
                    </button>
                  </div>
                )}

                {extMcpStatus?.lastError && (
                  <div className="text-[11px]" style={{ color: 'var(--desk-danger)' }}>
                    {extMcpStatus.lastError}
                  </div>
                )}

                <div className="grid grid-cols-3 gap-2 text-[11px]">
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>{l('监听地址', 'Host')}</span>
                    <input
                      type="text"
                      value={extMcpHostDraft ?? extCfg.host}
                      onChange={(e) => setExtMcpHostDraft(e.target.value)}
                      onBlur={commitExtMcpHost}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          commitExtMcpHost()
                        }
                      }}
                      disabled={savingExtMcp}
                      className="desk-field h-7 text-[11px] font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>{l('端口', 'Port')}</span>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={extMcpPortDraft ?? String(extCfg.port)}
                      onChange={(e) => setExtMcpPortDraft(e.target.value)}
                      onBlur={commitExtMcpPort}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          commitExtMcpPort()
                        }
                      }}
                      disabled={savingExtMcp}
                      className="desk-field h-7 text-[11px] font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>{l('无鉴权默认预设', 'No-auth Preset')}</span>
                    <select
                      value={extCfg.defaultPreset}
                      disabled={savingExtMcp}
                      onChange={(e) =>
                        void handleUpdateExternalMcp({
                          defaultPreset: e.target.value as ExternalMcpAccessPreset,
                        })
                      }
                      className="desk-field h-7 text-[11px]"
                    >
                      <option value="read">{mcpPresetLabels.read}</option>
                      <option value="orchestrate">{mcpPresetLabels.orchestrate}</option>
                      <option value="full">{mcpPresetLabels.full}</option>
                    </select>
                  </label>
                </div>
                <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                  {l(
                    '监听地址与端口在失焦或按回车后生效，修改会重启 MCP 服务并断开现有连接。',
                    'Host and port apply on blur or Enter; changing them restarts the MCP server and drops existing connections.'
                  )}
                </div>

                <label className="flex items-center justify-between text-[11.5px] cursor-pointer">
                  <span>{l('强制 Bearer Token 鉴权', 'Require Bearer Token Auth')}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={extCfg.requireAuth}
                    data-on={extCfg.requireAuth}
                    disabled={savingExtMcp}
                    aria-label={l('强制 Bearer Token 鉴权', 'Require Bearer Token Auth')}
                    className="desk-switch"
                    onClick={() => handleToggleExtMcpAuth(!extCfg.requireAuth)}
                  />
                </label>

                <div className="pt-2 flex flex-col gap-2" style={{ borderTop: '1px solid var(--desk-separator)' }}>
                  <div className="flex items-center gap-1.5 text-[11.5px] font-semibold">
                    <KeyRound size={12} /> {l('访问令牌（仅存 SHA-256 哈希）', 'Access Tokens (SHA-256 hash stored only)')}
                  </div>

                  {createdTokenSecret && (
                    <div
                      className="rounded-lg p-2.5 flex flex-col gap-1.5 text-[11px]"
                      style={{ background: 'var(--desk-success-soft)', border: '1px solid var(--desk-success)' }}
                    >
                      <div className="font-medium">
                        {l('新令牌已创建（仅显示一次，请立即复制保存）：', 'New token created (shown once — copy and save it now):')}
                      </div>
                      <div className="flex items-center gap-2">
                        <code className="desk-chat-selectable select-text font-mono text-[10.5px] flex-1 truncate">
                          {createdTokenSecret}
                        </code>
                        <button
                          type="button"
                          onClick={() => void handleCopyCreatedToken()}
                          className="desk-btn desk-btn-sm shrink-0"
                        >
                          {copiedFlag === 'new-token' ? <Check size={11} /> : <Copy size={11} />}
                          <span>{copiedFlag === 'new-token' ? t('common.copied') : t('common.copy')}</span>
                        </button>
                        <button
                          type="button"
                          onClick={clearCreatedTokenSecret}
                          className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
                          aria-label={l('我已保存，隐藏令牌', 'I saved it, hide the token')}
                        >
                          <X size={11} />
                          <span>{l('我已保存', 'Saved')}</span>
                        </button>
                      </div>
                      <div className="text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {createdTokenCopied
                          ? l('已复制，30 秒后自动隐藏。', 'Copied. It will be hidden in 30 seconds.')
                          : l(
                              '关闭此提示或再次创建令牌后将无法再次查看。',
                              'Once you dismiss this or create another token, it cannot be viewed again.'
                            )}
                      </div>
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={newTokenName}
                      onChange={(e) => setNewTokenName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && newTokenName.trim() && !creatingToken) {
                          e.preventDefault()
                          void handleCreateMcpToken()
                        }
                      }}
                      disabled={creatingToken}
                      aria-label={l('令牌名称', 'Token name')}
                      placeholder={l('令牌名称（如 Claude Code）', 'Token name (e.g. Claude Code)')}
                      className="desk-field h-7 text-[11px] flex-1"
                    />
                    <select
                      value={newTokenPreset}
                      onChange={(e) => setNewTokenPreset(e.target.value as ExternalMcpAccessPreset)}
                      aria-label={l('令牌权限预设', 'Token permission preset')}
                      className="desk-field h-7 text-[11px] w-[96px]"
                    >
                      <option value="read">{mcpPresetLabels.read}</option>
                      <option value="orchestrate">{mcpPresetLabels.orchestrate}</option>
                      <option value="full">{mcpPresetLabels.full}</option>
                    </select>
                    <button
                      type="button"
                      disabled={!newTokenName.trim() || creatingToken}
                      onClick={() => {
                        if (createdTokenSecret && !createdTokenCopied) {
                          requestConfirm({
                            title: l('仍有未复制的新令牌', 'New token not copied yet'),
                            description: l(
                              '继续创建会覆盖当前显示的令牌明文，且无法再次查看。',
                              'Creating another token replaces the visible secret, which cannot be viewed again.'
                            ),
                            confirmLabel: l('仍然创建', 'Create anyway'),
                            danger: true,
                            onConfirm: () => handleCreateMcpToken(),
                          })
                          return
                        }
                        void handleCreateMcpToken()
                      }}
                      className="desk-btn desk-btn-sm desk-btn-primary shrink-0"
                    >
                      {creatingToken ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Plus size={12} />
                      )}{' '}
                      {l('创建', 'Create')}
                    </button>
                  </div>

                  {extMcpTokens.length === 0 ? (
                    <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {metaFailures.includes('extMcpTokens')
                        ? l('令牌列表加载失败，可点击上方重试。', 'Failed to load tokens. Use Retry above.')
                        : l('尚未创建访问令牌。', 'No access tokens yet.')}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {extMcpTokens.map((tok) => (
                        <div
                          key={tok.id}
                          className="rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]"
                          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium truncate">{tok.name}</span>
                              <span className="desk-chip h-4 px-1.5 text-[9.5px]">
                                {mcpPresetLabels[tok.preset] ?? tok.preset}
                              </span>
                            </div>
                            <div className="font-mono text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
                              {tok.prefix}***
                            </div>
                            <div
                              className="text-[10px] tabular-nums"
                              style={{ color: 'var(--desk-text-secondary)' }}
                            >
                              {l('创建于 {time}', 'Created {time}', {
                                time: formatTokenTime(tok.createdAt, translator),
                              })}
                              {' · '}
                              {tok.lastUsedAt
                                ? l('最后使用 {time}', 'Last used {time}', {
                                    time: formatTokenTime(tok.lastUsedAt, translator),
                                  })
                                : l('从未使用', 'Never used')}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={revokingTokenId === tok.id}
                            onClick={() =>
                              requestConfirm({
                                title: l('撤销令牌「{name}」？', 'Revoke token "{name}"?', {
                                  name: tok.name,
                                }),
                                description: l(
                                  '使用该令牌的外部客户端将立即失去访问权限，操作无法撤销。',
                                  'External clients using this token lose access immediately. This cannot be undone.'
                                ),
                                confirmLabel: l('撤销', 'Revoke'),
                                danger: true,
                                onConfirm: () => handleRevokeMcpToken(tok.id),
                              })
                            }
                            aria-label={l('撤销令牌 {name}', 'Revoke token {name}', { name: tok.name })}
                            className="desk-btn desk-btn-sm desk-btn-danger shrink-0"
                          >
                            {revokingTokenId === tok.id && (
                              <Loader2 size={11} className="animate-spin" />
                            )}
                            {l('撤销', 'Revoke')}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-semibold">{l('MCP 外部工具服务（客户端连接）', 'External MCP Tool Servers (Client Connections)')}</span>
                  <button
                    type="button"
                    disabled={reloadingMcp}
                    onClick={() => void handleReloadMcp()}
                    className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
                  >
                    <RefreshCw size={11} className={reloadingMcp ? 'animate-spin' : ''} /> {l('重连', 'Reconnect')}
                  </button>
                </div>
                {mcpHealth.length === 0 ? (
                  <div className="text-[11px] desk-card p-3" style={{ color: 'var(--desk-text-secondary)' }}>
                    {metaFailures.includes('mcpHealth')
                      ? l('MCP 服务状态加载失败，可点击上方重试。', 'Failed to load MCP server status. Use Retry above.')
                      : l(
                          '未配置 MCP 服务，可在 desk.patch.yml 的 agent.mcpServers 中添加。',
                          'No MCP servers configured. Add them under agent.mcpServers in desk.patch.yml.'
                        )}
                  </div>
                ) : (
                  mcpHealth.map((h) => (
                    <div key={h.serverId} className="desk-card p-2.5 flex flex-col gap-0.5 text-[11px]">
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-mono font-medium">{h.serverId}</span>
                        <span
                          className={`desk-chip ${
                            h.status === 'connected'
                              ? 'desk-chip-success'
                              : h.status === 'error'
                                ? 'desk-chip-danger'
                                : ''
                          }`}
                        >
                          {getMcpStatusLabel(h.status, l)}
                        </span>
                      </div>
                      <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {getMcpTransportLabel(h.transport, l)} · {l(`${h.toolCount} 工具`, `${h.toolCount} tool${h.toolCount === 1 ? '' : 's'}`)}
                        {h.latencyMs !== undefined ? ` · ${h.latencyMs}ms` : ''}
                        {h.pid ? ` · PID ${h.pid}` : ''}
                      </div>
                      {h.lastError && (
                        <div className="text-[10.5px]" style={{ color: 'var(--desk-danger)' }}>
                          {h.lastError}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
            )
          })()}

          {settingsTab === 'usage' && (
            <div className="flex flex-col gap-4 max-w-[700px]">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-md)' }}>
                    {l('使用情况与配额', 'Usage & Quotas')}
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                    {l(
                      '统计各模型提供商与会话的 Token 消耗、上下文占用及配额进度',
                      'Track token consumption, context window usage, and quota progress across providers and sessions'
                    )}
                  </div>
                  {usageOverview?.updatedAt ? (
                    <div
                      className="text-[10.5px] tabular-nums"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      {l('上次更新 {time}', 'Last updated {time}', {
                        time: formatTokenTime(usageOverview.updatedAt, translator),
                      })}
                    </div>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={loadingUsage || loadingQuotas}
                    aria-busy={loadingUsage || loadingQuotas}
                    onClick={() => {
                      void refreshUsage()
                      void refreshRemainingQuotas({ refresh: true })
                    }}
                    className="desk-btn desk-btn-sm desk-pressable"
                  >
                    <RefreshCw size={12} className={loadingUsage || loadingQuotas ? 'animate-spin' : ''} /> {t('common.refresh')}
                  </button>
                  <button
                    type="button"
                    disabled={resettingUsage}
                    onClick={handleResetUsage}
                    className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
                  >
                    {resettingUsage && <Loader2 size={11} className="animate-spin" />}
                    {l('重置统计', 'Reset Stats')}
                  </button>
                </div>
              </div>

              <SettingsNoticeBar notice={usageNotice.notice} onDismiss={usageNotice.clear} />

              {usageLoadError && (
                <div
                  role="alert"
                  className="desk-card p-3 text-[11.5px] flex items-center justify-between gap-2"
                  style={{ color: 'var(--desk-danger)' }}
                >
                  <span>
                    {l('用量统计加载失败：{msg}', 'Failed to load usage stats: {msg}', {
                      msg: usageLoadError,
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={() => void refreshUsage()}
                    className="desk-btn desk-btn-sm shrink-0"
                  >
                    {t('common.retry')}
                  </button>
                </div>
              )}

              <div className="grid grid-cols-4 gap-2.5">
                {[
                  { label: l('总 Token', 'Total Tokens'), value: formatCompactTokens(usageOverview?.totals.totalTokens ?? 0) },
                  {
                    label: l('输入 / 输出', 'Input / Output'),
                    value: `${formatCompactTokens(usageOverview?.totals.inputTokens ?? 0)} / ${formatCompactTokens(usageOverview?.totals.outputTokens ?? 0)}`,
                  },
                  { label: l('对话轮次', 'Turns'), value: String(usageOverview?.totals.turnCount ?? 0) },
                  { label: l('活跃会话', 'Active Sessions'), value: String(usageOverview?.totals.sessionCount ?? 0) },
                ].map((kpi) => (
                  <div key={kpi.label} className="desk-card p-3 flex flex-col gap-1">
                    <span className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {kpi.label}
                    </span>
                    <span className="text-[16px] font-semibold tabular-nums">{kpi.value}</span>
                  </div>
                ))}
              </div>

              <div className="flex flex-col gap-2" data-remaining-quotas-section="true">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-semibold text-[12.5px]">
                      {l('剩余额度', 'Remaining Quota')}
                    </span>
                    {remainingQuotas?.queriedAt && (
                      <span
                        className="text-[10.5px] tabular-nums"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {l('上次查询 {time}', 'Last queried {time}', {
                          time: formatQuotaQueriedAt(remainingQuotas.queriedAt, translator),
                        })}
                        {remainingQuotas.cached ? ` · ${l('内存缓存', 'In-memory cache')}` : ''}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    data-refresh-quotas="true"
                    disabled={loadingQuotas}
                    onClick={() => void refreshRemainingQuotas({ refresh: true })}
                    className="desk-btn desk-btn-sm desk-pressable shrink-0"
                  >
                    <RefreshCw size={11} className={loadingQuotas ? 'animate-spin' : ''} />{' '}
                    {l('刷新额度', 'Refresh Quota')}
                  </button>
                </div>

                {quotaLoadError && (
                  <div
                    role="alert"
                    className="desk-card p-3 text-[11.5px] flex items-center justify-between gap-2"
                    style={{ color: 'var(--desk-danger)' }}
                  >
                    <span>
                      {l('额度查询失败：{msg}', 'Failed to query quotas: {msg}', {
                        msg: quotaLoadError,
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={() => void refreshRemainingQuotas({ refresh: true })}
                      className="desk-btn desk-btn-sm shrink-0"
                    >
                      {t('common.retry')}
                    </button>
                  </div>
                )}

                {loadingQuotas && !(remainingQuotas?.items.length) ? (
                  <div
                    className="desk-card p-4 text-[11.5px] flex items-center justify-center gap-2"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    <Loader2 size={13} className="animate-spin" />
                    <span>{l('正在查询各提供商剩余额度...', 'Querying remaining quotas...')}</span>
                  </div>
                ) : !(remainingQuotas?.items.length) ? (
                  <div
                    className="desk-card p-3.5 text-[11.5px]"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    {l(
                      '当前已启用的提供商暂未返回实时余额或额度接口（支持 OpenCode / agy / Codex / DeepSeek / Moonshot / OpenRouter）；可在下方为各提供商配置日/月 Token 配额以计算本地剩余额度。',
                      'No enabled provider returned live quota/balance data (supports OpenCode / agy / Codex / DeepSeek / Moonshot / OpenRouter). You can configure daily/monthly token limits below.'
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {remainingQuotas.items.map((item) => {
                      const isItemLoading = refreshingQuotaKeys[item.providerKey] === true
                      return (
                        <div
                          key={item.providerKey}
                          className="desk-card p-3 flex flex-col gap-2 text-[11.5px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="font-semibold truncate">{item.providerLabel}</span>
                              <span className="desk-chip text-[9.5px]">
                                {item.providerKind.toUpperCase()}
                              </span>
                              {item.planType && (
                                <span className="desk-chip text-[9.5px]">{item.planType}</span>
                              )}
                            </div>
                            <button
                              type="button"
                              disabled={isItemLoading}
                              onClick={() =>
                                void refreshRemainingQuotas({
                                  refresh: true,
                                  providerKey: item.providerKey,
                                })
                              }
                              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                              title={l('刷新该提供商额度', 'Refresh this provider quota')}
                              aria-label={l('刷新 {name} 额度', 'Refresh {name} quota', {
                                name: item.providerLabel,
                              })}
                            >
                              <RefreshCw size={11} className={isItemLoading ? 'animate-spin' : ''} />
                            </button>
                          </div>

                          {item.status === 'error' ? (
                            <div className="text-[11px] break-words" style={{ color: 'var(--desk-danger)' }}>
                              {item.error || l('额度查询失败', 'Failed to query quota')}
                            </div>
                          ) : (
                            <>
                              {item.buckets.length === 0 &&
                                !(item.balances && item.balances.length > 0) && (
                                  <div
                                    className="text-[11px]"
                                    style={{ color: 'var(--desk-text-secondary)' }}
                                  >
                                    {l('该提供商暂未返回额度数据。', 'This provider returned no quota data.')}
                                  </div>
                                )}
                              {item.buckets.length > 0 && (
                                <div className="grid grid-cols-2 gap-2.5">
                                  {item.buckets.map((b) => {
                                    const pctVal = b.remainingPercent
                                    const barColor =
                                      pctVal === undefined
                                        ? 'var(--desk-accent)'
                                        : pctVal <= 15
                                          ? 'var(--desk-danger)'
                                          : pctVal <= 30
                                            ? 'var(--desk-warning)'
                                            : 'var(--desk-accent)'
                                    const bucketLabel =
                                      b.window === '5h'
                                        ? l('5 小时剩余额度', '5-Hour Limit Remaining')
                                        : b.window === 'weekly'
                                          ? l('周剩余额度', 'Weekly Limit Remaining')
                                          : b.window === 'monthly'
                                            ? l('月剩余额度', 'Monthly Limit Remaining')
                                            : b.label
                                    const resetLabel = formatQuotaResetTime(b.resetAt, translator)
                                    const countdown = computeQuotaResetCountdown(
                                      b.resetAt,
                                      quotaNowMs,
                                      translator.isZh ? 'zh' : 'en'
                                    )
                                    return (
                                      <div
                                        key={b.id}
                                        className="rounded-lg p-2 flex flex-col gap-1"
                                        style={{
                                          background: 'var(--desk-bg-surface)',
                                          border: '1px solid var(--desk-separator)',
                                        }}
                                      >
                                        <div className="flex items-center justify-between gap-2 text-[10.5px]">
                                          <span
                                            className="truncate"
                                            style={{ color: 'var(--desk-text-secondary)' }}
                                            title={b.group ? `${b.group} · ${b.label}` : b.label}
                                          >
                                            {b.group ? `${b.group} · ` : ''}
                                            {bucketLabel}
                                          </span>
                                          <span
                                            className="tabular-nums font-semibold shrink-0"
                                            style={{
                                              color:
                                                pctVal !== undefined
                                                  ? barColor
                                                  : 'var(--desk-text-primary)',
                                            }}
                                          >
                                            {b.remainingText ??
                                              (pctVal !== undefined ? `${pctVal}%` : '—')}
                                          </span>
                                        </div>
                                        {pctVal !== undefined && (
                                          <div
                                            className="h-1.5 rounded-full overflow-hidden"
                                            style={{ background: 'var(--desk-bg-control)' }}
                                          >
                                            <div
                                              className="h-full rounded-full"
                                              style={{
                                                width: `${Math.max(0, Math.min(100, pctVal))}%`,
                                                background: barColor,
                                              }}
                                            />
                                          </div>
                                        )}
                                        {(countdown || resetLabel) && (
                                          <div
                                            data-quota-reset-countdown={b.id}
                                            className="text-[length:var(--desk-fs-xs)] tabular-nums"
                                            style={{ color: 'var(--desk-text-secondary)' }}
                                          >
                                            {countdown && !countdown.expired
                                              ? l(
                                                  '{countdown}后刷新（{time}）',
                                                  'Refreshes in {countdown} ({time})',
                                                  {
                                                    countdown: countdown.durationText,
                                                    time: resetLabel,
                                                  }
                                                )
                                              : countdown && countdown.expired
                                                ? l(
                                                    '已到刷新时间（{time}）',
                                                    'Reset due ({time})',
                                                    { time: resetLabel }
                                                  )
                                                : l('重置：{time}', 'Resets: {time}', {
                                                    time: resetLabel,
                                                  })}
                                          </div>
                                        )}
                                      </div>
                                    )
                                  })}
                                </div>
                              )}

                              {item.balances && item.balances.length > 0 && (
                                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10.5px] tabular-nums">
                                  {item.balances.map((bal, idx) => (
                                    <span key={`${bal.currency}-${idx}`} style={{ color: 'var(--desk-text-secondary)' }}>
                                      {l('总额', 'Total')}{' '}
                                      <strong style={{ color: 'var(--desk-text-primary)' }}>
                                        {bal.total} {bal.currency}
                                      </strong>
                                      {bal.granted !== undefined
                                        ? ` · ${l('赠送', 'Granted')} ${bal.granted}`
                                        : ''}
                                      {bal.toppedUp !== undefined
                                        ? ` · ${l('充值', 'Topped up')} ${bal.toppedUp}`
                                        : ''}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <div className="font-semibold text-[12.5px]">{l('提供商用量与配额', 'Provider Usage & Quotas')}</div>
                <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                  {l(
                    '配额在失焦或按回车后生效；留空或 0 表示不限额。',
                    'Quotas apply on blur or Enter; leave blank or 0 for unlimited.'
                  )}
                </div>
                {(usageOverview?.providers ?? []).length === 0 ? (
                  <div className="desk-card p-4 text-[11.5px] text-center" style={{ color: 'var(--desk-text-secondary)' }}>
                    {l('暂无用量记录，发送对话后会自动累计', 'No usage recorded yet. Usage accumulates automatically as you chat.')}
                  </div>
                ) : (
                  usageOverview!.providers.map((p) => {
                    const dailyLimit = p.quota?.dailyTokenLimit ?? 0
                    const monthlyLimit = p.quota?.monthlyTokenLimit ?? 0
                    const dailyPct = dailyLimit > 0 ? Math.min(100, (p.todayTokens / dailyLimit) * 100) : null
                    const monthlyPct = monthlyLimit > 0 ? Math.min(100, (p.monthTokens / monthlyLimit) * 100) : null
                    const dailyRemaining = dailyLimit > 0 ? dailyLimit - p.todayTokens : null
                    const dailyRemainPct =
                      dailyLimit > 0 ? Math.max(0, ((dailyLimit - p.todayTokens) / dailyLimit) * 100) : null
                    const monthlyRemaining = monthlyLimit > 0 ? monthlyLimit - p.monthTokens : null
                    const monthlyRemainPct =
                      monthlyLimit > 0
                        ? Math.max(0, ((monthlyLimit - p.monthTokens) / monthlyLimit) * 100)
                        : null
                    return (
                      <div key={p.providerKey} className="desk-card p-3 flex flex-col gap-2 text-[11.5px]">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-semibold truncate">{p.providerLabel || p.providerId}</span>
                            <span className="desk-chip text-[9.5px]">{p.providerKind.toUpperCase()}</span>
                            <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
                              {l(
                                `${p.turnCount} 轮 · ${p.totalTokens.toLocaleString()} tokens`,
                                `${p.turnCount} turn${p.turnCount === 1 ? '' : 's'} · ${p.totalTokens.toLocaleString()} tokens`
                              )}
                            </span>
                          </div>
                          {p.costUsd > 0 && (
                            <span className="tabular-nums font-medium">
                              ${p.costUsd < 0.01 ? p.costUsd.toFixed(4) : p.costUsd.toFixed(2)}
                            </span>
                          )}
                        </div>
                        {p.models.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {p.models.map((m) => (
                              <span key={m} className="desk-chip font-mono text-[9.5px]">
                                {formatAcpModelDisplay(m)}
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="grid grid-cols-2 gap-3 pt-1">
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center justify-between text-[10.5px]">
                              <span style={{ color: 'var(--desk-text-secondary)' }}>
                                {l(`今日 ${formatCompactTokens(p.todayTokens)}`, `Today ${formatCompactTokens(p.todayTokens)}`)}
                              </span>
                              <input
                                type="number"
                                min={0}
                                value={
                                  quotaDrafts[p.providerKey]?.daily ??
                                  (dailyLimit ? String(dailyLimit) : '')
                                }
                                onChange={(e) =>
                                  setQuotaDrafts((prev) => ({
                                    ...prev,
                                    [p.providerKey]: {
                                      ...(prev[p.providerKey] ?? {}),
                                      daily: e.target.value,
                                    },
                                  }))
                                }
                                onBlur={() => commitQuotaDraft(p.providerKey, 'daily')}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault()
                                    commitQuotaDraft(p.providerKey, 'daily')
                                  }
                                }}
                                aria-label={l('{name} 日配额', '{name} daily limit', {
                                  name: p.providerLabel || p.providerId,
                                })}
                                placeholder={l('日配额', 'Daily limit')}
                                className="desk-field h-6 w-24 text-[10.5px] tabular-nums"
                              />
                            </div>
                            {dailyPct !== null && (
                              <>
                                <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--desk-bg-surface)' }}>
                                  <div
                                    className="h-full rounded-full"
                                    style={{
                                      width: `${dailyPct}%`,
                                      background: dailyPct > 90 ? 'var(--desk-danger)' : dailyPct > 70 ? 'var(--desk-warning)' : 'var(--desk-accent)',
                                    }}
                                  />
                                </div>
                                {dailyRemaining !== null && dailyRemainPct !== null && (
                                  <div
                                    className="text-[10px] tabular-nums"
                                    style={{
                                      color:
                                        dailyRemaining < 0
                                          ? 'var(--desk-danger)'
                                          : 'var(--desk-text-secondary)',
                                    }}
                                  >
                                    {dailyRemaining < 0
                                      ? l(
                                          `已超额 ${formatCompactTokens(p.todayTokens - dailyLimit)}`,
                                          `Over by ${formatCompactTokens(p.todayTokens - dailyLimit)}`
                                        )
                                      : l(
                                          `剩余 ${formatCompactTokens(dailyRemaining)} (${Math.round(dailyRemainPct)}%)`,
                                          `Remaining ${formatCompactTokens(dailyRemaining)} (${Math.round(dailyRemainPct)}%)`
                                        )}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center justify-between text-[10.5px]">
                              <span style={{ color: 'var(--desk-text-secondary)' }}>
                                {l(`本月 ${formatCompactTokens(p.monthTokens)}`, `Month ${formatCompactTokens(p.monthTokens)}`)}
                              </span>
                              <input
                                type="number"
                                min={0}
                                value={
                                  quotaDrafts[p.providerKey]?.monthly ??
                                  (monthlyLimit ? String(monthlyLimit) : '')
                                }
                                onChange={(e) =>
                                  setQuotaDrafts((prev) => ({
                                    ...prev,
                                    [p.providerKey]: {
                                      ...(prev[p.providerKey] ?? {}),
                                      monthly: e.target.value,
                                    },
                                  }))
                                }
                                onBlur={() => commitQuotaDraft(p.providerKey, 'monthly')}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault()
                                    commitQuotaDraft(p.providerKey, 'monthly')
                                  }
                                }}
                                aria-label={l('{name} 月配额', '{name} monthly limit', {
                                  name: p.providerLabel || p.providerId,
                                })}
                                placeholder={l('月配额', 'Monthly limit')}
                                className="desk-field h-6 w-24 text-[10.5px] tabular-nums"
                              />
                            </div>
                            {monthlyPct !== null && (
                              <>
                                <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--desk-bg-surface)' }}>
                                  <div
                                    className="h-full rounded-full"
                                    style={{
                                      width: `${monthlyPct}%`,
                                      background: monthlyPct > 90 ? 'var(--desk-danger)' : monthlyPct > 70 ? 'var(--desk-warning)' : 'var(--desk-accent)',
                                    }}
                                  />
                                </div>
                                {monthlyRemaining !== null && monthlyRemainPct !== null && (
                                  <div
                                    className="text-[10px] tabular-nums"
                                    style={{
                                      color:
                                        monthlyRemaining < 0
                                          ? 'var(--desk-danger)'
                                          : 'var(--desk-text-secondary)',
                                    }}
                                  >
                                    {monthlyRemaining < 0
                                      ? l(
                                          `已超额 ${formatCompactTokens(p.monthTokens - monthlyLimit)}`,
                                          `Over by ${formatCompactTokens(p.monthTokens - monthlyLimit)}`
                                        )
                                      : l(
                                          `剩余 ${formatCompactTokens(monthlyRemaining)} (${Math.round(monthlyRemainPct)}%)`,
                                          `Remaining ${formatCompactTokens(monthlyRemaining)} (${Math.round(monthlyRemainPct)}%)`
                                        )}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })
                )}
              </div>

              {(usageOverview?.sessions ?? []).length > 0 && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold text-[12.5px]">{l('会话上下文占用明细', 'Session Context Breakdown')}</div>
                    {usageOverview!.sessions.length > 20 && (
                      <div className="text-[10.5px] tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
                        {l('仅显示前 20 条，共 {total} 条', 'Showing first 20 of {total}', {
                          total: usageOverview!.sessions.length,
                        })}
                      </div>
                    )}
                  </div>
                  <div className="desk-card overflow-auto max-h-[420px]">
                    <table className="w-full text-[11px] border-collapse tabular-nums">
                      <thead className="sticky top-0 z-10" style={{ background: 'var(--desk-bg-surface)' }}>
                        <tr>
                          <th className="text-left px-3 py-1.5 font-medium">{l('会话', 'Session')}</th>
                          <th className="text-left px-2 py-1.5 font-medium">{l('模型', 'Model')}</th>
                          <th className="text-right px-2 py-1.5 font-medium">{l('轮次', 'Turns')}</th>
                          <th className="text-right px-2 py-1.5 font-medium">{l('累计 Token', 'Total Tokens')}</th>
                          <th className="text-right px-3 py-1.5 font-medium">{l('上下文占用', 'Context Usage')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {usageOverview!.sessions.slice(0, 20).map((s) => {
                          const pct =
                            s.contextMaxTokens && s.contextMaxTokens > 0 && s.contextUsedTokens !== undefined
                              ? Math.min(100, Math.round((s.contextUsedTokens / s.contextMaxTokens) * 100))
                              : null
                          return (
                            <tr key={s.sessionId} style={{ borderTop: '1px solid var(--desk-separator)' }}>
                              <td
                                className="px-3 py-1.5 truncate max-w-[180px]"
                                title={s.sessionTitle || s.sessionId}
                              >
                                {s.sessionTitle || s.sessionId}
                              </td>
                              <td
                                className="px-2 py-1.5 font-mono text-[10px] truncate max-w-[140px]"
                                title={s.model ? formatAcpModelDisplay(s.model) : s.runtimeId}
                              >
                                {s.model ? formatAcpModelDisplay(s.model) : s.runtimeId}
                              </td>
                              <td className="px-2 py-1.5 text-right">{s.turnCount}</td>
                              <td className="px-2 py-1.5 text-right">{s.totalTokens.toLocaleString()}</td>
                              <td className="px-3 py-1.5 text-right">
                                {pct !== null
                                  ? `${formatCompactTokens(s.contextUsedTokens ?? 0)} / ${formatCompactTokens(s.contextMaxTokens ?? 0)} (${pct}%)`
                                  : '—'}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {settingsTab === 'voice' && <VoiceSettingsTab rpc={rpc} />}
          {settingsTab === 'remote' && <RemoteBridgeSettingsTab rpc={rpc} />}
          {settingsTab === 'deck' && (
            <div className="flex flex-col gap-3 max-w-[640px]">
              <SettingsNoticeBar notice={deckNotice.notice} onDismiss={deckNotice.clear} />

              <div className="desk-card p-3 flex flex-col gap-2.5">
                <div className="font-semibold text-[length:var(--desk-fs-md)]">
                  {l('运行模式', 'Run Mode')}
                </div>
                <div
                  data-settings-mode-switcher="true"
                  className="flex flex-wrap items-center gap-2"
                >
                  <div className="desk-segmented shrink-0">
                    <button
                      type="button"
                      data-active={wmMode === 'agent-deck'}
                      onClick={() => handleSwitchLayoutMode('agent-deck')}
                      className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                    >
                      {l('智能优先模式', 'Smart-First')}
                    </button>
                    <button
                      type="button"
                      data-active={wmMode === 'smart-overlay'}
                      onClick={() => handleSwitchLayoutMode('smart-overlay')}
                      className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                    >
                      {l('智能叠加模式', 'Smart Overlay')}
                    </button>
                  </div>
                  <select
                    aria-label={l('传统窗口模式', 'Traditional Window Mode')}
                    value={
                      wmMode === 'free' ||
                      wmMode === 'tiling' ||
                      wmMode === 'grid' ||
                      wmMode === 'monocle'
                        ? wmMode
                        : ''
                    }
                    onChange={(e) => {
                      const next = e.target.value as LayoutMode
                      if (next) handleSwitchLayoutMode(next)
                    }}
                    className="desk-field h-7 text-[length:var(--desk-fs-xs)] w-44 py-0"
                  >
                    <option value="">{l('传统窗口模式…', 'Traditional mode…')}</option>
                    <option value="free">{l('自由窗口 (free)', 'Free (free)')}</option>
                    <option value="tiling">{l('Dwindle 平铺 (tiling)', 'Dwindle Tiling (tiling)')}</option>
                    <option value="grid">{l('网格布局 (grid)', 'Grid (grid)')}</option>
                    <option value="monocle">{l('单窗堆叠 (monocle)', 'Monocle (monocle)')}</option>
                  </select>
                </div>
                <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                  {wmMode === 'smart-overlay'
                    ? l(
                        '智能叠加模式保留原生桌面、任务栏、Aero Snap 与系统热键，仅提供边缘聊天抽屉、悬浮胶囊 Dock、Spotlight 与独立挂件小窗。',
                        'Smart Overlay keeps native desktop, taskbar, Aero Snap, and system hotkeys untouched—providing only the edge chat drawer, floating capsule dock, Spotlight, and compact widget windows.'
                      )
                    : l(
                        '切换为全局模式，不改写您原有任务栏、壁纸与分屏覆写配置。',
                        'Global shell mode switch; your saved taskbar, wallpaper, and per-monitor overrides stay preserved.'
                      )}
                </div>
              </div>

              {((wmMode !== 'agent-deck' && wmMode !== 'smart-overlay') ||
                Object.keys(perMonitorModes).length > 0) && (
                <div className="flex flex-col gap-2">
                  {wmMode !== 'agent-deck' && wmMode !== 'smart-overlay' && (
                    <div className="desk-card p-3 flex items-center justify-between gap-2 text-[length:var(--desk-fs-xs)]">
                      <span style={{ color: 'var(--desk-warning)' }}>
                        {l(
                          `当前仍处于旧版窗口模式（${wmMode}），可一键切换回智能优先模式`,
                          `Currently in legacy window mode (${wmMode}). Switch back to Smart-First mode.`
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleSwitchLayoutMode('agent-deck')}
                        className="desk-btn desk-btn-sm shrink-0"
                      >
                        {l('切换回智能优先模式', 'Switch to Smart-First')}
                      </button>
                    </div>
                  )}
                  {Object.keys(perMonitorModes).length > 0 && (
                    <div className="flex items-center justify-between gap-2 text-[length:var(--desk-fs-xs)] pt-1">
                      <span style={{ color: 'var(--desk-warning)' }}>
                        {l(
                          `当前存在 ${Object.keys(perMonitorModes).length} 个显示器独立布局覆盖（${Object.entries(perMonitorModes).map(([k, m]) => `${k}: ${m}`).join('，')}）`,
                          `${Object.keys(perMonitorModes).length} per-monitor layout override(s) active (${Object.entries(perMonitorModes).map(([k, m]) => `${k}: ${m}`).join(', ')})`
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const keys = Object.keys(perMonitorModes)
                          setPerMonitorModes({})
                          void Promise.all(
                            keys.map((k) => rpc.invoke('wm.setDisplayMode', k, null))
                          ).catch(() => undefined)
                        }}
                        className="desk-btn desk-btn-sm shrink-0"
                      >
                        {l('清除分屏覆盖', 'Clear Overrides')}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {wmMode === 'smart-overlay' ? (
                <div className="flex flex-col gap-3" data-smart-overlay-settings="true">
                  <div className="desk-card p-3 flex flex-col gap-3">
                    <div className="font-semibold text-[length:var(--desk-fs-sm)]">
                      {l('边缘聊天抽屉', 'Edge Chat Drawer')}
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[length:var(--desk-fs-sm)] font-medium">
                          {l('抽屉方向', 'Drawer Side')}
                        </div>
                        <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                          {l('可独立覆写或切回跟随智能优先模式方向', 'Override independently or follow Smart-First pager side')}
                        </div>
                      </div>
                      <div className="desk-segmented shrink-0">
                        <button
                          type="button"
                          data-active={smartOverlayPagerSideOverride === null}
                          onClick={() => handleUpdateSmartOverlayConfig({ pagerSide: null })}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('跟随默认', 'Follow')}
                        </button>
                        <button
                          type="button"
                          data-active={smartOverlayPagerSideOverride === 'right'}
                          onClick={() => handleUpdateSmartOverlayConfig({ pagerSide: 'right' })}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('右侧', 'Right')}
                        </button>
                        <button
                          type="button"
                          data-active={smartOverlayPagerSideOverride === 'left'}
                          onClick={() => handleUpdateSmartOverlayConfig({ pagerSide: 'left' })}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('左侧', 'Left')}
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('收起边缘形态', 'Retracted Edge Mode')}</span>
                      <div className="desk-segmented shrink-0">
                        <button
                          type="button"
                          data-active={smartOverlayConfig.retractedEdgeMode === 'thin-handle'}
                          onClick={() => handleUpdateSmartOverlayConfig({ retractedEdgeMode: 'thin-handle' })}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('极细拉手', 'Thin Handle')}
                        </button>
                        <button
                          type="button"
                          data-active={smartOverlayConfig.retractedEdgeMode === 'hidden'}
                          onClick={() => handleUpdateSmartOverlayConfig({ retractedEdgeMode: 'hidden' })}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('完全隐藏', 'Hidden')}
                        </button>
                        <button
                          type="button"
                          data-active={smartOverlayConfig.retractedEdgeMode === 'peek'}
                          onClick={() => handleUpdateSmartOverlayConfig({ retractedEdgeMode: 'peek' })}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('全高露边', 'Full Peek')}
                        </button>
                      </div>
                    </div>

                    <label className="flex items-center justify-between gap-3">
                      <span className="text-[length:var(--desk-fs-sm)] tabular-nums">
                        {l(
                          `抽屉宽度比例 (${Math.round(smartOverlayConfig.drawerWidthRatio * 100)}%)`,
                          `Drawer Width (${Math.round(smartOverlayConfig.drawerWidthRatio * 100)}%)`
                        )}
                      </span>
                      <input
                        type="range"
                        min={45}
                        max={100}
                        step={5}
                        value={Math.round(smartOverlayConfig.drawerWidthRatio * 100)}
                        onChange={(e) =>
                          handleUpdateSmartOverlayConfig({
                            drawerWidthRatio: Number(e.target.value) / 100,
                          })
                        }
                        className="w-44"
                      />
                    </label>

                    <div className="flex items-center justify-between">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('失焦自动收起', 'Auto-Retract on Blur')}</span>
                      <PillSwitch
                        checked={smartOverlayConfig.autoRetractOnBlur}
                        onChange={(v) => handleUpdateSmartOverlayConfig({ autoRetractOnBlur: v })}
                        ariaLabel={l('失焦自动收起', 'Auto-Retract on Blur')}
                      />
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('全局 Win+←/→ 拉出抽屉', 'Global Win+Left/Right Pull')}</span>
                      <PillSwitch
                        checked={smartOverlayConfig.globalWinArrowPull}
                        onChange={(v) => handleUpdateSmartOverlayConfig({ globalWinArrowPull: v })}
                        ariaLabel={l('全局 Win+←/→ 拉出抽屉', 'Global Win+Left/Right Pull')}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('默认弹出屏', 'Target Display')}</span>
                      <select
                        value={smartOverlayConfig.drawerDisplayTarget}
                        onChange={(e) =>
                          handleUpdateSmartOverlayConfig({
                            drawerDisplayTarget: e.target.value as SmartOverlayConfig['drawerDisplayTarget'],
                          })
                        }
                        className="desk-field h-7 text-[length:var(--desk-fs-xs)] w-44 py-0"
                      >
                        <option value="primary">{l('主显示器', 'Primary Display')}</option>
                        <option value="active">{l('当前活跃屏', 'Active Display')}</option>
                      </select>
                    </div>
                  </div>

                  <div className="desk-card p-3 flex flex-col gap-3">
                    <div className="font-semibold text-[length:var(--desk-fs-sm)]">
                      {l('底部任务栏 Dock', 'Taskbar Dock')}
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[length:var(--desk-fs-sm)] font-medium">
                          {l('Windows 任务栏接管', 'Windows Taskbar Takeover')}
                        </div>
                        <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                          {l('隐藏系统原生任务栏并由底部 Dock 预留工作区取代', 'Hide the native taskbar and reserve workspace for the bottom Dock')}
                        </div>
                      </div>
                      <div className="desk-segmented shrink-0">
                        <button
                          type="button"
                          data-active={taskbarMode === 'immersive'}
                          onClick={() => handleSetTaskbarMode('immersive')}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('隐藏任务栏', 'Hidden')}
                        </button>
                        <button
                          type="button"
                          data-active={taskbarMode === 'autohide'}
                          onClick={() => handleSetTaskbarMode('autohide')}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('自动隐藏', 'Auto-Hide')}
                        </button>
                        <button
                          type="button"
                          data-active={taskbarMode === 'native'}
                          onClick={() => handleSetTaskbarMode('native')}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('原生任务栏', 'Native')}
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('停靠位置', 'Position')}</span>
                      <select
                        value={smartOverlayConfig.dock.position}
                        onChange={(e) =>
                          handleUpdateSmartOverlayConfig({
                            dock: {
                              position: e.target.value as SmartOverlayConfig['dock']['position'],
                            },
                          })
                        }
                        className="desk-field h-7 text-[length:var(--desk-fs-xs)] w-44 py-0"
                      >
                        <option value="top-center">{l('顶部居中', 'Top Center')}</option>
                        <option value="bottom-center">{l('底部居中', 'Bottom Center')}</option>
                        <option value="left-center">{l('左侧居中', 'Left Center')}</option>
                        <option value="right-center">{l('右侧居中', 'Right Center')}</option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('自动隐藏', 'Auto-Hide')}</span>
                      <div className="desk-segmented shrink-0">
                        <button
                          type="button"
                          data-active={smartOverlayConfig.dock.autoHide === 'hover'}
                          onClick={() => handleUpdateSmartOverlayConfig({ dock: { autoHide: 'hover' } })}
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('悬停展开', 'Hover')}
                        </button>
                        <button
                          type="button"
                          data-active={smartOverlayConfig.dock.autoHide === 'always-visible'}
                          onClick={() =>
                            handleUpdateSmartOverlayConfig({ dock: { autoHide: 'always-visible' } })
                          }
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('常驻显示', 'Always Visible')}
                        </button>
                      </div>
                    </div>

                    <label className="flex items-center justify-between gap-3">
                      <span className="text-[length:var(--desk-fs-sm)] tabular-nums">
                        {l(
                          `胶囊大小 (${smartOverlayConfig.dock.size ?? OVERLAY_DOCK_SIZE_DEFAULT_DIP}px)`,
                          `Capsule Size (${smartOverlayConfig.dock.size ?? OVERLAY_DOCK_SIZE_DEFAULT_DIP}px)`
                        )}
                      </span>
                      <input
                        type="range"
                        min={32}
                        max={72}
                        step={2}
                        value={smartOverlayConfig.dock.size}
                        onChange={(e) =>
                          handleUpdateSmartOverlayConfig({
                            dock: { size: Number(e.target.value) },
                          })
                        }
                        className="w-44"
                      />
                    </label>

                    <div className="flex items-center justify-between">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('全屏应用覆盖时自动隐藏', 'Hide on Fullscreen Apps')}</span>
                      <PillSwitch
                        checked={smartOverlayConfig.dock.fullscreenAutoHide}
                        onChange={(v) =>
                          handleUpdateSmartOverlayConfig({ dock: { fullscreenAutoHide: v } })
                        }
                        ariaLabel={l('全屏应用覆盖时自动隐藏', 'Hide on Fullscreen Apps')}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[length:var(--desk-fs-sm)] font-medium">
                          {l('窗口最大化时隐藏 Dock', 'Hide Dock on Maximized Windows')}
                        </div>
                        <div
                          className="text-[length:var(--desk-fs-xs)]"
                          style={{ color: 'var(--desk-text-secondary)' }}
                        >
                          {l(
                            '开启后最大化窗口占满屏幕，鼠标移至停靠边缘时弹出 Dock',
                            'Maximized windows use full screen height; move cursor to the docked edge to reveal Dock'
                          )}
                        </div>
                      </div>
                      <PillSwitch
                        checked={smartOverlayConfig.dock.hideOnMaximized}
                        onChange={(v) =>
                          handleUpdateSmartOverlayConfig({ dock: { hideOnMaximized: v } })
                        }
                        ariaLabel={l('窗口最大化时隐藏 Dock', 'Hide Dock on Maximized Windows')}
                      />
                    </div>
                  </div>

                  <div className="desk-card p-3 flex flex-col gap-3">
                    <div className="font-semibold text-[length:var(--desk-fs-sm)]">
                      {l('独立挂件小窗', 'Standalone Widget Windows')}
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('启用独立挂件小窗', 'Enable Widget Windows')}</span>
                      <PillSwitch
                        checked={smartOverlayConfig.widgets.enabled}
                        onChange={(v) =>
                          handleUpdateSmartOverlayConfig({ widgets: { enabled: v } })
                        }
                        ariaLabel={l('启用独立挂件小窗', 'Enable Widget Windows')}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[length:var(--desk-fs-sm)]">{l('新挂件默认层级', 'Default Window Layer')}</span>
                      <div className="desk-segmented shrink-0">
                        <button
                          type="button"
                          data-active={!smartOverlayConfig.widgets.defaultPinned}
                          onClick={() =>
                            handleUpdateSmartOverlayConfig({ widgets: { defaultPinned: false } })
                          }
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('桌面置底', 'Desktop Bottom')}
                        </button>
                        <button
                          type="button"
                          data-active={smartOverlayConfig.widgets.defaultPinned}
                          onClick={() =>
                            handleUpdateSmartOverlayConfig({ widgets: { defaultPinned: true } })
                          }
                          className="desk-segmented-item text-[length:var(--desk-fs-xs)]"
                        >
                          {l('悬浮置顶', 'Floating Top')}
                        </button>
                      </div>
                    </div>

                    <label className="flex items-center justify-between gap-3">
                      <span className="text-[length:var(--desk-fs-sm)] tabular-nums">
                        {l(
                          `最大并发小窗数 (${smartOverlayConfig.widgets.maxOpenWindows})`,
                          `Max Open Windows (${smartOverlayConfig.widgets.maxOpenWindows})`
                        )}
                      </span>
                      <input
                        type="range"
                        min={OVERLAY_WIDGET_MAX_OPEN_MIN}
                        max={OVERLAY_WIDGET_MAX_OPEN_MAX}
                        step={1}
                        value={smartOverlayConfig.widgets.maxOpenWindows}
                        onChange={(e) =>
                          handleUpdateSmartOverlayConfig({
                            widgets: { maxOpenWindows: Number(e.target.value) },
                          })
                        }
                        className="w-44"
                      />
                    </label>
                  </div>
                </div>
              ) : (
                <div className="desk-card p-3 flex flex-col gap-3">
                <div className="font-semibold">{l('智能优先模式（agent-deck）设置', 'Smart-First Mode (agent-deck) Settings')}</div>

                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[12px] font-medium">{l('翻页区域方向', 'Pager Side')}</div>
                    <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l(
                        '决定按 Win+→ 还是 Win+← 进入翻页区（主页向反方向抽屉收起并露边）',
                        'Choose whether Win+→ or Win+← enters the pager deck (home peeks on the opposite edge)'
                      )}
                    </div>
                  </div>
                  <div className="desk-segmented shrink-0">
                    <button
                      data-active={(deckConfig?.pagerSide ?? 'right') === 'right'}
                      onClick={() => void handleUpdateDeckConfig({ pagerSide: 'right' })}
                      className="desk-segmented-item text-[11px]"
                    >
                      {l('右侧 (Win+→)', 'Right (Win+→)')}
                    </button>
                    <button
                      data-active={deckConfig?.pagerSide === 'left'}
                      onClick={() => void handleUpdateDeckConfig({ pagerSide: 'left' })}
                      className="desk-segmented-item text-[11px]"
                    >
                      {l('左侧 (Win+←)', 'Left (Win+←)')}
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[12px] font-medium">{l('放大态再次按 Win+左右键', 'Win+Left/Right While Expanded')}</div>
                    <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l(
                        '默认 1 步恢复为堆叠页面并直接翻到相邻页',
                        'By default, restores to stacked cards and steps to the adjacent page in one press'
                      )}
                    </div>
                  </div>
                  <div className="desk-segmented shrink-0">
                    <button
                      data-active={(deckConfig?.expandedArrowBehavior ?? 'restore-and-step') === 'restore-and-step'}
                      onClick={() => void handleUpdateDeckConfig({ expandedArrowBehavior: 'restore-and-step' })}
                      className="desk-segmented-item text-[11px]"
                    >
                      {l('恢复并翻页', 'Restore & Step')}
                    </button>
                    <button
                      data-active={deckConfig?.expandedArrowBehavior === 'restore-only'}
                      onClick={() => void handleUpdateDeckConfig({ expandedArrowBehavior: 'restore-only' })}
                      className="desk-segmented-item text-[11px]"
                    >
                      {l('仅恢复卡片', 'Restore Only')}
                    </button>
                  </div>
                </div>

                <label className="flex items-center justify-between gap-3">
                  <span className="text-[12px]">
                    {l(`露边宽度 (${deckConfig?.peekWidthDip ?? 48}px)`, `Peek Width (${deckConfig?.peekWidthDip ?? 48}px)`)}
                  </span>
                  <input
                    type="range"
                    min={24}
                    max={96}
                    step={4}
                    value={deckConfig?.peekWidthDip ?? 48}
                    onChange={(e) => void handleUpdateDeckConfig({ peekWidthDip: Number(e.target.value) })}
                    className="w-44"
                  />
                </label>

                <label className="flex items-center justify-between gap-3">
                  <span className="text-[12px]">
                    {l(
                      `两侧可见堆叠层数 (${deckConfig?.maxVisibleStackDepth ?? 2})`,
                      `Visible Stack Depth (${deckConfig?.maxVisibleStackDepth ?? 2})`
                    )}
                  </span>
                  <input
                    type="range"
                    min={1}
                    max={4}
                    step={1}
                    value={deckConfig?.maxVisibleStackDepth ?? 2}
                    onChange={(e) => void handleUpdateDeckConfig({ maxVisibleStackDepth: Number(e.target.value) })}
                    className="w-44"
                  />
                </label>

                <label className="flex items-center justify-between gap-3">
                  <span className="text-[12px]">
                    {l(
                      `前台卡片宽度占比 (${Math.round((deckConfig?.activePageWidthRatio ?? 0.76) * 100)}%)`,
                      `Active Card Width (${Math.round((deckConfig?.activePageWidthRatio ?? 0.76) * 100)}%)`
                    )}
                  </span>
                  <input
                    type="range"
                    min={55}
                    max={92}
                    step={1}
                    value={Math.round((deckConfig?.activePageWidthRatio ?? 0.76) * 100)}
                    onChange={(e) => void handleUpdateDeckConfig({ activePageWidthRatio: Number(e.target.value) / 100 })}
                    className="w-44"
                  />
                </label>

                <div className="flex items-center justify-between gap-3">
                  <span className="text-[12px]">{l('主页态新开窗口行为', 'New Window Behavior on Home')}</span>
                  <select
                    value={deckConfig?.onNewWindowInHome ?? 'enter-deck'}
                    aria-label={l('主页态新开窗口行为', 'New Window Behavior on Home')}
                    onChange={(e) =>
                      void handleUpdateDeckConfig({
                        onNewWindowInHome: e.target.value as DeckConfig['onNewWindowInHome'],
                      })
                    }
                    className="desk-field h-7 text-[11.5px] w-44 py-0"
                  >
                    <option value="enter-deck">{l('自动切到翻页区', 'Switch to pager deck')}</option>
                    <option value="enter-expanded">{l('直接放大新窗口', 'Expand new window')}</option>
                    <option value="stay-home">{l('留在智体主页', 'Stay on agent home')}</option>
                  </select>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-[12px]">{l('返回主页后记住上次页码', 'Remember Last Page on Home')}</span>
                  <PillSwitch
                    checked={deckConfig?.rememberLastPage !== false}
                    onChange={(v) => void handleUpdateDeckConfig({ rememberLastPage: v })}
                    ariaLabel={l('记住上次页码', 'Remember last page')}
                  />
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-[12px]">{l('翻页态显示底部 Dock 栏', 'Show Bottom Deck Dock')}</span>
                  <PillSwitch
                    checked={deckConfig?.showDeckHud !== false}
                    onChange={(v) => void handleUpdateDeckConfig({ showDeckHud: v })}
                    ariaLabel={l('显示底部 Dock 栏', 'Show bottom Deck Dock')}
                  />
                </div>

                <label
                  className={`flex items-center justify-between gap-3 ${
                    deckConfig?.showDeckHud === false ? 'opacity-55' : ''
                  }`}
                >
                  <div>
                    <div className="text-[12px] font-medium">
                      {l(
                        `底部 Dock 大小 (${normalizeDeckHudSize(deckConfig?.deckHudSize)}px)`,
                        `Deck Dock Size (${normalizeDeckHudSize(deckConfig?.deckHudSize)}px)`
                      )}
                    </div>
                    <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l(
                        '调整窗口堆叠界面底部 Dock 高度与图标尺寸，舞台底边距会自动适配',
                        'Adjust bottom Dock height and icon size in the window deck; stage clearance adapts automatically'
                      )}
                    </div>
                  </div>
                  <input
                    type="range"
                    min={DECK_HUD_SIZE_MIN_DIP}
                    max={DECK_HUD_SIZE_MAX_DIP}
                    step={2}
                    value={normalizeDeckHudSize(deckConfig?.deckHudSize)}
                    onChange={(e) =>
                      void handleUpdateDeckConfig({ deckHudSize: Number(e.target.value) })
                    }
                    data-deck-hud-size-slider="true"
                    aria-label={l('底部 Dock 大小', 'Deck Dock size')}
                    className="w-44 shrink-0"
                  />
                </label>
              </div>
              )}
            </div>
          )}
        </main>
      </div>
      </div>

      {/* 不透明实色“添加/编辑提供商”弹窗 */}
      {modalMode && (
        <div
          className="absolute inset-0 flex items-center justify-center p-6 desk-scrim"
          style={{ zIndex: 1100 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) closeProviderModal()
          }}
        >
          <div
            ref={providerModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-provider-modal-title"
            className="w-full max-w-[640px] max-h-full flex flex-col overflow-hidden desk-surface-solid desk-modal rounded-2xl"
          >
            <div
              className="px-5 py-3.5 flex items-center justify-between gap-3 shrink-0"
              style={{ borderBottom: '1px solid var(--desk-separator)' }}
            >
              <div>
                <div id="settings-provider-modal-title" className="font-semibold text-[14px]">
                  {modalMode === 'acp'
                    ? acpDraft?.isNew
                      ? l('添加本地 ACP 智能体', 'Add Local ACP Agent')
                      : l(`编辑 ACP 智能体：${acpDraft?.id}`, `Edit ACP Agent: ${acpDraft?.id}`)
                    : providerDraft?.isNew
                      ? l('添加自定义提供商', 'Add Custom Provider')
                      : l(`编辑模型提供商：${providerDraft?.id}`, `Edit Model Provider: ${providerDraft?.id}`)}
                </div>
                <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                  {l(
                    '支持选择第三方预设、按 API 协议添加自定义链接，或接入本地 ACP 智能体',
                    'Choose a third-party preset, configure a custom API endpoint, or connect a local ACP agent'
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={closeProviderModal}
                className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
                aria-label={l('关闭弹窗', 'Close dialog')}
              >
                <X size={14} />
              </button>
            </div>

            {((modalMode !== 'acp' && providerDraft?.isNew) || (modalMode === 'acp' && acpDraft?.isNew)) && (
              <div
                className="px-5 pt-3 pb-2 shrink-0"
                style={{ borderBottom: '1px solid var(--desk-separator)' }}
              >
                <div
                  className="desk-segmented w-full"
                  role="tablist"
                  aria-label={l('添加方式', 'Add mode')}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={modalMode === 'preset'}
                    data-active={modalMode === 'preset'}
                    onKeyDown={handleRadioGroupKeyDown}
                    onClick={() => switchProviderModalMode('preset')}
                    className="desk-segmented-item flex-1 justify-center text-[12px]"
                  >
                    {l('第三方模型提供商', 'Provider Presets')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={modalMode === 'custom-api'}
                    data-active={modalMode === 'custom-api'}
                    onKeyDown={handleRadioGroupKeyDown}
                    onClick={() => switchProviderModalMode('custom-api')}
                    className="desk-segmented-item flex-1 justify-center text-[12px]"
                  >
                    {l('自定义模型 API', 'Custom Model API')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={modalMode === 'acp'}
                    data-active={modalMode === 'acp'}
                    onKeyDown={handleRadioGroupKeyDown}
                    onClick={() => switchProviderModalMode('acp')}
                    className="desk-segmented-item flex-1 justify-center text-[12px]"
                  >
                    {l('本地 ACP 智能体', 'Local ACP Agent')}
                  </button>
                </div>
              </div>
            )}

            <div className="flex-1 overflow-y-auto px-5 py-4 flex flex-col gap-3 text-[12px]">
              {(modalMode === 'preset' || modalMode === 'custom-api') && providerDraft && (() => {
                const activePreset = THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === selectedPresetId)
                const protoMeta =
                  LLM_API_PROTOCOL_OPTIONS.find((o) => o.value === providerDraft.api) ??
                  LLM_API_PROTOCOL_OPTIONS[0]
                return (
                  <>
                    {modalMode === 'preset' && providerDraft.isNew && (
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>{l('选择第三方提供商', 'Choose a Provider Preset')}</span>
                        <select
                          value={selectedPresetId}
                          data-modal-autofocus
                          onChange={(e) => handleSelectPreset(e.target.value)}
                          className="desk-field h-8 text-[12px]"
                        >
                          {THIRD_PARTY_PROVIDER_PRESETS.map((preset) => (
                            <option key={preset.id} value={preset.id}>
                              {l(
                                `${getPresetDisplayLabel(preset.id, preset.label, l)}（${preset.api}）`,
                                `${getPresetDisplayLabel(preset.id, preset.label, l)} (${preset.api})`
                              )}
                            </option>
                          ))}
                        </select>
                        {activePreset?.desc && (
                          <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            {getPresetDisplayDesc(activePreset.id, activePreset.desc, l)}
                            {activePreset.envVar
                              ? l(` · 支持环境变量 ${activePreset.envVar}`, ` · Supports env var ${activePreset.envVar}`)
                              : ''}
                          </span>
                        )}
                      </label>
                    )}

                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>
                          {l('提供商 ID（小写字母/数字/-）', 'Provider ID (lowercase / digits / -)')}
                        </span>
                        <input
                          value={providerDraft.id}
                          disabled={!providerDraft.isNew}
                          data-modal-autofocus={providerDraft.isNew ? true : undefined}
                          onKeyDown={submitProviderOnEnter}
                          onChange={(e) =>
                            setProviderDraft({
                              ...providerDraft,
                              id: e.target.value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'),
                            })
                          }
                          placeholder="my-provider"
                          className="desk-field h-8 text-[12px] font-mono disabled:opacity-60"
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>{l('显示名称', 'Display Name')}</span>
                        <input
                          value={providerDraft.label}
                          // 编辑已有提供商时 ID 不可改，焦点落在第一个可编辑输入框
                          data-modal-autofocus={providerDraft.isNew ? undefined : true}
                          onKeyDown={submitProviderOnEnter}
                          onChange={(e) => setProviderDraft({ ...providerDraft, label: e.target.value })}
                          placeholder={l('例如：公司网关 / SiliconFlow', 'e.g. Company Gateway / SiliconFlow')}
                          className="desk-field h-8 text-[12px]"
                        />
                      </label>
                    </div>

                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>{l('API 协议', 'API Protocol')}</span>
                      <select
                        value={providerDraft.api}
                        onChange={(e) =>
                          setProviderDraft({
                            ...providerDraft,
                            api: e.target.value as LlmApiProtocol,
                          })
                        }
                        className="desk-field h-8 text-[12px]"
                      >
                        {LLM_API_PROTOCOL_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {getProtocolHint(protoMeta.value, protoMeta.hint, l)}
                      </span>
                    </label>

                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>Base URL</span>
                      <input
                        value={providerDraft.baseUrl}
                        onKeyDown={submitProviderOnEnter}
                        onChange={(e) => setProviderDraft({ ...providerDraft, baseUrl: e.target.value })}
                        placeholder={protoMeta.placeholder}
                        className="desk-field h-8 text-[12px] font-mono"
                      />
                    </label>

                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>
                        {l(
                          'API Key（编辑时留空则保留原有 Key 或读取环境变量）',
                          'API Key (leave blank when editing to keep the existing key or use env var)'
                        )}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type={showApiKey ? 'text' : 'password'}
                          value={providerDraft.apiKey}
                          onKeyDown={submitProviderOnEnter}
                          onChange={(e) => setProviderDraft({ ...providerDraft, apiKey: e.target.value })}
                          placeholder="sk-..."
                          className="desk-field h-8 text-[12px] font-mono flex-1"
                        />
                        <button
                          type="button"
                          onClick={() => setShowApiKey((v) => !v)}
                          className="desk-btn desk-btn-sm desk-btn-icon h-8 w-8 shrink-0"
                          title={showApiKey ? l('隐藏 Key', 'Hide Key') : l('显示 Key', 'Show Key')}
                          aria-label={showApiKey ? l('隐藏 Key', 'Hide Key') : l('显示 Key', 'Show Key')}
                        >
                          {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                      </div>
                    </label>

                    <div
                      className="desk-card p-3 flex flex-col gap-2"
                      style={{ borderColor: 'var(--desk-separator)' }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[11.5px]">
                          {l(
                            `可用模型列表（已选 ${providerDraft.models.length} 个）`,
                            `Available Models (${providerDraft.models.length} selected)`
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleDiscoverModels()}
                          disabled={discoveringModels}
                          className="desk-btn desk-btn-sm desk-pressable"
                        >
                          {discoveringModels ? (
                            <>
                              <Loader2 size={11} className="animate-spin" /> {l('获取中...', 'Fetching...')}
                            </>
                          ) : (
                            <>
                              <RefreshCw size={11} /> {l('获取可用模型', 'Fetch Models')}
                            </>
                          )}
                        </button>
                      </div>

                      {discoverMsg && (
                        <div
                          className="text-[11px]"
                          role={discoverMsg.isError ? 'alert' : 'status'}
                          style={{
                            color: discoverMsg.isError
                              ? 'var(--desk-warning)'
                              : 'var(--desk-success)',
                          }}
                        >
                          {discoverMsg.text}
                        </div>
                      )}

                      {discoveredIds.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto py-0.5">
                          {discoveredIds.map((item) => {
                            const selected = providerDraft.models.some((m) => m.id === item.id)
                            return (
                              <button
                                key={`disc-${item.id}`}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => toggleModelInDraft(item)}
                                className={`desk-chip cursor-pointer ${selected ? 'desk-chip-success' : ''}`}
                              >
                                {selected ? '✓ ' : '+ '}
                                {item.id}
                              </button>
                            )
                          })}
                        </div>
                      )}

                      <div className="flex items-center gap-1.5">
                        <input
                          value={manualModelInput}
                          aria-label={l('手动输入 Model ID', 'Enter a Model ID manually')}
                          onChange={(e) => setManualModelInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                              e.preventDefault()
                              handleAddManualModel()
                            }
                          }}
                          placeholder={l('手动输入 Model ID 后按回车添加...', 'Type a Model ID and press Enter to add...')}
                          className="desk-field h-7 text-[11.5px] font-mono flex-1"
                        />
                        <button
                          type="button"
                          onClick={handleAddManualModel}
                          disabled={!manualModelInput.trim()}
                          className="desk-btn desk-btn-sm desk-pressable"
                        >
                          {l('添加', 'Add')}
                        </button>
                      </div>

                      {providerDraft.models.length > 0 && (
                        <div className="flex flex-col gap-1 max-h-32 overflow-y-auto pt-1">
                          {providerDraft.models.map((m) => {
                            const isDefault = providerDraft.model === m.id
                            return (
                              <div
                                key={`sel-${m.id}`}
                                className="flex items-center justify-between gap-2 px-2 py-1 rounded text-[11px]"
                                style={{ background: 'var(--desk-bg-control)' }}
                              >
                                <span className="font-mono truncate flex-1">{m.id}</span>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <button
                                    type="button"
                                    aria-pressed={isDefault}
                                    onClick={() => setProviderDraft({ ...providerDraft, model: m.id })}
                                    className={`desk-chip cursor-pointer ${isDefault ? 'desk-chip-success' : ''}`}
                                  >
                                    {isDefault ? l('默认模型', 'Default') : l('设为默认', 'Set Default')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => toggleModelInDraft(m)}
                                    className="opacity-70 hover:opacity-100 cursor-pointer"
                                    title={l('移除模型', 'Remove model')}
                                    aria-label={l('移除模型 {id}', 'Remove model {id}', { id: m.id })}
                                  >
                                    <X size={11} />
                                  </button>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>

                    <label className="flex items-center gap-2 text-[11.5px] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={providerDraft.enabled}
                        onChange={(e) =>
                          setProviderDraft({ ...providerDraft, enabled: e.target.checked })
                        }
                      />
                      <span>
                        {l(
                          '启用该提供商（关闭后保存不会把它重新打开，也不会被自动切换选中）',
                          'Enable this provider (a disabled provider stays disabled when saved and is skipped during automatic switching)'
                        )}
                      </span>
                    </label>
                  </>
                )
              })()}

              {modalMode === 'acp' && acpDraft && (() => {
                const idInvalid = acpSubmitAttempted && !normalizeDraftId(acpDraft.id)
                const commandInvalid = acpSubmitAttempted && !acpDraft.command.trim()
                const envInvalidLines = parseAcpEnvText(acpDraft.envText).invalidLines
                return (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>ID</span>
                        <input
                          value={acpDraft.id}
                          disabled={!acpDraft.isNew}
                          data-modal-autofocus={acpDraft.isNew ? true : undefined}
                          aria-invalid={idInvalid || undefined}
                          onKeyDown={submitAcpOnEnter}
                          onChange={(e) => setAcpDraft({ ...acpDraft, id: e.target.value })}
                          placeholder="my-acp-agent"
                          className="desk-field h-8 text-[12px] font-mono disabled:opacity-60"
                        />
                        {idInvalid && (
                          <span className="text-[11px]" role="alert" style={{ color: 'var(--desk-danger)' }}>
                            {l('请填写 ID', 'Please enter an ID')}
                          </span>
                        )}
                      </label>
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>{l('显示名称', 'Display Name')}</span>
                        <input
                          value={acpDraft.label}
                          // 编辑已有智能体时 ID 不可改，焦点落在第一个可编辑输入框
                          data-modal-autofocus={acpDraft.isNew ? undefined : true}
                          onKeyDown={submitAcpOnEnter}
                          onChange={(e) => setAcpDraft({ ...acpDraft, label: e.target.value })}
                          placeholder={l('例如：OpenCode / Claude Code', 'e.g. OpenCode / Claude Code')}
                          className="desk-field h-8 text-[12px]"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>{l('启动命令 (command)', 'Command')}</span>
                        <input
                          value={acpDraft.command}
                          aria-invalid={commandInvalid || undefined}
                          onKeyDown={submitAcpOnEnter}
                          onChange={(e) => setAcpDraft({ ...acpDraft, command: e.target.value })}
                          placeholder="opencode / agy / dsh"
                          className="desk-field h-8 text-[12px] font-mono"
                        />
                        {commandInvalid && (
                          <span className="text-[11px]" role="alert" style={{ color: 'var(--desk-danger)' }}>
                            {l('请填写启动命令', 'Please enter a launch command')}
                          </span>
                        )}
                      </label>
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>{l('参数 (args，空格分隔)', 'Arguments (space-separated)')}</span>
                        <input
                          value={acpDraft.argsText}
                          onKeyDown={submitAcpOnEnter}
                          onChange={(e) => setAcpDraft({ ...acpDraft, argsText: e.target.value })}
                          placeholder={l('acp 或 --profile acp', 'acp or --profile acp')}
                          className="desk-field h-8 text-[12px] font-mono"
                        />
                      </label>
                    </div>
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>{l('工作目录 cwd（可选）', 'Working Directory cwd (optional)')}</span>
                      <input
                        value={acpDraft.cwd}
                        onKeyDown={submitAcpOnEnter}
                        onChange={(e) => setAcpDraft({ ...acpDraft, cwd: e.target.value })}
                        placeholder="E:/Project/my-repo"
                        className="desk-field h-8 text-[12px] font-mono"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>
                        {l(
                          `环境变量（每行 KEY=VALUE，支持 \${ENV_VAR}）`,
                          `Environment variables (KEY=VALUE per line, supports \${ENV_VAR})`
                        )}
                      </span>
                      <textarea
                        rows={2}
                        value={acpDraft.envText}
                        aria-invalid={envInvalidLines.length > 0 || undefined}
                        onChange={(e) => setAcpDraft({ ...acpDraft, envText: e.target.value })}
                        placeholder="API_KEY=${MY_KEY}"
                        className="desk-field text-[11.5px] font-mono resize-none"
                      />
                      {envInvalidLines.length > 0 && (
                        <span className="text-[11px]" role="status" style={{ color: 'var(--desk-warning)' }}>
                          {l(
                            '第 {lines} 行格式不正确（应为 KEY=VALUE），保存前需要修正。',
                            'Line(s) {lines} are malformed (expected KEY=VALUE) and must be fixed before saving.',
                            { lines: envInvalidLines.join(', ') }
                          )}
                        </span>
                      )}
                    </label>
                    <label className="flex items-center gap-2 text-[11.5px] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={acpDraft.enabled}
                        onChange={(e) => setAcpDraft({ ...acpDraft, enabled: e.target.checked })}
                      />
                      <span>
                        {l(
                          '启用该本地 ACP 智能体（可在顶栏 Runtime 下拉与「智能体」页签中选择）',
                          'Enable this local ACP agent (selectable in the Runtime dropdown and Agents tab)'
                        )}
                      </span>
                    </label>
                  </>
                )
              })()}
            </div>

            {providerModalNotice.notice && (
              <div className="px-5 pt-3 shrink-0">
                <SettingsNoticeBar
                  notice={providerModalNotice.notice}
                  onDismiss={providerModalNotice.clear}
                />
              </div>
            )}

            <div
              className="px-5 py-3 flex items-center justify-end gap-2 shrink-0"
              style={{ borderTop: '1px solid var(--desk-separator)' }}
            >
              <button onClick={closeProviderModal} className="desk-btn desk-btn-sm">
                {t('common.cancel')}
              </button>
              {modalMode === 'acp' ? (
                <button
                  onClick={() => void handleSaveAcp()}
                  disabled={savingAcp || !agentConfig}
                  title={
                    !agentConfig
                      ? l('智能体配置尚未加载完成', 'The agent configuration is still loading')
                      : undefined
                  }
                  className="desk-btn desk-btn-sm desk-btn-primary desk-pressable disabled:opacity-45"
                >
                  {savingAcp && <Loader2 size={11} className="animate-spin" />}
                  {l('保存 ACP 配置', 'Save ACP Config')}
                </button>
              ) : (
                <>
                  <button
                    onClick={() => void handleSaveProvider(false)}
                    disabled={savingProvider}
                    className="desk-btn desk-btn-sm desk-pressable disabled:opacity-45"
                  >
                    {savingProvider && <Loader2 size={11} className="animate-spin" />}
                    {l('仅保存', 'Save Only')}
                  </button>
                  <button
                    onClick={() => void handleSaveProvider(true)}
                    disabled={savingProvider}
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable disabled:opacity-45"
                  >
                    {savingProvider && <Loader2 size={11} className="animate-spin" />}
                    {l('保存并启用', 'Save & Enable')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog {...confirmDialogProps} />
    </div>
  )
}
