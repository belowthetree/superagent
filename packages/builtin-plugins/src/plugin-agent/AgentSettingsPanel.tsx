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
  DEFAULT_SEARCH_ROUTER_ID,
  DEFAULT_SEARCH_ROUTER_MEMORY_POLICY,
  LLM_API_PROTOCOL_OPTIONS,
  LOCALE_DISPLAY_NAMES,
  THIRD_PARTY_PROVIDER_PRESETS,
  classifyToolGroup,
  formatAcpModelDisplay,
  formatModelOptionLabel,
  isLocalAgentRuntimeConfig,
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
  type AgentSettingsTab,
  type AgentToolGroupId,
  type AgentToolSummary,
  type AppearanceState,
  type DeckConfig,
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
  type SubagentProfile,
  type ThemeMode,
  type TriggerInstanceConfig,
  type TriggerInstanceStatus,
  type TriggerProbeResult,
  type TriggerProviderSpec,
  type UsageOverviewSnapshot,
  type WindowManagerState,
} from '@superagent/shared'
import { useI18n } from '../i18n'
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

function formatQuotaTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

function formatQuotaResetTime(iso?: string): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    return d.toLocaleString([], {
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

type TranslateL = ReturnType<typeof useI18n>['l']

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
    { id: 'deck', label: l('窗口与翻页', 'Window & Pager'), icon: Layers },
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
    sessionUi: {
      title: l('会话动态分栏', 'Session Dynamic Panes'),
      hint: l('在当前会话动态打开/更新 Markdown、图片、Diff 与代码分栏', 'Open/update Markdown, image, diff, and code panes in the current session'),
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
  initialTab = 'appearance',
  initialAgentConfig,
  initialRemainingQuotas,
  onClose,
  onMinimize,
}) => {
  const { t, l, locale } = useI18n()
  const policyOptions = useMemo(() => getPolicyOptions(l), [locale, l])
  const fontSizePresets = useMemo(() => getFontSizePresets(l), [locale, l])
  const navItems = useMemo(() => getNavItems(l), [locale, l])
  const toolGroupMeta = useMemo(() => getToolGroupMeta(l), [locale, l])
  const mcpPresetLabels = useMemo(() => getMcpPresetLabels(l), [locale, l])
  const previewMarkdown = useMemo(() => getPreviewMarkdown(l), [locale, l])

  const [settingsTab, setSettingsTab] = useState<AgentSettingsTab>(initialTab)
  const [appearance, setAppearance] = useState<AppearanceState>({
    ...DEFAULT_APPEARANCE_CONFIG,
    systemDark: false,
    effectiveTheme: 'light',
    systemLocale: 'zh-CN',
    effectiveLocale: 'zh-CN',
  })

  const [wmMode, setWmMode] = useState<LayoutMode>('agent-deck')
  const [deckConfig, setDeckConfig] = useState<DeckConfig | null>(null)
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
  const [refreshingQuotaKey, setRefreshingQuotaKey] = useState<string | null>(null)

  // 统一的“添加/编辑提供商”弹窗状态（预设 / 自定义 API / 本地 ACP）
  const [modalMode, setModalMode] = useState<'preset' | 'custom-api' | 'acp' | null>(null)
  const [selectedPresetId, setSelectedPresetId] = useState<string>(THIRD_PARTY_PROVIDER_PRESETS[0].id)
  const [showApiKey, setShowApiKey] = useState(false)
  const [manualModelInput, setManualModelInput] = useState('')
  const [discoveringModels, setDiscoveringModels] = useState(false)
  const [discoverMsg, setDiscoverMsg] = useState<{ text: string; isError?: boolean } | null>(null)
  const [discoveredIds, setDiscoveredIds] = useState<LlmModelDescriptor[]>([])
  const [providerDraft, setProviderDraft] = useState<{
    id: string
    provider: LlmProviderConfig['provider']
    api: LlmApiProtocol
    label: string
    baseUrl: string
    model: string
    models: LlmModelDescriptor[]
    apiKey: string
    isNew?: boolean
  } | null>(null)
  const [providerMsg, setProviderMsg] = useState<string>('')

  // ACP 智能体编辑器与测试结果状态
  const [acpDraft, setAcpDraft] = useState<{
    id: string
    protocol?: AgentExternalRuntimeConfig['protocol']
    label: string
    command: string
    argsText: string
    cwd: string
    envText: string
    enabled: boolean
    isNew?: boolean
  } | null>(null)
  const [acpTestResults, setAcpTestResults] = useState<Record<string, AcpTestResult | 'testing'>>({})

  // 智能体角色绑定（“搜索智能体”）状态
  const [searchAgentModels, setSearchAgentModels] = useState<ProviderModelsResponse | null>(null)
  const [loadingSearchModels, setLoadingSearchModels] = useState(false)
  const [agentSavedMsg, setAgentSavedMsg] = useState('')

  // 子智能体配置（路由创建的子会话只能从这里选择）
  const [subagentDraft, setSubagentDraft] = useState<{
    id?: string
    name: string
    description: string
    providerEncoded: string
    modelId: string
    reasoningEffort: string
    enabled: boolean
  } | null>(null)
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
  const [toolsRefreshTick, setToolsRefreshTick] = useState(0)
  const [routerMsg, setRouterMsg] = useState('')
  const [showDispatchHistory, setShowDispatchHistory] = useState(false)
  const [probeResults, setProbeResults] = useState<Record<string, TriggerProbeResult>>({})
  const [routerDraft, setRouterDraft] = useState<{
    id?: string
    name: string
    description: string
    enabled: boolean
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
  } | null>(null)
  const [routerDraftModels, setRouterDraftModels] = useState<ProviderModelsResponse | null>(null)
  const [loadingRouterDraftModels, setLoadingRouterDraftModels] = useState(false)
  const routerDraftModelsSeqRef = useRef(0)
  const [triggerDraft, setTriggerDraft] = useState<{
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
  } | null>(null)

  const searchModelsSeqRef = useRef(0)
  const lastLoadedSearchBindingKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (initialTab) setSettingsTab(initialTab)
  }, [initialTab])

  const refreshMeta = useCallback(async () => {
    const [provList, activeProv, cfg, mcp, toolsList, extStatus, extTokens, wmSt, mergedCfg, appSt] = await Promise.all([
      rpc.invoke<LlmProviderConfig[]>('llm.listProviders').catch(() => []),
      rpc.invoke<LlmProviderConfig | null>('llm.getActiveProvider').catch(() => null),
      rpc.invoke<AgentConfig>('agent.getConfig').catch(() => null),
      rpc.invoke<McpServerHealth[]>('agent.getMcpHealth').catch(() => []),
      rpc.invoke<AgentToolSummary[]>('agent.listTools').catch(() => []),
      rpc.invoke<ExternalMcpServerStatus>('agent.getExternalMcpStatus').catch(() => null),
      rpc.invoke<ExternalMcpTokenMeta[]>('agent.listExternalMcpTokens').catch(() => []),
      rpc.invoke<WindowManagerState>('wm.getState').catch(() => null),
      rpc.invoke<MergedDeskConfig>('config.getMerged').catch(() => null),
      rpc.invoke<AppearanceState>('shell.getAppearance').catch(() => null),
    ])
    if (wmSt?.mode) setWmMode(wmSt.mode)
    if (mergedCfg?.deck) setDeckConfig(mergedCfg.deck)
    if (mergedCfg?.monitors?.perMonitor) {
      const overrides: Record<string, LayoutMode> = {}
      for (const [k, v] of Object.entries(mergedCfg.monitors.perMonitor)) {
        if (v?.windowLayoutMode) overrides[k] = v.windowLayoutMode
      }
      setPerMonitorModes(overrides)
    } else {
      setPerMonitorModes({})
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
    setLoadingUsage(true)
    try {
      const snap = await rpc.invoke<UsageOverviewSnapshot>('agent.getUsageOverview').catch(() => null)
      if (snap) {
        lastUsageOverviewCache = snap
        setUsageOverview(snap)
      }
    } finally {
      setLoadingUsage(false)
    }
  }, [rpc])

  const refreshRemainingQuotas = useCallback(
    async (opts?: { refresh?: boolean; providerKey?: string }) => {
      if (opts?.providerKey) setRefreshingQuotaKey(opts.providerKey)
      else setLoadingQuotas(true)
      try {
        const snap = await rpc
          .invoke<RemainingQuotasSnapshot>('agent.getRemainingQuotas', {
            refresh: Boolean(opts?.refresh),
            ...(opts?.providerKey ? { providerKey: opts.providerKey } : {}),
          })
          .catch(() => null)
        if (snap) {
          lastRemainingQuotasCache = snap
          setRemainingQuotas(snap)
        }
      } finally {
        if (opts?.providerKey) setRefreshingQuotaKey(null)
        else setLoadingQuotas(false)
      }
    },
    [rpc]
  )

  useEffect(() => {
    const off = rpc.on<RemainingQuotasSnapshot>('agent:quotas-updated', (snap) => {
      if (!snap) return
      lastRemainingQuotasCache = snap
      setRemainingQuotas(snap)
    })
    return off
  }, [rpc])

  useEffect(() => {
    if (settingsTab === 'usage') {
      void refreshUsage()
      void refreshRemainingQuotas({ refresh: false })
    }
  }, [settingsTab, refreshUsage, refreshRemainingQuotas])

  const copySecretText = useCallback(
    async (text: string, flag: string) => {
      try {
        const ok = await rpc.invoke<boolean>('os.writeClipboard', text)
        if (!ok && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text)
        }
      } catch {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text).catch(() => undefined)
        }
      }
      setCopiedFlag(flag)
      setTimeout(() => setCopiedFlag((cur) => (cur === flag ? null : cur)), 1500)
    },
    [rpc]
  )

  const handleUpdateToolsPolicy = async (patch: {
    enabled?: boolean
    groups?: Partial<Record<AgentToolGroupId, boolean>>
    perRuntime?: AgentConfig['tools']['perRuntime']
  }) => {
    const cur = agentConfig?.tools ?? DEFAULT_AGENT_TOOLS_POLICY
    const nextTools = {
      enabled: patch.enabled ?? cur.enabled,
      groups: { ...cur.groups, ...(patch.groups ?? {}) },
      perRuntime: patch.perRuntime ?? cur.perRuntime ?? {},
    }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { tools: nextTools })
      .catch(() => null)
    if (updated) setAgentConfig(updated)
  }

  const handleUpdateExternalMcp = async (patch: Partial<ExternalMcpServerConfig>) => {
    const cur = agentConfig?.externalMcpServer ?? DEFAULT_EXTERNAL_MCP_SERVER_CONFIG
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', {
        externalMcpServer: { ...cur, ...patch },
      })
      .catch(() => null)
    if (updated) setAgentConfig(updated)
    const st = await rpc.invoke<ExternalMcpServerStatus>('agent.getExternalMcpStatus').catch(() => null)
    if (st) setExtMcpStatus(st)
  }

  const handleCreateMcpToken = async () => {
    const name = newTokenName.trim()
    if (!name) return
    const res = await rpc
      .invoke<{ token: string; record: ExternalMcpTokenMeta }>('agent.createExternalMcpToken', {
        name,
        preset: newTokenPreset,
      })
      .catch(() => null)
    if (res) {
      setNewTokenName('')
      setCreatedTokenSecret(res.token)
      const [tokens, st] = await Promise.all([
        rpc.invoke<ExternalMcpTokenMeta[]>('agent.listExternalMcpTokens').catch(() => []),
        rpc.invoke<ExternalMcpServerStatus>('agent.getExternalMcpStatus').catch(() => null),
      ])
      if (Array.isArray(tokens)) setExtMcpTokens(tokens)
      if (st) setExtMcpStatus(st)
    }
  }

  const handleRevokeMcpToken = async (tokenId: string) => {
    await rpc.invoke('agent.revokeExternalMcpToken', tokenId).catch(() => undefined)
    const [tokens, st] = await Promise.all([
      rpc.invoke<ExternalMcpTokenMeta[]>('agent.listExternalMcpTokens').catch(() => []),
      rpc.invoke<ExternalMcpServerStatus>('agent.getExternalMcpStatus').catch(() => null),
    ])
    if (Array.isArray(tokens)) setExtMcpTokens(tokens)
    if (st) setExtMcpStatus(st)
  }

  const refreshRouters = useCallback(async () => {
    const [rList, pList, tList, rSt, dList] = await Promise.all([
      rpc.invoke<RouterAgentConfig[]>('router.list').catch(() => []),
      rpc.invoke<TriggerProviderSpec[]>('router.listTriggerProviders').catch(() => []),
      rpc
        .invoke<Array<TriggerInstanceConfig & { runtime?: TriggerInstanceStatus }>>(
          'router.listTriggers'
        )
        .catch(() => []),
      rpc.invoke<RouterStatusSummary>('router.getStatus').catch(() => null),
      rpc.invoke<AgentCommEnvelope[]>('router.listDispatches', { limit: 50 }).catch(() => []),
    ])
    if (Array.isArray(rList)) {
      setRouters(rList)
      if (rList.length > 0 && !rList.some((r) => r.id === selectedRouterId)) {
        setSelectedRouterId(rList[0].id)
      }
    }
    if (Array.isArray(pList)) setTriggerProviders(pList)
    if (Array.isArray(tList)) setTriggers(tList)
    if (rSt) setRouterStatus(rSt)
    if (Array.isArray(dList)) setRouterDispatches(dList)
  }, [rpc, selectedRouterId])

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
      const list = await rpc
        .invoke<RouterSkillMeta[]>('router.listSkills', targetRouterId, {
          includeDisabled: true,
          ...(draftOverride ? { draftOverride } : {}),
        })
        .catch(() => [])
      if (Array.isArray(list)) setRouterSkills(list)
    },
    [rpc]
  )

  useEffect(() => {
    if (isEditingRouterDraft) {
      const allow = draftToolAllow
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const allowSkills = draftSkillAllowKey
        ? draftSkillAllowKey.split(',').filter(Boolean)
        : undefined
      const denySkills = draftSkillDenyKey
        ? draftSkillDenyKey.split(',').filter(Boolean)
        : undefined
      const runtimeId = draftProviderEncoded.startsWith('acp:')
        ? draftProviderEncoded.slice(4) || undefined
        : draftProviderEncoded.startsWith('llm:')
          ? 'builtin'
          : undefined
      void refreshRouterSkills(skillsTargetRouterId || undefined, {
        toolPolicy: {
          allow: allow.length > 0 ? allow : ['router.*'],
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
      return
    }
    void refreshRouterSkills(skillsTargetRouterId || undefined)
  }, [
    isEditingRouterDraft,
    skillsTargetRouterId,
    draftToolAllow,
    draftIncludeDesktop,
    draftIncludePlugin,
    draftIncludeMcp,
    draftProviderEncoded,
    draftSkillAllowKey,
    draftSkillDenyKey,
    draftSkillMaxItems,
    routers,
    agentConfig,
    toolsRefreshTick,
    refreshRouterSkills,
  ])

  const handleReloadRouterSkills = useCallback(async () => {
    setReloadingSkills(true)
    try {
      const res = await rpc.invoke<{ count: number; userCount: number }>('router.reloadSkills')
      setToolsRefreshTick((t) => t + 1)
      if (res) {
        setRouterMsg(
          l(
            `已重新扫描技能（共 ${res.count} 项，自定义 ${res.userCount} 项）`,
            `Rescanned skills (${res.count} total, ${res.userCount} custom)`
          )
        )
      }
    } catch (err) {
      setRouterMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setReloadingSkills(false)
    }
  }, [rpc, l])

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
      rpc.on('router:updated', () => {
        void refreshRouters()
      }),
      rpc.on('agent:tools-updated', () => {
        setToolsRefreshTick((t) => t + 1)
      }),
      rpc.on<RouterStatusSummary>('router:status', (st) => {
        if (st) setRouterStatus(st)
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshMeta, refreshRouters])

  const closeProviderModal = useCallback(() => {
    setModalMode(null)
    setProviderDraft(null)
    setAcpDraft(null)
    setDiscoverMsg(null)
    setManualModelInput('')
    setShowApiKey(false)
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      if (modalMode !== null) {
        closeProviderModal()
        return
      }
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [modalMode, closeProviderModal, onClose])

  const handleSetThemeMode = async (themeMode: ThemeMode) => {
    setAppearance((prev) => ({
      ...prev,
      themeMode,
      effectiveTheme: themeMode === 'system' ? (prev.systemDark ? 'dark' : 'light') : themeMode,
    }))
    const updated = await rpc
      .invoke<AppearanceState>('shell.setAppearance', { themeMode })
      .catch(() => null)
    if (updated) setAppearance((prev) => ({ ...prev, ...updated }))
  }

  const handleSetLocale = async (nextLocale: LocaleMode) => {
    setAppearance((prev) => ({
      ...prev,
      locale: nextLocale,
      effectiveLocale: resolveEffectiveLocale(nextLocale, prev.systemLocale),
    }))
    const updated = await rpc
      .invoke<AppearanceState>('shell.setAppearance', { locale: nextLocale })
      .catch(() => null)
    if (updated) setAppearance((prev) => ({ ...prev, ...updated }))
  }

  const handleSetFontSize = async (fontSize: number) => {
    const clamped = Math.min(APPEARANCE_FONT_SIZE_MAX, Math.max(APPEARANCE_FONT_SIZE_MIN, Math.round(fontSize)))
    setAppearance((prev) => ({ ...prev, fontSize: clamped }))
    applyFontVarsLocally(clamped)
    const updated = await rpc
      .invoke<AppearanceState>('shell.setAppearance', { fontSize: clamped })
      .catch(() => null)
    if (updated) {
      setAppearance((prev) => ({ ...prev, ...updated }))
      applyFontVarsLocally(updated.fontSize)
    }
  }

  const handleToggleLlmEnabled = async (p: LlmProviderConfig, enabled: boolean) => {
    await rpc.invoke('llm.upsertProvider', {
      id: p.id,
      provider: p.provider,
      api: p.api,
      label: p.label,
      baseUrl: p.baseUrl,
      model: p.model,
      models: p.models,
      enabled,
    })
    await refreshMeta()
  }

  const handleUpdateDeckConfig = async (partial: Partial<DeckConfig>) => {
    setDeckConfig((prev) => (prev ? { ...prev, ...partial } : (partial as DeckConfig)))
    await rpc.invoke('wm.updateDeckConfig', partial).catch(() => undefined)
    const merged = await rpc.invoke<MergedDeskConfig>('config.getMerged').catch(() => null)
    if (merged?.deck) setDeckConfig(merged.deck)
  }

  const handleSaveProvider = async (activate = true) => {
    if (!providerDraft) return
    const rawId = providerDraft.id.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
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
      setDiscoverMsg({
        text: l('请填写 Base URL 并至少配置一个模型 ID', 'Please enter a Base URL and configure at least one model ID'),
        isError: true,
      })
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
      enabled: true,
      ...(providerDraft.apiKey.trim() ? { apiKey: providerDraft.apiKey.trim() } : {}),
    }
    await rpc.invoke('llm.upsertProvider', payload)
    if (activate) {
      await rpc.invoke('llm.setActiveProvider', payload.id)
    }
    setProviderMsg(l(`已保存提供商「${label}」`, `Saved provider "${label}"`))
    closeProviderModal()
    await refreshMeta()
  }

  const applyPresetToDraft = (presetId: string) => {
    setSelectedPresetId(presetId)
    const preset = THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === presetId)
    if (!preset) return
    setDiscoverMsg(null)
    setDiscoveredIds(preset.models)
    setProviderDraft({
      id: preset.id,
      provider: preset.id,
      api: preset.api,
      label: preset.label,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
      models: preset.models.map((m) => ({ ...m })),
      apiKey: '',
      isNew: true,
    })
  }

  const openAddProviderModal = () => {
    setProviderMsg('')
    setDiscoverMsg(null)
    setManualModelInput('')
    setShowApiKey(false)
    const preset = THIRD_PARTY_PROVIDER_PRESETS[0]
    setSelectedPresetId(preset.id)
    setDiscoveredIds(preset.models)
    setProviderDraft({
      id: preset.id,
      provider: preset.id,
      api: preset.api,
      label: preset.label,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
      models: preset.models.map((m) => ({ ...m })),
      apiKey: '',
      isNew: true,
    })
    setAcpDraft({
      id: `acp-${Date.now().toString(36).slice(-4)}`,
      label: '',
      command: '',
      argsText: 'acp',
      cwd: '',
      envText: '',
      enabled: true,
      isNew: true,
    })
    setModalMode('preset')
  }

  const handleDiscoverModels = async () => {
    if (!providerDraft) return
    const baseUrl = providerDraft.baseUrl.trim()
    if (!baseUrl) {
      setDiscoverMsg({ text: l('请先填写 Base URL', 'Please enter a Base URL first'), isError: true })
      return
    }
    setDiscoveringModels(true)
    setDiscoverMsg(null)
    try {
      const res = await rpc.invoke<ProviderModelsResponse>('llm.discoverModels', {
        api: providerDraft.api,
        baseUrl,
        ...(providerDraft.apiKey.trim() ? { apiKey: providerDraft.apiKey.trim() } : {}),
        providerId: providerDraft.id,
      })
      if (res && res.models.length > 0) {
        setDiscoveredIds(res.models)
        if (providerDraft.models.length === 0) {
          setProviderDraft((prev) =>
            prev
              ? {
                  ...prev,
                  models: res.models.slice(0, 6),
                  model: prev.model || res.models[0].id,
                }
              : prev
          )
        }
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
      setDiscoverMsg({
        text: l(
          `获取失败：${err instanceof Error ? err.message : String(err)}`,
          `Fetch failed: ${err instanceof Error ? err.message : String(err)}`
        ),
        isError: true,
      })
    } finally {
      setDiscoveringModels(false)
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
    setManualModelInput('')
    setProviderDraft((prev) => {
      if (!prev) return prev
      const exists = prev.models.some((m) => m.id === id)
      const nextModels = exists ? prev.models : [...prev.models, { id, label: id }]
      return { ...prev, models: nextModels, model: prev.model || id }
    })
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

  const handleSaveSubagentDraft = async () => {
    if (!subagentDraft) return
    const name = subagentDraft.name.trim()
    const sep = subagentDraft.providerEncoded.indexOf(':')
    if (!name || sep <= 0) return
    const kind = subagentDraft.providerEncoded.slice(0, sep) as 'llm' | 'acp'
    const providerId = subagentDraft.providerEncoded.slice(sep + 1).trim()
    if (!providerId) return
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
    const curList = agentConfig?.agents?.subagents ?? []
    const exists = curList.some((s) => s.id === id)
    const nextList = exists
      ? curList.map((s) => (s.id === id ? nextItem : s))
      : [...curList, nextItem]
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { subagents: nextList } })
      .catch(() => null)
    if (updated) {
      setAgentConfig(updated)
      setSubagentDraft(null)
      setSubagentDraftModels(null)
      setAgentSavedMsg(l('已保存子智能体配置', 'Saved subagent profile'))
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }
  }

  const handleToggleSubagent = async (id: string, enabled: boolean) => {
    const curList = agentConfig?.agents?.subagents ?? []
    const nextList = curList.map((s) => (s.id === id ? { ...s, enabled } : s))
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { subagents: nextList } })
      .catch(() => null)
    if (updated) {
      setAgentConfig(updated)
      setAgentSavedMsg(l('已更新子智能体状态', 'Updated subagent status'))
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }
  }

  const handleDeleteSubagent = async (id: string) => {
    const curList = agentConfig?.agents?.subagents ?? []
    const nextList = curList.filter((s) => s.id !== id)
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { subagents: nextList } })
      .catch(() => null)
    if (updated) {
      setAgentConfig(updated)
      if (subagentDraft?.id === id) {
        setSubagentDraft(null)
        setSubagentDraftModels(null)
      }
      setAgentSavedMsg(l('已删除子智能体', 'Deleted subagent profile'))
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }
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
    const keepRouterId =
      searchAgentBinding?.routerId !== undefined
        ? { routerId: searchAgentBinding.routerId }
        : {}
    if (!encoded) {
      searchModelsSeqRef.current += 1
      lastLoadedSearchBindingKeyRef.current = null
      setSearchAgentModels(null)
      const updated = await rpc
        .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: undefined } })
        .catch(() => null)
      if (updated) setAgentConfig(updated)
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
    const immediateUpdated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: nextBinding } })
      .catch(() => null)
    if (immediateUpdated) {
      setAgentConfig(immediateUpdated)
      setAgentSavedMsg(l('已保存搜索智能体配置', 'Saved search agent config'))
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }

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
      const updated = await rpc
        .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: finalBinding } })
        .catch(() => null)
      if (updated) {
        lastLoadedSearchBindingKeyRef.current = makeModelsCacheKey(
          finalBinding.providerKind,
          finalBinding.providerId,
          finalBinding.modelId
        )
        setAgentConfig(updated)
        void loadModelsForSearchBinding(finalBinding, false, true)
        setAgentSavedMsg(l('已保存搜索智能体配置', 'Saved search agent config'))
        setTimeout(() => setAgentSavedMsg(''), 2000)
      }
    }
  }

  const handleChangeSearchModel = async (modelId: string) => {
    if (!searchAgentBinding) return
    const finalBinding: AgentRoleBinding = { ...searchAgentBinding, modelId }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: finalBinding } })
      .catch(() => null)
    if (updated) {
      lastLoadedSearchBindingKeyRef.current = `${finalBinding.providerKind}:${finalBinding.providerId}:${finalBinding.modelId}`
      setAgentConfig(updated)
      setAgentSavedMsg(l('已保存搜索智能体配置', 'Saved search agent config'))
      setTimeout(() => setAgentSavedMsg(''), 2000)
      const res = await loadModelsForSearchBinding(finalBinding, false, true)
      if (res) {
        const curEffort = finalBinding.reasoningEffort ?? 'default'
        const nextEffortOptions = resolveReasoningForModel(res, modelId).options
        if (curEffort !== 'default' && !nextEffortOptions.some((o) => o.id === curEffort)) {
          const resetBinding: AgentRoleBinding = { ...finalBinding, reasoningEffort: 'default' }
          const resetUpdated = await rpc
            .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: resetBinding } })
            .catch(() => null)
          if (resetUpdated) setAgentConfig(resetUpdated)
        }
      }
    }
  }

  const handleChangeSearchReasoning = async (reasoningEffort: string) => {
    if (!searchAgentBinding) return
    const finalBinding: AgentRoleBinding = { ...searchAgentBinding, reasoningEffort }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: finalBinding } })
      .catch(() => null)
    if (updated) {
      setAgentConfig(updated)
      setAgentSavedMsg(l('已保存搜索智能体配置', 'Saved search agent config'))
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }
  }

  const handleChangeSearchRouter = async (routerId: string) => {
    const baseBinding: AgentRoleBinding = searchAgentBinding ?? {
      providerKind: 'llm',
      providerId: activeProviderId || '',
      modelId: activeProviderModel || '',
    }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', {
        agents: { searchAgent: { ...baseBinding, routerId } },
      })
      .catch(() => null)
    if (updated) {
      setAgentConfig(updated)
      setAgentSavedMsg(l('已保存搜索路由绑定', 'Saved search router binding'))
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }
  }

  const handleSaveRouterDraft = async () => {
    if (!routerDraft || !routerDraft.name.trim()) return
    const existing = routerDraft.id
      ? routers.find((r) => r.id === routerDraft.id)
      : undefined
    const listTargets = routerDraft.scopeTargets
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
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
      priority: Number.isFinite(routerDraft.priority) ? routerDraft.priority : 50,
      runtime,
      scope,
      sessionStrategy: routerDraft.sessionStrategy,
      toolPolicy: {
        ...(existing?.toolPolicy ?? {}),
        allow: toolAllow.length > 0 ? toolAllow : ['router.*'],
        includeDesktopTools: routerDraft.includeDesktopTools,
        includePluginTools: routerDraft.includePluginTools,
        includeMcpTools: routerDraft.includeMcpTools,
      },
      memoryPolicy: { ...routerDraft.memoryPolicy },
      skillPolicy: {
        enabled: routerDraft.skillPolicy.enabled,
        ...(routerDraft.skillPolicy.allow ? { allow: [...routerDraft.skillPolicy.allow] } : {}),
        deny: [...(routerDraft.skillPolicy.deny ?? [])],
        maxIndexItems: routerDraft.skillPolicy.maxIndexItems ?? DEFAULT_ROUTER_SKILL_POLICY.maxIndexItems,
      },
      systemPrompt: routerDraft.systemPrompt,
    }
    try {
      if (routerDraft.id) {
        await rpc.invoke('router.update', routerDraft.id, payload)
        setRouterMsg(l(`已更新路由「${payload.name}」`, `Updated router "${payload.name}"`))
      } else {
        const created = await rpc.invoke<RouterAgentConfig>('router.create', payload)
        if (created?.id) setSelectedRouterId(created.id)
        setRouterMsg(l(`已新建路由「${payload.name}」`, `Created router "${payload.name}"`))
      }
      setRouterDraft(null)
      await refreshRouters()
    } catch (err) {
      setRouterMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSaveTriggerDraft = async () => {
    if (!triggerDraft || !selectedRouterId || !triggerDraft.name.trim()) return
    let config: Record<string, unknown> = {}
    if (triggerDraft.providerType === 'git.local') {
      config = {
        ...(triggerDraft.workspaceId.trim() ? { workspaceId: triggerDraft.workspaceId.trim() } : {}),
        ...(triggerDraft.repoPath.trim() ? { repoPath: triggerDraft.repoPath.trim() } : {}),
        pollIntervalMs: Math.max(3000, Number(triggerDraft.pollIntervalMs) || 15000),
      }
    } else if (triggerDraft.providerType === 'github.repo') {
      config = {
        owner: triggerDraft.owner.trim(),
        repo: triggerDraft.repo.trim(),
        authMode: triggerDraft.authMode,
        tokenEnvVar: triggerDraft.tokenEnvVar.trim() || 'GITHUB_TOKEN',
        pollIntervalMs:
          triggerDraft.authMode === 'anonymous'
            ? Math.max(300000, Number(triggerDraft.pollIntervalMs) || 300000)
            : Math.max(15000, Number(triggerDraft.pollIntervalMs) || 60000),
      }
    } else {
      try {
        config = JSON.parse(triggerDraft.customConfigJson || '{}') as Record<string, unknown>
      } catch {
        setRouterMsg(l('触发器自定义配置 JSON 格式无效', 'Invalid JSON format in custom trigger config'))
        return
      }
    }
    try {
      await rpc.invoke('router.createTrigger', {
        routerId: selectedRouterId,
        providerType: triggerDraft.providerType,
        name: triggerDraft.name.trim(),
        events: triggerDraft.events,
        config,
        enabled: true,
        ...(triggerDraft.workspaceId.trim() ? { workspaceId: triggerDraft.workspaceId.trim() } : {}),
      })
      setTriggerDraft(null)
      setRouterMsg(l('已创建并启动触发器', 'Created and started trigger'))
      await refreshRouters()
    } catch (err) {
      setRouterMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDeleteProvider = async (id: string) => {
    await rpc.invoke('llm.deleteProvider', id).catch(() => undefined)
    setProviderMsg(l(`已删除提供商 ${id}`, `Deleted provider ${id}`))
    await refreshMeta()
  }

  const handleSaveAcp = async () => {
    if (!acpDraft || !agentConfig) return
    const id = acpDraft.id.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    const command = acpDraft.command.trim()
    if (!id || !command) return
    const args = acpDraft.argsText
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    const env: Record<string, string> = {}
    for (const line of acpDraft.envText.split(/\r?\n/)) {
      const idx = line.indexOf('=')
      if (idx > 0) {
        const k = line.slice(0, idx).trim()
        const v = line.slice(idx + 1)
        if (k) env[k] = v
      }
    }
    const prevProto = agentConfig.externalRuntimes?.[id]?.protocol
    const entry: AgentExternalRuntimeConfig = {
      enabled: acpDraft.enabled,
      protocol:
        acpDraft.protocol ?? (prevProto === 'codex-app-server' ? 'codex-app-server' : 'acp'),
      label: acpDraft.label.trim() || `${id}`,
      command,
      args,
      ...(acpDraft.cwd.trim() ? { cwd: acpDraft.cwd.trim() } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    }
    const nextExternal = {
      ...(agentConfig.externalRuntimes ?? {}),
      [id]: entry,
    }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { externalRuntimes: nextExternal })
      .catch(() => null)
    if (updated) setAgentConfig(updated)
    setProviderMsg(l(`已保存 ACP 智能体「${entry.label}」`, `Saved ACP agent "${entry.label}"`))
    closeProviderModal()
    await refreshMeta()
  }

  const handleDeleteAcp = async (id: string) => {
    if (!agentConfig) return
    const nextExternal = { ...(agentConfig.externalRuntimes ?? {}) }
    delete nextExternal[id]
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { externalRuntimes: nextExternal })
      .catch(() => null)
    if (updated) setAgentConfig(updated)
    await refreshMeta()
  }

  const handleToggleAcpEnabled = async (id: string, enabled: boolean) => {
    if (!agentConfig) return
    const cur = agentConfig.externalRuntimes?.[id]
    if (!cur) return
    const nextExternal = {
      ...(agentConfig.externalRuntimes ?? {}),
      [id]: { ...cur, enabled },
    }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { externalRuntimes: nextExternal })
      .catch(() => null)
    if (updated) setAgentConfig(updated)
    await refreshMeta()
  }

  const handleTestAcp = async (id: string) => {
    setAcpTestResults((prev) => ({ ...prev, [id]: 'testing' }))
    const res = await rpc
      .invoke<AcpTestResult>('agent.testAcpRuntime', id)
      .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    setAcpTestResults((prev) => ({ ...prev, [id]: res }))
  }

  const handleReloadMcp = async () => {
    const next = await rpc.invoke<McpServerHealth[]>('agent.reloadMcpServers').catch(() => [])
    if (Array.isArray(next)) setMcpHealth(next)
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

  return (
    <div
      className="relative w-screen h-screen flex flex-col overflow-hidden"
      style={{ background: 'var(--desk-bg-solid)', color: 'var(--desk-text-primary)' }}
    >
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
            onClick={onClose}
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
        <nav
          aria-label={l('设置导航', 'Settings navigation')}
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
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active}
                onClick={() => setSettingsTab(item.id)}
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
        </nav>

        <main className="flex-1 min-w-0 overflow-y-auto p-5 flex flex-col gap-4" style={{ fontSize: 'var(--desk-fs-sm)' }}>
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

                {providerMsg && (
                  <div className="text-[11px] px-2.5 py-1.5 rounded-lg desk-card" style={{ color: 'var(--desk-accent)' }}>
                    {providerMsg}
                  </div>
                )}

                <div
                  className="flex flex-col"
                  style={{ borderTop: '1px solid var(--desk-separator)' }}
                >
                  {providers.map((p) => {
                    const isActive = p.id === activeProviderId
                    const modelCount = p.models?.length ?? (p.model ? 1 : 0)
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
                            {isActive && <span className="desk-chip desk-chip-success">{l('当前启用', 'Active')}</span>}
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
                          />
                          {!isActive && (
                            <button
                              onClick={() => {
                                void (async () => {
                                  if (p.enabled === false) {
                                    await handleToggleLlmEnabled(p, true)
                                  }
                                  await rpc.invoke('llm.setActiveProvider', p.id)
                                  await refreshMeta()
                                })()
                              }}
                              className="desk-btn desk-btn-sm desk-pressable"
                            >
                              {l('设为当前', 'Set Active')}
                            </button>
                          )}
                          <button
                            onClick={() => {
                              setProviderMsg('')
                              setDiscoverMsg(null)
                              setManualModelInput('')
                              setShowApiKey(false)
                              const existingModels =
                                p.models && p.models.length > 0
                                  ? p.models.map((m) => ({ ...m }))
                                  : p.model
                                    ? [{ id: p.model, label: p.model }]
                                    : []
                              setDiscoveredIds(existingModels)
                              setProviderDraft({
                                id: p.id,
                                provider: p.provider,
                                api: p.api ?? 'openai-completions',
                                label: p.label,
                                baseUrl: p.baseUrl,
                                model: p.model,
                                models: existingModels,
                                apiKey: '',
                                isNew: false,
                              })
                              setModalMode('custom-api')
                            }}
                            className="desk-btn desk-btn-sm desk-pressable"
                          >
                            {t('common.edit')}
                          </button>
                          <button
                            onClick={() => void handleDeleteProvider(p.id)}
                            className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                            title={l('删除提供商', 'Delete provider')}
                            aria-label={l(`删除 ${p.label}`, `Delete ${p.label}`)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                    )
                  })}

                  {acpEntries.map(([id, cfg]) => {
                    const testSt = acpTestResults[id]
                    const isBuiltin = builtinAcpSet.has(id)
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
                            />
                            <button
                              onClick={() => void handleTestAcp(id)}
                              disabled={testSt === 'testing'}
                              className="desk-btn desk-btn-sm desk-pressable"
                            >
                              {testSt === 'testing' ? l('测试中...', 'Testing...') : l('测试连接', 'Test Connection')}
                            </button>
                            <button
                              onClick={() => {
                                setProviderMsg('')
                                setAcpDraft({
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
                                })
                                setModalMode('acp')
                              }}
                              className="desk-btn desk-btn-sm desk-pressable"
                            >
                              {t('common.edit')}
                            </button>
                            {!isBuiltin && (
                              <button
                                onClick={() => void handleDeleteAcp(id)}
                                className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                                title={t('common.delete')}
                                aria-label={l(`删除 ${id}`, `Delete ${id}`)}
                              >
                                <Trash2 size={12} />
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
                  {agentSavedMsg && (
                    <span className="desk-chip desk-chip-success shrink-0">{agentSavedMsg}</span>
                  )}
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
                      onChange={(e) => void handleChangeSearchRouter(e.target.value)}
                      className="desk-field h-8 text-[12px] py-0 px-2.5 min-w-[220px] shrink-0"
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
                          onChange={(e) => void handleChangeSearchProvider(e.target.value)}
                          className="desk-field h-8 text-[12px] py-0 px-2.5 w-[190px] shrink-0"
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
                              disabled={loadingSearchModels}
                              onChange={(e) => void handleChangeSearchModel(e.target.value)}
                              className="desk-field h-8 text-[12px] py-0 px-2.5 flex-1 min-w-[140px] disabled:opacity-60"
                            >
                              {loadingSearchModels && (
                                <option value={currentModelValue}>
                                  {l('正在加载模型...', 'Loading models...')}
                                </option>
                              )}
                              {!loadingSearchModels &&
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
                                  onChange={(e) => void handleChangeSearchReasoning(e.target.value)}
                                  className="desk-field h-8 text-[12px] py-0 px-2.5 w-[112px] shrink-0"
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
                              onClick={() =>
                                searchAgentBinding &&
                                void loadModelsForSearchBinding(searchAgentBinding, true)
                              }
                              disabled={loadingSearchModels}
                              className="desk-btn desk-btn-sm desk-btn-icon desk-pressable shrink-0"
                              title={l('刷新模型列表', 'Refresh model list')}
                              aria-label={l('刷新模型列表', 'Refresh model list')}
                            >
                              {loadingSearchModels ? (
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
                      {selectedProviderValue && !loadingSearchModels && searchAgentModels && (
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
                      setSubagentDraft({
                        name: '',
                        description: '',
                        providerEncoded: encoded,
                        modelId: defaultModel,
                        reasoningEffort: 'default',
                        enabled: true,
                      })
                      if (encoded) {
                        void loadModelsForSubagentDraft(encoded, defaultModel, false)
                      } else {
                        setSubagentDraftModels(null)
                      }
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
                      return (
                        <div
                          key={sub.id}
                          className="desk-card px-3.5 py-2.5 flex items-start justify-between gap-3"
                          style={{
                            borderColor:
                              subagentDraft?.id === sub.id ? 'var(--desk-border-active)' : undefined,
                          }}
                        >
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
                              onChange={(next) => void handleToggleSubagent(sub.id, next)}
                            />
                            <button
                              type="button"
                              className="desk-btn desk-btn-sm desk-pressable"
                              onClick={() => {
                                const encoded = `${sub.providerKind}:${sub.providerId}`
                                setSubagentDraft({
                                  id: sub.id,
                                  name: sub.name,
                                  description: sub.description,
                                  providerEncoded: encoded,
                                  modelId: sub.modelId,
                                  reasoningEffort: sub.reasoningEffort ?? 'default',
                                  enabled: sub.enabled !== false,
                                })
                                void loadModelsForSubagentDraft(
                                  encoded,
                                  sub.modelId,
                                  false,
                                  Boolean(sub.modelId)
                                )
                              }}
                            >
                              {t('common.edit')}
                            </button>
                            <button
                              type="button"
                              className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                              aria-label={l(`删除子智能体 ${sub.name}`, `Delete subagent ${sub.name}`)}
                              onClick={() => void handleDeleteSubagent(sub.id)}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {subagentDraft && (() => {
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
                    <div className="desk-card p-3.5 flex flex-col gap-2.5">
                      <div className="font-semibold text-[12px]">
                        {subagentDraft.id
                          ? l('编辑子智能体', 'Edit Subagent')
                          : l('新建子智能体', 'New Subagent')}
                      </div>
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
                            onClick={() => {
                              setSubagentDraft(null)
                              setSubagentDraftModels(null)
                            }}
                          >
                            {t('common.cancel')}
                          </button>
                          <button
                            type="button"
                            disabled={!canSaveSubagent}
                            className="desk-btn desk-btn-sm desk-btn-primary desk-pressable disabled:opacity-50"
                            onClick={() => void handleSaveSubagentDraft()}
                          >
                            {t('common.save')}
                          </button>
                        </div>
                      </div>
                    </div>
                  )
                })()}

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
                    >
                      {showDispatchHistory
                        ? l('隐藏历史', 'Hide History')
                        : l(`调度历史 (${routerDispatches.length})`, `History (${routerDispatches.length})`)}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRouterDraft({
                          name: '',
                          description: '',
                          enabled: true,
                          priority: 50,
                          providerEncoded: '',
                          modelId: '',
                          reasoningEffort: 'default',
                          scopeMode: 'explicit',
                          scopeTargets: '',
                          allowCreateWorkspace: false,
                          sessionStrategy: 'persistent',
                          toolAllow: 'router.*',
                          includeDesktopTools: false,
                          includePluginTools: false,
                          includeMcpTools: false,
                          memoryPolicy: { ...DEFAULT_CUSTOM_ROUTER_MEMORY_POLICY },
                          skillPolicy: { ...DEFAULT_ROUTER_SKILL_POLICY },
                          systemPrompt: '',
                        })
                        setRouterDraftModels(null)
                      }}
                      className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                    >
                      <Plus size={12} /> {l('新建路由', 'New Router')}
                    </button>
                  </div>
                </div>

                {routerMsg && (
                  <div className="text-[11px] px-2" style={{ color: 'var(--desk-accent)' }}>
                    {routerMsg}
                  </div>
                )}

                <div className="flex flex-col gap-2">
                  {routers.map((r) => {
                    const st = routerStatus?.routers.find((x) => x.id === r.id)
                    const isSelected = r.id === selectedRouterId
                    return (
                      <div
                        key={r.id}
                        onClick={() => setSelectedRouterId(r.id)}
                        className="desk-card px-3.5 py-2.5 flex items-center justify-between gap-3 cursor-pointer"
                        style={{
                          borderColor: isSelected ? 'var(--desk-border-active)' : undefined,
                        }}
                      >
                        <div className="min-w-0 flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-[12.5px] truncate">{r.name}</span>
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
                            checked={r.enabled}
                            ariaLabel={l(`启用路由 ${r.name}`, `Enable router ${r.name}`)}
                            onChange={(next) => {
                              void rpc
                                .invoke('router.update', r.id, { enabled: next })
                                .then(() => refreshRouters())
                            }}
                          />
                          <button
                            type="button"
                            className="desk-btn desk-btn-sm desk-pressable"
                            onClick={() => {
                              const encoded = encodeRouterRuntime(r.runtime)
                              setSelectedRouterId(r.id)
                              setRouterDraft({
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
                                toolAllow: (r.toolPolicy?.allow ?? ['router.*']).join(', '),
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
                              })
                              if (encoded) {
                                void loadModelsForRouterDraft(
                                  encoded,
                                  r.runtime?.modelId,
                                  false,
                                  Boolean(r.runtime?.modelId)
                                )
                              } else {
                                setRouterDraftModels(null)
                              }
                            }}
                          >
                            {t('common.edit')}
                          </button>
                          {r.id !== DEFAULT_SEARCH_ROUTER_ID && (
                            <button
                              type="button"
                              className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                              aria-label={l(`删除路由 ${r.name}`, `Delete router ${r.name}`)}
                              onClick={() => {
                                void rpc
                                  .invoke('router.delete', r.id)
                                  .then(() => refreshRouters())
                              }}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>

                {routerDraft && (
                  <div className="desk-card p-3.5 flex flex-col gap-2.5">
                    <div className="font-semibold text-[12px]">
                      {routerDraft.id ? l('编辑路由 Agent', 'Edit Router Agent') : l('新建路由 Agent', 'New Router Agent')}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        className="desk-field h-8 text-[12px]"
                        placeholder={l('路由名称', 'Router name')}
                        value={routerDraft.name}
                        onChange={(e) =>
                          setRouterDraft((d) => (d ? { ...d, name: e.target.value } : d))
                        }
                      />
                      <input
                        className="desk-field h-8 text-[12px]"
                        type="number"
                        placeholder={l('优先级', 'Priority')}
                        value={routerDraft.priority}
                        onChange={(e) =>
                          setRouterDraft((d) =>
                            d ? { ...d, priority: Number(e.target.value) || 0 } : d
                          )
                        }
                      />
                      <select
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
                      <input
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
                      className="desk-field h-8 text-[12px]"
                      placeholder={l('工具白名单（逗号分隔，默认 router.*）', 'Tool allowlist (comma-separated, default router.*)')}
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
                      <code>desktop.*, widget.*, memory.*, mcp.*</code>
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
                      {routerDraft.skillPolicy.enabled && routerSkills.length > 0 && (
                        <div className="flex flex-col gap-1 max-h-[200px] overflow-y-auto pr-0.5">
                          {routerSkills.map((sk) => {
                            const deniedSet = new Set(routerDraft.skillPolicy.deny ?? [])
                            const checked = !deniedSet.has(sk.id)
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
                                className="flex items-start gap-2 rounded-md px-2 py-1.5 cursor-pointer select-none"
                                style={{
                                  background: 'var(--desk-bg-raised)',
                                  border: '1px solid var(--desk-border)',
                                  opacity: sk.disabledReason === 'tools-unavailable' ? 0.72 : 1,
                                }}
                              >
                                <input
                                  type="checkbox"
                                  className="mt-0.5 shrink-0"
                                  checked={checked}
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
                        onClick={() => setRouterDraft(null)}
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        className="desk-btn desk-btn-sm desk-btn-primary"
                        onClick={() => void handleSaveRouterDraft()}
                      >
                        {l('保存路由', 'Save Router')}
                      </button>
                    </div>
                  </div>
                )}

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
                          onClick={() => {
                            const firstProv =
                              triggerProviders[0]?.type ?? 'git.local'
                            const firstEvents =
                              triggerProviders
                                .find((p) => p.type === firstProv)
                                ?.events.slice(0, 2)
                                .map((e) => e.name) ?? ['commit']
                            setTriggerDraft({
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
                          }}
                        >
                          <Plus size={12} /> {l('添加触发器', 'Add Trigger')}
                        </button>
                      </div>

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
                                    onChange={(next) => {
                                      void rpc
                                        .invoke('router.toggleTrigger', t.id, next)
                                        .then(() => refreshRouters())
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="desk-btn desk-btn-sm"
                                    onClick={() => {
                                      void rpc
                                        .invoke<TriggerProbeResult>(
                                          'router.probeTrigger',
                                          t.id,
                                          { dryRun: true }
                                        )
                                        .then((res) => {
                                          if (res) {
                                            setProbeResults((prev) => ({
                                              ...prev,
                                              [t.id]: res,
                                            }))
                                          }
                                        })
                                    }}
                                  >
                                    {l('探测', 'Probe')}
                                  </button>
                                  <button
                                    type="button"
                                    className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon"
                                    aria-label={l(`删除触发器 ${t.name}`, `Delete trigger ${t.name}`)}
                                    onClick={() => {
                                      void rpc
                                        .invoke('router.deleteTrigger', t.id)
                                        .then(() => refreshRouters())
                                    }}
                                  >
                                    <Trash2 size={12} />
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
                        return (
                          <div
                            className="pt-2.5 flex flex-col gap-2"
                            style={{ borderTop: '1px solid var(--desk-separator)' }}
                          >
                            <div className="grid grid-cols-2 gap-2">
                              <select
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
                            {triggerDraft.providerType !== 'git.local' &&
                              triggerDraft.providerType !== 'github.repo' && (
                                <textarea
                                  rows={2}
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
                                onClick={() => setTriggerDraft(null)}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm desk-btn-primary"
                                onClick={() => void handleSaveTriggerDraft()}
                              >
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
                    <div className="font-semibold text-[12px]">{l('最近调度历史', 'Recent Dispatch History')}</div>
                    {routerDispatches.length === 0 ? (
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {l('暂无调度记录', 'No dispatch records yet')}
                      </div>
                    ) : (
                      routerDispatches.slice(0, 20).map((d) => (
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
              sessionUi: 0,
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
              <div className="flex flex-col gap-1.5">
                <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-md)' }}>
                  {l('工具审批策略', 'Tool Approval Policy')}
                </div>
                <div className="desk-segmented w-full" role="group">
                  {policyOptions.map((opt) => (
                    <button
                      key={opt.id}
                      data-active={agentConfig?.approvalPolicy === opt.id}
                      onClick={() => {
                        void rpc
                          .invoke<AgentConfig>('agent.updateConfig', { approvalPolicy: opt.id })
                          .then((cfg) => cfg && setAgentConfig(cfg))
                      }}
                      className="desk-segmented-item flex-1 justify-center text-[11.5px]"
                      title={opt.desc}
                    >
                      {opt.label}
                    </button>
                  ))}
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
                  onChange={(e) => {
                    void rpc
                      .invoke<AgentConfig>('agent.updateConfig', { memoryEnabled: e.target.checked })
                      .then((cfg) => cfg && setAgentConfig(cfg))
                  }}
                />
              </label>

              {/* Paseo 风格：智能体工具总开关与分组开关 */}
              <div className="desk-card p-3 flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setToolsExpanded((v) => !v)}
                    className="flex items-center gap-1.5 text-left cursor-pointer min-w-0"
                  >
                    {toolsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <Wrench size={14} style={{ color: 'var(--desk-accent)' }} />
                    <span className="font-semibold text-[13px]">{l('智能体工具', 'Agent Tools')}</span>
                    <span className="desk-chip tabular-nums">{registeredTools.length}</span>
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
                      onClick={() => void handleUpdateToolsPolicy({ enabled: !toolsPolicy.enabled })}
                    />
                  </label>
                </div>

                {toolsExpanded && (
                  <div className="flex flex-col gap-2 pt-1" style={{ borderTop: '1px solid var(--desk-separator)' }}>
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
                              aria-label={l(`切换工具组：${meta.title}`, `Toggle tool group: ${meta.title}`)}
                              className="desk-switch shrink-0 mt-0.5"
                              onClick={() => void handleUpdateToolsPolicy({ groups: { [gid]: !on } })}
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
                                aria-label={l(`为 ${rt.id} 启用宿主工具`, `Enable host tools for ${rt.id}`)}
                                className="desk-switch"
                                onClick={() =>
                                  void handleUpdateToolsPolicy({
                                    perRuntime: {
                                      ...(toolsPolicy.perRuntime ?? {}),
                                      [rt.id]: { ...override, enabled: !rtEnabled },
                                    },
                                  })
                                }
                              />
                            </div>
                            <input
                              type="text"
                              value={(override.disabledTools ?? []).join(', ')}
                              onChange={(e) => {
                                const list = e.target.value
                                  .split(',')
                                  .map((s) => s.trim())
                                  .filter(Boolean)
                                void handleUpdateToolsPolicy({
                                  perRuntime: {
                                    ...(toolsPolicy.perRuntime ?? {}),
                                    [rt.id]: { ...override, disabledTools: list },
                                  },
                                })
                              }}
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
                          : l('已关闭', 'Stopped')}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={extCfg.enabled}
                    data-on={extCfg.enabled}
                    aria-label={l('启用外部 HTTP MCP 服务器', 'Enable external HTTP MCP server')}
                    className="desk-switch"
                    onClick={() => void handleUpdateExternalMcp({ enabled: !extCfg.enabled })}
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
                      value={extCfg.host}
                      onChange={(e) => void handleUpdateExternalMcp({ host: e.target.value })}
                      className="desk-field h-7 text-[11px] font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>{l('端口', 'Port')}</span>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={extCfg.port}
                      onChange={(e) =>
                        void handleUpdateExternalMcp({ port: Number(e.target.value) || 19380 })
                      }
                      className="desk-field h-7 text-[11px] font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>{l('无鉴权默认预设', 'No-auth Preset')}</span>
                    <select
                      value={extCfg.defaultPreset}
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

                <label className="flex items-center justify-between text-[11.5px] cursor-pointer">
                  <span>{l('强制 Bearer Token 鉴权', 'Require Bearer Token Auth')}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={extCfg.requireAuth}
                    data-on={extCfg.requireAuth}
                    aria-label={l('强制 Bearer Token 鉴权', 'Require Bearer Token Auth')}
                    className="desk-switch"
                    onClick={() => void handleUpdateExternalMcp({ requireAuth: !extCfg.requireAuth })}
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
                          onClick={() => void copySecretText(createdTokenSecret, 'new-token')}
                          className="desk-btn desk-btn-sm shrink-0"
                        >
                          {copiedFlag === 'new-token' ? <Check size={11} /> : <Copy size={11} />}
                          <span>{copiedFlag === 'new-token' ? t('common.copied') : t('common.copy')}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={newTokenName}
                      onChange={(e) => setNewTokenName(e.target.value)}
                      placeholder={l('令牌名称（如 Claude Code）', 'Token name (e.g. Claude Code)')}
                      className="desk-field h-7 text-[11px] flex-1"
                    />
                    <select
                      value={newTokenPreset}
                      onChange={(e) => setNewTokenPreset(e.target.value as ExternalMcpAccessPreset)}
                      className="desk-field h-7 text-[11px] w-[96px]"
                    >
                      <option value="read">{mcpPresetLabels.read}</option>
                      <option value="orchestrate">{mcpPresetLabels.orchestrate}</option>
                      <option value="full">{mcpPresetLabels.full}</option>
                    </select>
                    <button
                      type="button"
                      disabled={!newTokenName.trim()}
                      onClick={() => void handleCreateMcpToken()}
                      className="desk-btn desk-btn-sm desk-btn-primary shrink-0"
                    >
                      <Plus size={12} /> {l('创建', 'Create')}
                    </button>
                  </div>

                  {extMcpTokens.length > 0 && (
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
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleRevokeMcpToken(tok.id)}
                            className="desk-btn desk-btn-sm desk-btn-danger shrink-0"
                          >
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
                    onClick={() => void handleReloadMcp()}
                    className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
                  >
                    <RefreshCw size={11} /> {l('重连', 'Reconnect')}
                  </button>
                </div>
                {mcpHealth.length === 0 ? (
                  <div className="text-[11px] desk-card p-3" style={{ color: 'var(--desk-text-secondary)' }}>
                    {l(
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
                          {h.status}
                        </span>
                      </div>
                      <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {h.transport} · {l(`${h.toolCount} 工具`, `${h.toolCount} tool${h.toolCount === 1 ? '' : 's'}`)}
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
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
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
                    onClick={() => {
                      void rpc
                        .invoke<UsageOverviewSnapshot>('agent.resetUsage', 'all')
                        .then((snap) => {
                          if (!snap) return
                          lastUsageOverviewCache = snap
                          setUsageOverview(snap)
                        })
                        .catch(() => undefined)
                    }}
                    className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
                  >
                    {l('重置统计', 'Reset Stats')}
                  </button>
                </div>
              </div>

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
                          time: formatQuotaTimestamp(remainingQuotas.queriedAt),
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
                      '当前已启用的提供商暂未返回实时余额或额度接口（支持 agy / Codex / DeepSeek / Moonshot / OpenRouter）；可在下方为各提供商配置日/月 Token 配额以计算本地剩余额度。',
                      'No enabled provider returned live quota/balance data (supports agy / Codex / DeepSeek / Moonshot / OpenRouter). You can configure daily/monthly token limits below.'
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {remainingQuotas.items.map((item) => {
                      const isItemLoading = refreshingQuotaKey === item.providerKey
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
                                          : b.label
                                    const resetLabel = formatQuotaResetTime(b.resetAt)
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
                                        {resetLabel && (
                                          <div
                                            className="text-[9.5px] tabular-nums"
                                            style={{ color: 'var(--desk-text-secondary)' }}
                                          >
                                            {l('重置：{time}', 'Resets: {time}', { time: resetLabel })}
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
                                value={dailyLimit || ''}
                                onChange={(e) => {
                                  const nextLimit = Math.max(0, Number(e.target.value) || 0)
                                  const prevQuotas = agentConfig?.quotas ?? {}
                                  void rpc
                                    .invoke<AgentConfig>('agent.updateConfig', {
                                      quotas: {
                                        ...prevQuotas,
                                        [p.providerKey]: {
                                          ...(prevQuotas[p.providerKey] ?? {}),
                                          dailyTokenLimit: nextLimit || undefined,
                                        },
                                      },
                                    })
                                    .then((cfg) => {
                                      if (cfg) setAgentConfig(cfg)
                                      void refreshUsage()
                                    })
                                }}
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
                                value={monthlyLimit || ''}
                                onChange={(e) => {
                                  const nextLimit = Math.max(0, Number(e.target.value) || 0)
                                  const prevQuotas = agentConfig?.quotas ?? {}
                                  void rpc
                                    .invoke<AgentConfig>('agent.updateConfig', {
                                      quotas: {
                                        ...prevQuotas,
                                        [p.providerKey]: {
                                          ...(prevQuotas[p.providerKey] ?? {}),
                                          monthlyTokenLimit: nextLimit || undefined,
                                        },
                                      },
                                    })
                                    .then((cfg) => {
                                      if (cfg) setAgentConfig(cfg)
                                      void refreshUsage()
                                    })
                                }}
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
                  <div className="font-semibold text-[12.5px]">{l('会话上下文占用明细', 'Session Context Breakdown')}</div>
                  <div className="desk-card overflow-hidden">
                    <table className="w-full text-[11px] border-collapse tabular-nums">
                      <thead style={{ background: 'var(--desk-bg-surface)' }}>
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
                              <td className="px-3 py-1.5 truncate max-w-[180px]">
                                {s.sessionTitle || s.sessionId}
                              </td>
                              <td className="px-2 py-1.5 font-mono text-[10px] truncate max-w-[140px]">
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
              {(wmMode !== 'agent-deck' || Object.keys(perMonitorModes).length > 0) && (
                <div className="flex flex-col gap-2">
                  {wmMode !== 'agent-deck' && (
                    <div className="desk-card p-3 flex items-center justify-between gap-2 text-[11.5px]">
                      <span style={{ color: 'var(--desk-warning)' }}>
                        {l(
                          `当前仍处于旧版窗口模式（${wmMode}），可一键切换回智能优先模式`,
                          `Currently in legacy window mode (${wmMode}). Switch back to Smart-First mode.`
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setWmMode('agent-deck')
                          void rpc.invoke('wm.setMode', 'agent-deck').catch(() => undefined)
                        }}
                        className="desk-btn desk-btn-sm shrink-0"
                      >
                        {l('切换回智能优先模式', 'Switch to Smart-First')}
                      </button>
                    </div>
                  )}
                  {Object.keys(perMonitorModes).length > 0 && (
                    <div className="flex items-center justify-between gap-2 text-[11px] pt-1">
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
            </div>
          )}
        </main>
      </div>

      {/* 不透明实色“添加/编辑提供商”弹窗 */}
      {modalMode && (
        <div
          className="absolute inset-0 flex items-center justify-center p-6 desk-scrim"
          style={{ zIndex: 1100 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeProviderModal()
          }}
        >
          <div className="w-full max-w-[640px] max-h-full flex flex-col overflow-hidden desk-surface-solid desk-modal rounded-2xl">
            <div
              className="px-5 py-3.5 flex items-center justify-between gap-3 shrink-0"
              style={{ borderBottom: '1px solid var(--desk-separator)' }}
            >
              <div>
                <div className="font-semibold text-[14px]">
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
                <div className="desk-segmented w-full" role="tablist">
                  <button
                    data-active={modalMode === 'preset'}
                    onClick={() => {
                      setModalMode('preset')
                      if (providerDraft?.isNew) applyPresetToDraft(selectedPresetId)
                    }}
                    className="desk-segmented-item flex-1 justify-center text-[12px]"
                  >
                    {l('第三方模型提供商', 'Provider Presets')}
                  </button>
                  <button
                    data-active={modalMode === 'custom-api'}
                    onClick={() => {
                      setModalMode('custom-api')
                      setDiscoverMsg(null)
                      setDiscoveredIds([])
                      setProviderDraft({
                        id: `custom-${Date.now().toString(36).slice(-4)}`,
                        provider: 'custom',
                        api: 'openai-completions',
                        label: '',
                        baseUrl: '',
                        model: '',
                        models: [],
                        apiKey: '',
                        isNew: true,
                      })
                    }}
                    className="desk-segmented-item flex-1 justify-center text-[12px]"
                  >
                    {l('自定义模型 API', 'Custom Model API')}
                  </button>
                  <button
                    data-active={modalMode === 'acp'}
                    onClick={() => {
                      setModalMode('acp')
                      if (!acpDraft) {
                        setAcpDraft({
                          id: `acp-${Date.now().toString(36).slice(-4)}`,
                          label: '',
                          command: '',
                          argsText: 'acp',
                          cwd: '',
                          envText: '',
                          enabled: true,
                          isNew: true,
                        })
                      }
                    }}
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
                          onChange={(e) => applyPresetToDraft(e.target.value)}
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
                          onChange={(e) => setManualModelInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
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
                  </>
                )
              })()}

              {modalMode === 'acp' && acpDraft && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>ID</span>
                      <input
                        value={acpDraft.id}
                        disabled={!acpDraft.isNew}
                        onChange={(e) => setAcpDraft({ ...acpDraft, id: e.target.value })}
                        placeholder="my-acp-agent"
                        className="desk-field h-8 text-[12px] font-mono disabled:opacity-60"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>{l('显示名称', 'Display Name')}</span>
                      <input
                        value={acpDraft.label}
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
                        onChange={(e) => setAcpDraft({ ...acpDraft, command: e.target.value })}
                        placeholder="opencode / agy / dsh"
                        className="desk-field h-8 text-[12px] font-mono"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>{l('参数 (args，空格分隔)', 'Arguments (space-separated)')}</span>
                      <input
                        value={acpDraft.argsText}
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
                      onChange={(e) => setAcpDraft({ ...acpDraft, envText: e.target.value })}
                      placeholder="API_KEY=${MY_KEY}"
                      className="desk-field text-[11.5px] font-mono resize-none"
                    />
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
              )}
            </div>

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
                  className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                >
                  {l('保存 ACP 配置', 'Save ACP Config')}
                </button>
              ) : (
                <>
                  <button
                    onClick={() => void handleSaveProvider(false)}
                    className="desk-btn desk-btn-sm desk-pressable"
                  >
                    {l('仅保存', 'Save Only')}
                  </button>
                  <button
                    onClick={() => void handleSaveProvider(true)}
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                  >
                    {l('保存并启用', 'Save & Enable')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
