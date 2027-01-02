import { z } from 'zod'
import { PLUGIN_ID_REGEX, PLUGIN_PERMISSIONS } from './manifest'
import { DECK_HUD_SIZE_MAX_DIP, DECK_HUD_SIZE_MIN_DIP } from './deck-layout'
import {
  OVERLAY_DOCK_SIZE_DEFAULT_DIP,
  OVERLAY_DRAWER_WIDTH_RATIO_DEFAULT,
  OVERLAY_DRAWER_WIDTH_RATIO_MAX,
  OVERLAY_DRAWER_WIDTH_RATIO_MIN,
  OVERLAY_WIDGET_MAX_OPEN_DEFAULT,
  OVERLAY_WIDGET_MAX_OPEN_MAX,
  OVERLAY_WIDGET_MAX_OPEN_MIN,
} from './smart-overlay'
import { SCENE_VERSION, THEME_PRESETS, migrateScene } from './scene-schema'
import {
  NOTIFICATION_DEFAULT_DURATION_MS,
  NOTIFICATION_HISTORY_LIMIT,
  NOTIFICATION_MAX_DURATION_MS,
  NOTIFICATION_MIN_DURATION_MS,
  type NotificationActionKind,
} from './notification'
import { MAX_ACTIVE_AGENTS_PER_SESSION } from './agent'
import {
  MAX_PANE_DIFF_FILES,
  MAX_PANE_IMAGES,
  PANE_ALLOWED_IMAGE_MIME_TYPES,
  PANE_ASSET_ID_RE,
  PANE_ID_RE,
} from './session-pane'
import { DEFAULT_NATIVE_SYSTEM_CONFIG, type NativeSystemConfig } from './native-system'
import {
  DEEPSEEK_DECIMAL_RE,
  VOICE_DEFAULT_MAX_AUDIO_BYTES,
  VOICE_MAX_DURATION_MIN_SECONDS,
  VOICE_MAX_DURATION_SECONDS,
  VOICE_VAD_SILENCE_MS_DEFAULT,
  VOICE_VAD_SILENCE_MS_MAX,
  VOICE_VAD_SILENCE_MS_MIN,
  VOICE_VAD_SPEECH_RMS_DEFAULT,
  VOICE_VAD_SPEECH_RMS_MAX,
  VOICE_VAD_SPEECH_RMS_MIN,
  isSafeVoiceOrigin,
  isValidBase64Audio,
} from './voice'
import {
  sanitizeRouterBriefText,
  type TriggerDetailBlock,
  type TriggerProgressSnapshot,
} from './router'

// ---- Edge Dock Schemas ----

export const DockEdgeSchema = z.enum(['top'])

export const EdgeDockConfigSchema = z.object({
  edge: DockEdgeSchema.default('top'),
  width: z.number().finite().min(220).max(1200).optional(),
  height: z.number().finite().min(140).max(800).optional(),
  peekWidth: z.number().finite().min(56).max(260).optional(),
  peekHeight: z.number().finite().min(6).max(24).optional(),
  peekLabel: z.string().min(1).max(32).optional(),
  accentColor: z.string().max(64).optional(),
  order: z.number().finite().optional(),
  hoverDelayMs: z.number().int().min(0).max(2000).optional(),
  hideDelayMs: z.number().int().min(0).max(5000).optional(),
  pinnable: z.boolean().optional(),
})

// ---- Plugin Manifest Schemas ----

export const PluginEnginesSchema = z.object({
  superagent: z.string().min(1).max(64),
  sdkProtocol: z.number().int().positive(),
})

export const NativeAddonDeclarationSchema = z.object({
  kind: z.enum(['sidecar', 'node-addon']),
  name: z.string().min(1).max(120),
  platform: z.array(z.enum(['win32', 'darwin', 'linux'])).min(1),
  arch: z.array(z.enum(['x64', 'arm64'])).min(1),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/, 'nativeAddon sha256 must be 64 hex chars'),
})

export const PropSchemaFieldSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'color', 'select']),
  default: z.unknown(),
  label: z.string().min(1),
  options: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  description: z.string().optional(),
})

export const PropsSchema = z.record(z.string(), PropSchemaFieldSchema)

export const PluginRectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().positive(),
  h: z.number().positive(),
  minW: z.number().positive().optional(),
  minH: z.number().positive().optional(),
  frameless: z.boolean().optional(),
})

export const PluginAgentToolDeclarationSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Tool name must be alphanumeric with ._-'),
  description: z.string().min(1).max(400),
  inputSchema: z.record(z.string(), z.unknown()).default({ type: 'object', properties: {} }),
  risk: z.enum(['read', 'mutate', 'dangerous']).default('mutate'),
  visibility: z.enum(['all', 'worker', 'router']).optional(),
  timeoutMs: z.number().int().positive().max(300000).optional(),
})

export const PluginRouterTriggerEventSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Trigger event name must be alphanumeric with ._-'),
  label: z.string().min(1).max(80),
  description: z.string().max(300).optional(),
})

export const PluginRouterTriggerDeclarationSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Trigger name must be alphanumeric with ._-'),
  label: z.string().min(1).max(80),
  description: z.string().min(1).max(400),
  events: z.array(PluginRouterTriggerEventSchema).min(1),
  configSchema: z.record(z.string(), z.unknown()).default({ type: 'object', properties: {} }),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
})

export const PluginRouterDetailViewDeclarationSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Detail view id must be alphanumeric with ._-'),
  target: z.enum(['trigger', 'hook', 'workspace', 'router']),
  providerTypes: z.array(z.string().min(1)).optional(),
  title: z.string().min(1).max(80),
  defaultHeightDip: z.number().int().min(120).max(720).optional(),
})

export const PluginPermissionSchema = z.enum(PLUGIN_PERMISSIONS)

export const DeskPluginManifestSchema = z.object({
  id: z.string().regex(PLUGIN_ID_REGEX, 'Plugin id must match /^[a-z0-9][a-z0-9._-]{1,63}$/'),
  name: z.string().min(1).max(80),
  version: z.string().min(1).max(32),
  description: z.string().max(400).optional(),
  author: z.string().max(80).optional(),
  tier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  mountMode: z.enum(['canvas-widget', 'edge-dock', 'floating-window', 'overlay', 'headless']),
  edgeDock: EdgeDockConfigSchema.optional(),
  defaultRect: PluginRectSchema,
  permissions: z.array(PluginPermissionSchema).default([]),
  propsSchema: PropsSchema.optional(),
  hasHostScript: z.boolean().optional(),
  builtin: z.boolean().optional(),
  buildMode: z.enum(['source-jit', 'prebuilt-bundle']).optional(),
  engines: PluginEnginesSchema.optional(),
  externals: z.array(z.string().min(1)).optional(),
  bundledDependencies: z.record(z.string(), z.string()).optional(),
  requires: z.record(z.string(), z.string()).optional(),
  nativeAddons: z.array(NativeAddonDeclarationSchema).optional(),
  agentTools: z.array(PluginAgentToolDeclarationSchema).optional(),
  routerTriggers: z.array(PluginRouterTriggerDeclarationSchema).optional(),
  routerDetailViews: z.array(PluginRouterDetailViewDeclarationSchema).optional(),
})

// ---- Deskp Package & Bundle Schemas ----

export const DeskpPackageSchema = z.object({
  format: z.literal('superagent-deskp-v1'),
  exportedAt: z.number(),
  manifest: z.record(z.string(), z.unknown()),
  sourceTsx: z.string(),
  hostJs: z.string().optional(),
  bundleJs: z.string().optional(),
  sha256: z.string(),
})

export const DeskpSignatureSchema = z.object({
  alg: z.literal('ed25519'),
  keyId: z.string().min(1).max(120),
  sig: z.string().min(1),
})

export const DeskpBundleV2ManifestSchema = DeskPluginManifestSchema.extend({
  buildMode: z.enum(['source-jit', 'prebuilt-bundle']),
  engines: PluginEnginesSchema,
})

export const DeskpBundleV2Schema = z.object({
  format: z.literal('superagent-deskp-v2'),
  exportedAt: z.number(),
  manifest: DeskpBundleV2ManifestSchema,
  bundleJs: z.string().min(1),
  hostCjs: z.string().optional(),
  assets: z.record(z.string(), z.string()).optional(),
  sourceTsx: z.string().optional(),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/, 'sha256 must be 64 hex chars'),
  signature: DeskpSignatureSchema.optional(),
})

// ---- Scene Graph Schemas ----

export const ThemeTokensSchema = z.object({
  presetId: z.enum(['flat-light', 'flat-dark']),
  '--desk-bg-wallpaper': z.string(),
  '--desk-bg-sunken': z.string(),
  '--desk-bg-surface': z.string(),
  '--desk-bg-surface-strong': z.string(),
  '--desk-bg-solid': z.string(),
  '--desk-bg-card-solid': z.string(),
  '--desk-bg-field-solid': z.string(),
  '--desk-bg-control': z.string(),
  '--desk-bg-raised': z.string(),
  '--desk-bg-overlay': z.string(),
  '--desk-bg-hover': z.string(),
  '--desk-bg-active': z.string(),
  '--desk-scrim': z.string(),
  '--desk-radius': z.string(),
  '--desk-radius-xs': z.string(),
  '--desk-radius-sm': z.string(),
  '--desk-radius-lg': z.string(),
  '--desk-border': z.string(),
  '--desk-border-strong': z.string(),
  '--desk-border-active': z.string(),
  '--desk-separator': z.string(),
  '--desk-text-primary': z.string(),
  '--desk-text-secondary': z.string(),
  '--desk-text-tertiary': z.string(),
  '--desk-text-disabled': z.string(),
  '--desk-text-on-accent': z.string(),
  '--desk-text-on-danger': z.string(),
  '--desk-accent': z.string(),
  '--desk-accent-soft': z.string(),
  '--desk-danger': z.string(),
  '--desk-danger-soft': z.string(),
  '--desk-warning': z.string(),
  '--desk-warning-soft': z.string(),
  '--desk-success': z.string(),
  '--desk-success-soft': z.string(),
  '--desk-info': z.string(),
  '--desk-info-soft': z.string(),
  '--desk-shadow-1': z.string(),
  '--desk-shadow-2': z.string(),
  '--desk-code-bg': z.string(),
  '--desk-font-family': z.string(),
})

export const GridConfigSchema = z.object({
  columns: z.union([z.literal(12), z.literal(24)]).default(12),
  rowHeight: z.number().positive().default(64),
  gap: z.number().nonnegative().default(14),
  topInset: z.number().nonnegative().default(52),
  marginX: z.number().nonnegative().default(20),
})

export const CanvasLayoutModeSchema = z.enum(['grid', 'free', 'tiling', 'monocle'])

export const PerMonitorLayoutModeSchema = z.enum([
  'grid',
  'free',
  'tiling',
  'monocle',
  'agent-deck',
])

export const LayoutModeSchema = z.enum([
  'grid',
  'free',
  'tiling',
  'monocle',
  'agent-deck',
  'smart-overlay',
])

export const WindowRoleSchema = z.enum([
  'desktop',
  'topbar',
  'overlay',
  'recovery',
  'agent-home',
  'agent-settings',
  'explorer',
  'edge-dock',
  'parked-window',
  'tray-popup',
  'overlay-dock',
  'widget-window',
])

export const PerMonitorConfigSchema = z.object({
  managed: z.boolean().optional(),
  topbar: z.enum(['full', 'minimal', 'none']).optional(),
  windowLayoutMode: PerMonitorLayoutModeSchema.optional(),
})

export const MonitorsConfigSchema = z.object({
  mode: z.enum(['all-managed', 'primary-only', 'custom']).default('all-managed'),
  activeOverlayTarget: z.enum(['cursor', 'focused-window', 'primary']).default('focused-window'),
  showDesktopScope: z.enum(['all', 'active-monitor']).default('all'),
  secondaryTopbar: z.enum(['full', 'minimal', 'none']).default('minimal'),
  perMonitor: z.record(z.string(), PerMonitorConfigSchema).default({}),
})

export const OverlayDrawerPhaseSchema = z.enum(['retracted', 'home', 'router-viewer'])

export const OverlayRetractedEdgeModeSchema = z.enum(['thin-handle', 'hidden', 'peek'])

export const OverlayDockPositionSchema = z.enum([
  'top-center',
  'bottom-center',
  'left-center',
  'right-center',
])

export const OverlayDockAutoHideModeSchema = z.enum(['hover', 'always-visible'])

export const OverlayDrawerDisplayTargetSchema = z.enum(['primary', 'active'])

export const SmartOverlayDockConfigSchema = z.object({
  position: OverlayDockPositionSchema.default('bottom-center'),
  autoHide: OverlayDockAutoHideModeSchema.default('always-visible'),
  size: z
    .number()
    .finite()
    .min(DECK_HUD_SIZE_MIN_DIP)
    .max(DECK_HUD_SIZE_MAX_DIP)
    .default(OVERLAY_DOCK_SIZE_DEFAULT_DIP),
  fullscreenAutoHide: z.boolean().default(true),
  hideOnMaximized: z.boolean().default(true),
})

export const SmartOverlayWidgetsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  defaultPinned: z.boolean().default(false),
  maxOpenWindows: z
    .number()
    .int()
    .min(OVERLAY_WIDGET_MAX_OPEN_MIN)
    .max(OVERLAY_WIDGET_MAX_OPEN_MAX)
    .default(OVERLAY_WIDGET_MAX_OPEN_DEFAULT),
})

export const SmartOverlayConfigSchema = z.object({
  pagerSide: z.enum(['right', 'left']).optional(),
  retractedEdgeMode: OverlayRetractedEdgeModeSchema.default('thin-handle'),
  drawerWidthRatio: z
    .number()
    .finite()
    .min(OVERLAY_DRAWER_WIDTH_RATIO_MIN)
    .max(OVERLAY_DRAWER_WIDTH_RATIO_MAX)
    .default(OVERLAY_DRAWER_WIDTH_RATIO_DEFAULT),
  autoRetractOnBlur: z.boolean().default(true),
  globalWinArrowPull: z.boolean().default(false),
  drawerDisplayTarget: OverlayDrawerDisplayTargetSchema.default('primary'),
  dock: SmartOverlayDockConfigSchema.default({
    position: 'bottom-center',
    autoHide: 'always-visible',
    size: OVERLAY_DOCK_SIZE_DEFAULT_DIP,
    fullscreenAutoHide: true,
    hideOnMaximized: true,
  }),
  widgets: SmartOverlayWidgetsConfigSchema.default({
    enabled: true,
    defaultPinned: false,
    maxOpenWindows: OVERLAY_WIDGET_MAX_OPEN_DEFAULT,
  }),
})

export const SmartOverlayDockConfigPatchSchema = z.object({
  position: OverlayDockPositionSchema.optional(),
  autoHide: OverlayDockAutoHideModeSchema.optional(),
  size: z
    .number()
    .finite()
    .min(DECK_HUD_SIZE_MIN_DIP)
    .max(DECK_HUD_SIZE_MAX_DIP)
    .optional(),
  fullscreenAutoHide: z.boolean().optional(),
  hideOnMaximized: z.boolean().optional(),
})

export const SmartOverlayWidgetsConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  defaultPinned: z.boolean().optional(),
  maxOpenWindows: z
    .number()
    .int()
    .min(OVERLAY_WIDGET_MAX_OPEN_MIN)
    .max(OVERLAY_WIDGET_MAX_OPEN_MAX)
    .optional(),
})

export const SmartOverlayConfigPatchSchema = z.object({
  pagerSide: z.enum(['right', 'left']).nullable().optional(),
  retractedEdgeMode: OverlayRetractedEdgeModeSchema.optional(),
  drawerWidthRatio: z
    .number()
    .finite()
    .min(OVERLAY_DRAWER_WIDTH_RATIO_MIN)
    .max(OVERLAY_DRAWER_WIDTH_RATIO_MAX)
    .optional(),
  autoRetractOnBlur: z.boolean().optional(),
  globalWinArrowPull: z.boolean().optional(),
  drawerDisplayTarget: OverlayDrawerDisplayTargetSchema.optional(),
  dock: SmartOverlayDockConfigPatchSchema.optional(),
  widgets: SmartOverlayWidgetsConfigPatchSchema.optional(),
})

export const SceneNodeSchema = z.object({
  id: z.string().min(1),
  pluginId: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().positive(),
  h: z.number().positive(),
  zIndex: z.number().int().default(1),
  frameless: z.boolean().default(false),
  locked: z.boolean().default(false),
  visible: z.boolean().default(true),
  overlayPinned: z.boolean().optional(),
  props: z.record(z.string(), z.unknown()).default({}),
  displayKey: z.string().min(1).optional(),
})

const SceneGraphShape = z.object({
  version: z.number().int().default(SCENE_VERSION),
  layoutMode: z.enum(['grid', 'free', 'tiling', 'monocle']).default('grid'),
  grid: GridConfigSchema.default({ columns: 12, rowHeight: 64, gap: 14, topInset: 52, marginX: 20 }),
  theme: ThemeTokensSchema.catch(THEME_PRESETS['flat-light']),
  wallpaperProps: z.record(z.string(), z.unknown()).default({
    style: 'flat',
    showGridLines: false,
    intensity: 0.7,
  }),
  nodes: z.array(SceneNodeSchema).default([]),
})

export const SceneGraphSchema = z.unknown().transform(migrateScene).pipe(SceneGraphShape)

// ---- Window Rule Schemas ----

const StringOrStringArraySchema = z.union([
  z.string().trim().min(1).max(160),
  z.array(z.string().trim().min(1).max(160)).max(32),
])

export const WindowRuleMatchSchema = z.object({
  process: StringOrStringArraySchema.optional(),
  windowClass: StringOrStringArraySchema.optional(),
  titleIncludes: StringOrStringArraySchema.optional(),
})

export const WindowRuleSchema = z.object({
  id: z.string().trim().min(1).max(120),
  enabled: z.boolean().optional(),
  match: WindowRuleMatchSchema.optional(),
  groupByProcess: z.boolean().optional(),
  suppressHomeFocusSteal: z.boolean().optional(),
  foregroundSettleMs: z.number().int().min(0).max(500).optional(),
  leaderTitleHint: StringOrStringArraySchema.optional(),
  followerTitleHint: StringOrStringArraySchema.optional(),
})

export const WindowRuleListSchema = z.array(WindowRuleSchema).max(128)

// ---- Agent Session Group Schemas ----

export const SessionTabLabelSchema = z
  .string()
  .trim()
  .min(1, '页签名称不能为空')
  .max(32, '页签名称最多 32 个字符')

export const SessionGroupAgentSpecSchema = z
  .object({
    subagentId: z.string().trim().min(1).optional(),
    subagentName: z.string().trim().min(1).optional(),
    runtimeId: z.string().trim().min(1).optional(),
    providerKind: z.enum(['llm', 'acp']).optional(),
    providerId: z.string().trim().min(1).optional(),
    modelId: z.string().trim().min(1).optional(),
    reasoningEffort: z.string().trim().min(1).optional(),
    modeId: z.string().trim().min(1).optional(),
    tabLabel: SessionTabLabelSchema.optional(),
    seedFromSessionId: z.string().trim().min(1).optional(),
    parentRouterId: z.string().trim().min(1).optional(),
    tags: z.array(z.string().trim().min(1)).optional(),
  })
  .refine(
    (v) => Boolean(v.subagentId || v.runtimeId || v.providerId),
    { message: '必须指定 subagentId 或显式 runtimeId / providerId' }
  )

export const CreateSessionGroupInputSchema = z.object({
  title: z.string().trim().max(120).optional(),
  workspaceId: z.string().trim().min(1).optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
  agents: z
    .array(SessionGroupAgentSpecSchema)
    .min(1, '至少需要 1 个 Agent')
    .max(MAX_ACTIVE_AGENTS_PER_SESSION, `单会话活跃页签最多 ${MAX_ACTIVE_AGENTS_PER_SESSION} 个`),
})

// ---- Router & Trigger Schemas ----

export const GitLocalTriggerConfigSchema = z
  .object({
    workspaceId: z.string().trim().min(1).optional(),
    repoPath: z.string().trim().min(1).optional(),
    pollIntervalMs: z.number().int().min(3000).max(3_600_000).default(15_000),
    watchGitDir: z.boolean().default(true),
    branches: z.array(z.string().trim().min(1)).optional(),
  })
  .refine((v) => Boolean(v.workspaceId?.trim() || v.repoPath?.trim()), {
    message: 'workspaceId 与 repoPath 至少填一项',
  })

export const GithubRepoTriggerConfigSchema = z.object({
  owner: z.string().trim().min(1, 'owner 不能为空'),
  repo: z.string().trim().min(1, 'repo 不能为空'),
  authMode: z.enum(['gh-cli', 'token-env', 'anonymous']).default('gh-cli'),
  tokenEnvVar: z.string().trim().min(1).default('GITHUB_TOKEN'),
  pollIntervalMs: z.number().int().min(15_000).max(3_600_000).default(60_000),
  branches: z.array(z.string().trim().min(1)).optional(),
  labels: z.array(z.string().trim().min(1)).optional(),
  ignoreBots: z.boolean().default(true),
  apiBaseUrl: z.string().trim().url().optional(),
})

export const RouterWorkspaceScopeSchema = z.object({
  mode: z.enum(['all', 'explicit', 'tags', 'path-glob', 'owned']).default('all'),
  workspaceIds: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  tagMatch: z.enum(['any', 'all']).optional(),
  pathPatterns: z.array(z.string()).optional(),
  includeUngrouped: z.boolean().optional(),
  allowCreateWorkspace: z.boolean().optional(),
  allowedRootPaths: z.array(z.string()).optional(),
  delegateToRouterIds: z.array(z.string()).optional(),
})

export const RouterToolPolicySchema = z.object({
  allow: z.array(z.string()).default(['router.*', 'widget.*', 'plugin.*']),
  deny: z.array(z.string()).optional(),
  includeDesktopTools: z.boolean().optional(),
  includePluginTools: z.boolean().optional(),
  includeMcpTools: z.boolean().optional(),
})

export const RouterLimitsSchema = z.object({
  maxStepsPerRun: z.number().int().min(1).max(64).default(12),
  maxConcurrentRuns: z.number().int().min(1).max(16).default(1),
  queuePolicy: z.enum(['queue', 'drop', 'coalesce']).default('queue'),
  maxDelegationDepth: z.number().int().min(1).max(10).default(3),
  maxTriggersPerMinute: z.number().int().min(1).max(600).default(30),
})

export const RouterRuntimeConfigSchema = z.object({
  runtimeId: z.string().trim().min(1).default('builtin'),
  providerKind: z.enum(['llm', 'acp']).optional(),
  providerId: z.string().trim().min(1).optional(),
  modelId: z.string().trim().min(1).optional(),
  reasoningEffort: z.string().trim().optional(),
})

export const RouterMemoryPolicySchema = z.object({
  enabled: z.boolean().default(false),
  injectOnNewSession: z.boolean().default(false),
  distillOnReset: z.boolean().default(false),
  maxLines: z.number().int().min(1).max(20).default(20),
  minMessagesToDistill: z.number().int().min(1).max(20).optional(),
})

export const RouterSkillPolicySchema = z.object({
  enabled: z.boolean().default(true),
  allow: z.array(z.string().trim().min(1)).optional(),
  deny: z.array(z.string().trim().min(1)).optional(),
  maxIndexItems: z.number().int().min(1).max(64).default(24),
})

export const RouterStatusBriefToneSchema = z.enum([
  'neutral',
  'info',
  'success',
  'warning',
  'danger',
])

export const RouterStatusBriefSchema = z.object({
  text: z
    .string()
    .transform((v) => sanitizeRouterBriefText(v))
    .refine((v) => v.length >= 1, { message: '状态摘要不能为空' }),
  tone: RouterStatusBriefToneSchema.optional(),
  updatedAt: z.number().finite(),
})

export const RouterAgentConfigInputSchema = z.object({
  id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/).optional(),
  name: z.string().trim().min(1, '路由名称不能为空').max(80),
  description: z.string().max(400).optional(),
  enabled: z.boolean().default(true),
  priority: z.number().int().default(50),
  runtime: RouterRuntimeConfigSchema.default({ runtimeId: 'builtin' }),
  systemPrompt: z.string().max(16_000).default(''),
  sessionStrategy: z.enum(['persistent', 'per-trigger', 'per-correlation']).default('persistent'),
  persistentSessionId: z.string().optional(),
  scope: RouterWorkspaceScopeSchema.default({ mode: 'explicit' }),
  toolPolicy: RouterToolPolicySchema.default({
    allow: ['router.*', 'widget.*', 'plugin.*'],
    includeDesktopTools: true,
    includePluginTools: true,
    includeMcpTools: false,
  }),
  approvalPolicy: z.enum(['strict', 'balanced', 'trusted']).optional(),
  memoryPolicy: RouterMemoryPolicySchema.optional(),
  skillPolicy: RouterSkillPolicySchema.optional(),
  limits: RouterLimitsSchema.default({
    maxStepsPerRun: 12,
    maxConcurrentRuns: 1,
    queuePolicy: 'queue',
    maxDelegationDepth: 3,
    maxTriggersPerMinute: 30,
  }),
  parentRouterId: z.string().trim().min(1).optional(),
  sourceSubagentId: z.string().trim().min(1).optional(),
  archived: z.boolean().optional(),
  archivedAt: z.number().int().nonnegative().optional(),
  statusBrief: RouterStatusBriefSchema.optional(),
})

export const SubrouterScopeOverrideSchema = z.object({
  mode: z.enum(['all', 'explicit', 'tags', 'path-glob', 'owned']).optional(),
  workspaceIds: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  tagMatch: z.enum(['any', 'all']).optional(),
  pathPatterns: z.array(z.string()).optional(),
  includeUngrouped: z.boolean().optional(),
  allowCreateWorkspace: z.boolean().optional(),
  allowedRootPaths: z.array(z.string()).optional(),
  delegateToRouterIds: z.array(z.string()).optional(),
})

export const SubrouterToolPolicyOverrideSchema = z.object({
  allow: z.array(z.string().trim().min(1)).optional(),
  deny: z.array(z.string().trim().min(1)).optional(),
  includeDesktopTools: z.boolean().optional(),
  includePluginTools: z.boolean().optional(),
  includeMcpTools: z.boolean().optional(),
})

export const SubrouterLimitsOverrideSchema = z.object({
  maxStepsPerRun: z.number().int().min(1).max(64).optional(),
  maxConcurrentRuns: z.number().int().min(1).max(16).optional(),
  queuePolicy: z.enum(['queue', 'drop', 'coalesce']).optional(),
  maxDelegationDepth: z.number().int().min(1).max(10).optional(),
  maxTriggersPerMinute: z.number().int().min(1).max(600).optional(),
})

export const SubrouterRuntimeOverrideSchema = z.object({
  runtimeId: z.string().trim().min(1).optional(),
  providerKind: z.enum(['llm', 'acp']).optional(),
  providerId: z.string().trim().min(1).optional(),
  modelId: z.string().trim().min(1).optional(),
  reasoningEffort: z.string().trim().optional(),
})

export const CreateSubrouterInputSchema = z
  .object({
    name: z.string().trim().min(1, '子路由名称不能为空').max(80),
    description: z.string().max(400).optional(),
    systemPrompt: z.string().max(16_000),
    scope: SubrouterScopeOverrideSchema.optional(),
    toolPolicy: SubrouterToolPolicyOverrideSchema.optional(),
    subagentId: z.string().trim().min(1).optional(),
    runtime: SubrouterRuntimeOverrideSchema.optional(),
    approvalPolicy: z.enum(['strict', 'balanced', 'trusted']).optional(),
    sessionStrategy: z.enum(['persistent', 'per-trigger', 'per-correlation']).optional(),
    limits: SubrouterLimitsOverrideSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => !(v.subagentId && v.runtime), {
    message: 'subagentId 与 runtime 不能同时传入',
  })

export const UpdateSubrouterInputSchema = z
  .object({
    routerId: z.string().trim().min(1, 'routerId 不能为空'),
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().max(400).optional(),
    systemPrompt: z.string().max(16_000).optional(),
    scope: SubrouterScopeOverrideSchema.optional(),
    toolPolicy: SubrouterToolPolicyOverrideSchema.optional(),
    subagentId: z.string().trim().min(1).optional(),
    runtime: SubrouterRuntimeOverrideSchema.optional(),
    approvalPolicy: z.enum(['strict', 'balanced', 'trusted']).optional(),
    limits: SubrouterLimitsOverrideSchema.optional(),
    statusBrief: z
      .object({
        text: z.string().max(500).optional(),
        tone: RouterStatusBriefToneSchema.optional(),
        clear: z.boolean().optional(),
      })
      .optional(),
  })
  .refine((v) => !(v.subagentId && v.runtime), {
    message: 'subagentId 与 runtime 不能同时传入',
  })

export const RestoreSubrouterInputSchema = z.object({
  routerId: z.string().trim().min(1, 'routerId 不能为空'),
  clampToParent: z.boolean().optional(),
  scope: SubrouterScopeOverrideSchema.optional(),
  toolPolicy: SubrouterToolPolicyOverrideSchema.optional(),
  approvalPolicy: z.enum(['strict', 'balanced', 'trusted']).optional(),
  limits: SubrouterLimitsOverrideSchema.optional(),
})

export const ReportToParentInputSchema = z.object({
  kind: z.enum(['progress', 'blocker', 'question', 'result']).optional(),
  summary: z.string().trim().min(1, 'summary 不能为空').max(200),
  content: z.string().min(1, 'content 不能为空').max(16_000),
  urgent: z.boolean().optional(),
})

export const AskParentInputSchema = z.object({
  prompt: z.string().trim().min(1, 'prompt 不能为空').max(16_000),
  waitMode: z.enum(['sync', 'async']).optional(),
  waitTimeoutMs: z.number().int().min(1000).max(290_000).optional(),
  correlationId: z.string().trim().min(1).max(120).optional(),
})

export const SetRouterStatusBriefInputSchema = z.object({
  text: z.string().max(500).optional(),
  tone: RouterStatusBriefToneSchema.optional(),
  clear: z.boolean().optional(),
})

export const TriggerInstanceConfigInputSchema = z.object({
  id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/).optional(),
  routerId: z.string().trim().min(1, 'routerId 不能为空'),
  providerType: z.string().trim().min(1, 'providerType 不能为空'),
  name: z.string().trim().min(1, '触发器名称不能为空').max(100),
  enabled: z.boolean().default(true),
  events: z.array(z.string().trim().min(1)).min(1, '至少订阅一个事件'),
  config: z.record(z.string(), z.unknown()).default({}),
  workspaceId: z.string().trim().min(1).optional(),
  promptTemplate: z.string().max(8000).optional(),
  debounceMs: z.number().int().min(0).max(300_000).optional(),
  cooldownMs: z.number().int().min(0).max(86_400_000).optional(),
  once: z.boolean().optional(),
  expiresAt: z.number().int().positive().optional(),
})

export const ProgressStatusSchema = z.enum([
  'idle',
  'queued',
  'running',
  'success',
  'warning',
  'failed',
  'cancelled',
])

export const ProgressToneSchema = z.enum(['neutral', 'accent', 'success', 'warning', 'danger'])

export const SafeHttpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => /^https?:\/\//i.test(v), {
    message: '仅允许 http:// 或 https:// 链接',
  })

export const TriggerProgressMetricSchema = z.object({
  label: z.string().max(40),
  value: z.string().max(80),
  tone: ProgressToneSchema.optional(),
})

export const TriggerProgressStepSchema = z.object({
  id: z.string().min(1).max(100),
  label: z.string().max(160),
  status: ProgressStatusSchema,
  durationMs: z.number().finite().min(0).optional(),
  detail: z.string().max(500).optional(),
})

export const TriggerProgressActionSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(60),
  kind: z.enum(['open-url', 'trigger-command', 'copy', 'dispatch-router']),
  url: SafeHttpUrlSchema.optional(),
  copyText: z.string().max(2000).optional(),
  actionPayload: z.record(z.string(), z.unknown()).optional(),
  prompt: z.string().max(4000).optional(),
})

export const TriggerDetailBlockSchema: z.ZodType<TriggerDetailBlock> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('kv'),
    title: z.string().max(80).optional(),
    rows: z
      .array(
        z.object({
          label: z.string().max(60),
          value: z.string().max(500),
          mono: z.boolean().optional(),
          url: SafeHttpUrlSchema.optional(),
        })
      )
      .max(40),
  }),
  z.object({
    type: z.literal('steps'),
    title: z.string().max(80).optional(),
    steps: z.array(TriggerProgressStepSchema).max(40),
  }),
  z.object({
    type: z.literal('log-tail'),
    title: z.string().max(80).optional(),
    lines: z.array(z.string().max(500)).max(120),
    truncated: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('markdown'),
    title: z.string().max(80).optional(),
    content: z.string().max(8000),
  }),
  z.object({
    type: z.literal('timeline'),
    title: z.string().max(80).optional(),
    events: z
      .array(
        z.object({
          ts: z.number().finite(),
          label: z.string().max(160),
          status: ProgressStatusSchema.optional(),
          detail: z.string().max(400).optional(),
        })
      )
      .max(40),
  }),
])

export const TriggerDetailBlocksArraySchema = z.array(TriggerDetailBlockSchema).max(8)

export const TriggerProgressItemSchema = z.object({
  id: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  subtitle: z.string().max(300).optional(),
  status: ProgressStatusSchema,
  group: z.enum(['active', 'finished']).optional(),
  percent: z.number().finite().min(0).max(100).optional(),
  steps: z.array(TriggerProgressStepSchema).max(40).optional(),
  metrics: z.array(TriggerProgressMetricSchema).max(8).optional(),
  url: SafeHttpUrlSchema.optional(),
  actions: z.array(TriggerProgressActionSchema).max(6).optional(),
  detailBlocks: TriggerDetailBlocksArraySchema.optional(),
  hasLazyDetail: z.boolean().optional(),
  updatedAt: z.number().finite(),
})

const TriggerProgressItemPreValidatedBlocksSchema = TriggerProgressItemSchema.extend({
  detailBlocks: z.custom<TriggerDetailBlock[]>((v) => Array.isArray(v)).optional(),
})

export const TriggerCustomViewRefSchema = z.object({
  pluginId: z.string().min(1).max(64),
  viewId: z.string().min(1).max(64),
  heightDip: z.number().int().min(120).max(720).optional(),
  props: z.record(z.string(), z.unknown()).optional(),
})

export const TriggerProgressSnapshotSchema = z.object({
  triggerId: z.string().min(1).max(100),
  providerType: z.string().min(1).max(120),
  overallStatus: ProgressStatusSchema,
  headline: z.string().max(240),
  percent: z.number().finite().min(0).max(100).optional(),
  badges: z.array(TriggerProgressMetricSchema).max(10).optional(),
  items: z.array(TriggerProgressItemSchema).max(30),
  customView: TriggerCustomViewRefSchema.optional(),
  updatedAt: z.number().finite(),
  nextPollAt: z.number().finite().optional(),
})

const TriggerProgressSnapshotPreValidatedBlocksSchema = TriggerProgressSnapshotSchema.extend({
  items: z.array(TriggerProgressItemPreValidatedBlocksSchema).max(30),
})

function isSafeHttpUrl(raw: unknown): raw is string {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim())
}

function clampStr(raw: unknown, max: number): string {
  const s = typeof raw === 'string' ? raw : String(raw ?? '')
  return s.length > max ? s.slice(0, max) : s
}

export function sanitizeTriggerDetailBlocks(
  rawBlocks: unknown
): { ok: true; data: TriggerDetailBlock[] } | { ok: false; error: string } {
  if (!Array.isArray(rawBlocks)) {
    return { ok: false, error: 'detailBlocks 必须为数组' }
  }
  const normalized: unknown[] = rawBlocks.slice(0, 8).map((b) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return b
    const rec = b as Record<string, unknown>
    if (rec.type === 'log-tail' && Array.isArray(rec.lines)) {
      const lines = rec.lines.slice(-120).map((l) => clampStr(l, 500))
      return {
        ...rec,
        lines,
        truncated: Boolean(rec.truncated || rec.lines.length > 120),
      }
    }
    if (rec.type === 'markdown') {
      return { ...rec, content: clampStr(rec.content, 8000) }
    }
    if (rec.type === 'steps' && Array.isArray(rec.steps)) {
      return {
        ...rec,
        steps: rec.steps.slice(0, 40).map((s) =>
          s && typeof s === 'object'
            ? {
                ...(s as Record<string, unknown>),
                label: clampStr((s as Record<string, unknown>).label, 160),
                detail:
                  (s as Record<string, unknown>).detail !== undefined
                    ? clampStr((s as Record<string, unknown>).detail, 500)
                    : undefined,
              }
            : s
        ),
      }
    }
    if (rec.type === 'kv' && Array.isArray(rec.rows)) {
      return {
        ...rec,
        rows: rec.rows.slice(0, 40).map((r) => {
          if (!r || typeof r !== 'object') return r
          const row = r as Record<string, unknown>
          return {
            label: clampStr(row.label, 60),
            value: clampStr(row.value, 500),
            mono: typeof row.mono === 'boolean' ? row.mono : undefined,
            url: isSafeHttpUrl(row.url) ? row.url.trim() : undefined,
          }
        }),
      }
    }
    if (rec.type === 'timeline' && Array.isArray(rec.events)) {
      return {
        ...rec,
        events: rec.events.slice(0, 40).map((e) =>
          e && typeof e === 'object'
            ? {
                ...(e as Record<string, unknown>),
                label: clampStr((e as Record<string, unknown>).label, 160),
                detail:
                  (e as Record<string, unknown>).detail !== undefined
                    ? clampStr((e as Record<string, unknown>).detail, 400)
                    : undefined,
              }
            : e
        ),
      }
    }
    return b
  })
  return validateWithSchema(TriggerDetailBlocksArraySchema, normalized)
}

export function sanitizeTriggerProgressSnapshot(
  raw: unknown,
  overrides?: { triggerId?: string; providerType?: string }
): { ok: true; data: TriggerProgressSnapshot } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '进度快照必须为对象' }
  }
  const src = raw as Record<string, unknown>
  const itemsRaw = Array.isArray(src.items) ? src.items.slice(0, 30) : []
  const items = itemsRaw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const it = item as Record<string, unknown>
    const blocksCheck = Array.isArray(it.detailBlocks)
      ? sanitizeTriggerDetailBlocks(it.detailBlocks)
      : null
    const actionsRaw = Array.isArray(it.actions) ? it.actions.slice(0, 6) : undefined
    const actions = actionsRaw
      ?.map((a) => {
        if (!a || typeof a !== 'object' || Array.isArray(a)) return null
        const ar = a as Record<string, unknown>
        if (ar.kind === 'open-url' && !isSafeHttpUrl(ar.url)) return null
        return {
          ...ar,
          label: clampStr(ar.label, 60),
          url: isSafeHttpUrl(ar.url) ? ar.url.trim() : undefined,
          copyText: ar.copyText !== undefined ? clampStr(ar.copyText, 2000) : undefined,
          prompt: ar.prompt !== undefined ? clampStr(ar.prompt, 4000) : undefined,
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
    return {
      ...it,
      title: clampStr(it.title, 200),
      subtitle: it.subtitle !== undefined ? clampStr(it.subtitle, 300) : undefined,
      group: it.group === 'active' || it.group === 'finished' ? it.group : undefined,
      percent:
        typeof it.percent === 'number' && Number.isFinite(it.percent)
          ? Math.max(0, Math.min(100, it.percent))
          : undefined,
      steps: Array.isArray(it.steps) ? it.steps.slice(0, 40) : undefined,
      metrics: Array.isArray(it.metrics) ? it.metrics.slice(0, 8) : undefined,
      url: isSafeHttpUrl(it.url) ? it.url.trim() : undefined,
      actions,
      detailBlocks: blocksCheck?.ok ? blocksCheck.data : undefined,
      updatedAt:
        typeof it.updatedAt === 'number' && Number.isFinite(it.updatedAt)
          ? it.updatedAt
          : Date.now(),
    }
  })

  const candidate = {
    ...src,
    triggerId: overrides?.triggerId ?? src.triggerId,
    providerType: overrides?.providerType ?? src.providerType,
    headline: clampStr(src.headline ?? '', 240),
    percent:
      typeof src.percent === 'number' && Number.isFinite(src.percent)
        ? Math.max(0, Math.min(100, src.percent))
        : undefined,
    badges: Array.isArray(src.badges) ? src.badges.slice(0, 10) : undefined,
    items,
    updatedAt:
      typeof src.updatedAt === 'number' && Number.isFinite(src.updatedAt)
        ? src.updatedAt
        : Date.now(),
  }
  return validateWithSchema(
    TriggerProgressSnapshotPreValidatedBlocksSchema as unknown as z.ZodType<TriggerProgressSnapshot>,
    candidate
  )
}

export function validateWithSchema<T>(
  schema: z.ZodType<T>,
  input: unknown
): { ok: true; data: T } | { ok: false; error: string } {
  const res = schema.safeParse(input)
  if (res.success) return { ok: true, data: res.data }
  const first = res.error.issues[0]
  const pathPrefix = first?.path?.length ? `${first.path.join('.')}: ` : ''
  return { ok: false, error: `${pathPrefix}${first?.message ?? '参数校验失败'}` }
}

// ---- Notification Schemas ----

export const NotificationLevelSchema = z.enum(['info', 'success', 'warning', 'error'])

export const NotificationDisplayModeSchema = z.enum(['transient', 'persistent'])

export const NotificationStatusSchema = z.enum(['active', 'dismissed', 'expired'])

export const NotificationActionKindSchema = z.enum([
  'focus-session',
  'open-router-viewer',
  'open-url',
  'copy',
  'send-to-router',
])

function refineNotificationAction(
  val: {
    kind: NotificationActionKind
    sessionId?: string
    url?: string
    copyText?: string
    prompt?: string
  },
  ctx: z.RefinementCtx
): void {
  if (val.kind === 'open-url' && !val.url) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['url'],
      message: 'open-url 动作必须提供合法的 http/https url',
    })
  }
  if (val.kind === 'focus-session' && !val.sessionId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sessionId'],
      message: 'focus-session 动作必须提供 sessionId',
    })
  }
  if (val.kind === 'copy' && (!val.copyText || val.copyText.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['copyText'],
      message: 'copy 动作必须提供非空 copyText',
    })
  }
  if (val.kind === 'send-to-router' && !val.prompt) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['prompt'],
      message: 'send-to-router 动作必须提供 prompt',
    })
  }
}

const NotificationActionBaseFields = {
  label: z.string().trim().min(1).max(24),
  kind: NotificationActionKindSchema,
  sessionId: z.string().trim().min(1).max(120).optional(),
  url: SafeHttpUrlSchema.optional(),
  copyText: z.string().max(4000).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
}

export const NotificationActionInputSchema = z
  .object({
    id: z.string().trim().min(1).max(64).optional(),
    ...NotificationActionBaseFields,
  })
  .superRefine(refineNotificationAction)

export const NotificationActionSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    ...NotificationActionBaseFields,
  })
  .superRefine(refineNotificationAction)

export const RouterNotifyUserInputSchema = z.object({
  title: z.string().trim().min(1).max(80),
  message: z.string().trim().min(1).max(1000),
  level: NotificationLevelSchema.default('info'),
  displayMode: NotificationDisplayModeSchema.default('transient'),
  durationMs: z
    .number()
    .int()
    .min(NOTIFICATION_MIN_DURATION_MS)
    .max(NOTIFICATION_MAX_DURATION_MS)
    .default(NOTIFICATION_DEFAULT_DURATION_MS),
  expiresAt: z.number().int().positive().optional(),
  dedupeKey: z.string().trim().min(1).max(120).optional(),
  sessionId: z.string().trim().min(1).max(120).optional(),
  workspaceId: z.string().trim().min(1).max(120).optional(),
  actions: z.array(NotificationActionInputSchema).max(2).optional(),
})

export const RouterNotifyListInputSchema = z.object({
  status: z.enum(['active', 'all']).default('active'),
  displayMode: NotificationDisplayModeSchema.optional(),
  limit: z.number().int().min(1).max(NOTIFICATION_HISTORY_LIMIT).default(20),
})

export const RouterNotifyDismissInputSchema = z
  .object({
    notificationId: z.string().trim().min(1).optional(),
    dedupeKey: z.string().trim().min(1).optional(),
    all: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.notificationId || v.dedupeKey || v.all), {
    message: 'notificationId、dedupeKey、all 至少指定一项',
  })

export const NotificationSourceSchema = z.enum(['router', 'windows'])

export const DesktopNotificationSchema = z.object({
  id: z.string().trim().min(1).max(120),
  routerId: z.string().trim().min(1).max(120),
  routerName: z.string().max(120).optional(),
  dedupeKey: z.string().min(1).max(120).optional(),
  source: NotificationSourceSchema.optional(),
  externalAppId: z.string().max(240).optional(),
  windowsToastId: z.string().max(120).optional(),
  windowsArrivalTimeMs: z.number().finite().optional(),
  windowsLaunchArgs: z.string().max(2000).optional(),
  title: z.string().min(1).max(80),
  message: z.string().min(1).max(1000),
  level: NotificationLevelSchema,
  displayMode: NotificationDisplayModeSchema,
  status: NotificationStatusSchema,
  ephemeral: z.boolean().optional(),
  trustLevel: z.enum(['trusted-user', 'untrusted-trigger']).optional(),
  durationMs: z.number().int().positive().optional(),
  remainingMs: z.number().finite().min(0).optional(),
  expiresAt: z.number().int().positive().optional(),
  sessionId: z.string().min(1).max(120).optional(),
  workspaceId: z.string().min(1).max(120).optional(),
  workspaceName: z.string().max(120).optional(),
  actions: z.array(NotificationActionSchema).max(2).default([]),
  read: z.boolean(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  closedAt: z.number().finite().optional(),
})

// ---- Native Backend Mode Schemas (Phase B/C) ----

export const SearchBackendModeSchema = z.enum([
  'auto',
  'everything',
  'windows-index',
  'fallback',
])

export const TrayBackendModeSchema = z.enum(['proxy', 'uia-legacy'])

export function normalizeTrayBackendMode(raw: unknown): 'proxy' | 'uia-legacy' {
  return raw === 'uia-legacy' ? 'uia-legacy' : 'proxy'
}

// ---- Phase D Native System Subsystem Schemas ----

export const NativeSystemConfigSchema = z.object({
  sysNotify: z.boolean().default(false),
  media: z.boolean().default(false),
  audio: z.boolean().default(false),
  quickSettings: z.boolean().default(false),
  clipboardHistory: z.boolean().default(false),
})

export function normalizeNativeSystemConfig(raw: unknown): NativeSystemConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_NATIVE_SYSTEM_CONFIG }
  }
  const rec = raw as Record<string, unknown>
  return {
    sysNotify: Boolean(rec.sysNotify),
    media: Boolean(rec.media),
    audio: Boolean(rec.audio),
    quickSettings: Boolean(rec.quickSettings),
    clipboardHistory: Boolean(rec.clipboardHistory),
  }
}

// ---- Session Dynamic Pane Schemas (Phase 33.1) ----

export const SessionPaneIdSchema = z
  .string()
  .trim()
  .regex(PANE_ID_RE, '分栏 ID 格式非法（仅限字母/数字/._-，最长 64 字符）')
  .refine((v) => !v.includes('..') && !v.includes('/') && !v.includes('\\'), '分栏 ID 不可包含路径分隔符')

export const SessionPaneAssetIdSchema = z
  .string()
  .trim()
  .regex(PANE_ASSET_ID_RE, '资产 ID 格式非法（仅限字母/数字/._-，最长 81 字符）')
  .refine((v) => !v.includes('..') && !v.includes('/') && !v.includes('\\'), '资产 ID 不可包含路径分隔符')

export const SessionPaneKindSchema = z.enum(['markdown', 'image', 'diff', 'code', 'structured'])
export const SessionPanePlacementSchema = z.enum(['auto', 'tab', 'split-right', 'maximize'])
export const SessionPaneStatusSchema = z.enum(['ready', 'streaming', 'error'])
export const SessionPaneImageMimeSchema = z.enum(PANE_ALLOWED_IMAGE_MIME_TYPES)
export const SessionPaneImageSourceSchema = z.enum([
  'workspace-file',
  'session-attachment',
  'pane-asset',
])
export const SessionPaneImageModeSchema = z.enum(['single', 'gallery', 'compare'])
export const SessionPaneDiffSourceSchema = z.enum(['inline', 'before-after', 'git'])
export const SessionPaneDiffViewModeSchema = z.enum(['unified', 'split'])
export const SessionPaneGitScopeSchema = z.enum(['working-tree', 'staged', 'range'])
export const SessionPaneStructuredFormatSchema = z.enum(['json', 'table', 'log'])
export const SessionPaneUpdateOpSchema = z.enum(['replace', 'append', 'patch', 'meta', 'refresh'])

export const SessionPaneHighlightLinesSchema = z
  .tuple([z.number().int().min(1), z.number().int().min(1)])
  .refine(([start, end]) => end >= start, 'highlightLines 结束行必须 >= 起始行')

export const SessionPaneImageInputSchema = z
  .object({
    source: SessionPaneImageSourceSchema,
    path: z.string().min(1).max(2048).optional(),
    attachmentId: z.string().min(1).max(120).optional(),
    dataBase64: z.string().min(1).optional(),
    assetId: SessionPaneAssetIdSchema.optional(),
    name: z.string().min(1).max(160).optional(),
    caption: z.string().max(500).optional(),
    snapshot: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.source === 'workspace-file' && !val.path?.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'workspace-file 图片缺少 path', path: ['path'] })
    }
    if (val.source === 'session-attachment' && !val.attachmentId?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'session-attachment 图片缺少 attachmentId',
        path: ['attachmentId'],
      })
    }
    if (val.source === 'pane-asset' && !val.dataBase64?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'pane-asset 图片缺少 dataBase64',
        path: ['dataBase64'],
      })
    }
  })

export const SessionPaneStructuredTableDataSchema = z.object({
  columns: z
    .array(
      z.union([
        z.string().min(1).max(120),
        z.object({
          key: z.string().min(1).max(120),
          label: z.string().min(1).max(120).optional(),
          align: z.enum(['left', 'center', 'right']).optional(),
        }),
      ])
    )
    .max(64),
  rows: z.array(z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())])).max(2000),
})

export const SessionPaneStructuredLogEntrySchema = z.object({
  ts: z.union([z.number().finite(), z.string()]).optional(),
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  source: z.string().max(120).optional(),
  message: z.string(),
})

export const SessionPaneStructuredLogDataSchema = z.object({
  entries: z.array(SessionPaneStructuredLogEntrySchema).max(5000),
})

export function validateStructuredPaneData(
  format: 'json' | 'table' | 'log',
  data: unknown
): { ok: true; data: unknown } | { ok: false; error: string } {
  if (format === 'json') {
    if (data === undefined) {
      return { ok: false, error: 'structured json 分栏缺少 data' }
    }
    return { ok: true, data }
  }
  if (format === 'table') {
    return validateWithSchema(SessionPaneStructuredTableDataSchema, data)
  }
  return validateWithSchema(SessionPaneStructuredLogDataSchema, data)
}

export const SessionPaneOpenInputSchema = z
  .object({
    paneId: SessionPaneIdSchema.optional(),
    title: z.string().trim().min(1, '分栏标题不能为空').max(64, '分栏标题最长 64 字'),
    kind: SessionPaneKindSchema,
    placement: SessionPanePlacementSchema.optional(),
    focus: z.boolean().optional(),
    pinned: z.boolean().optional(),
    content: z.string().optional(),
    tocEnabled: z.boolean().optional(),
    code: z.string().optional(),
    language: z.string().max(48).optional(),
    filePath: z.string().min(1).max(2048).optional(),
    highlightLines: SessionPaneHighlightLinesSchema.optional(),
    snapshot: z.boolean().optional(),
    imageMode: SessionPaneImageModeSchema.optional(),
    images: z.array(SessionPaneImageInputSchema).max(MAX_PANE_IMAGES).optional(),
    diffSource: SessionPaneDiffSourceSchema.optional(),
    unifiedDiff: z.string().optional(),
    before: z.string().optional(),
    after: z.string().optional(),
    gitScope: SessionPaneGitScopeSchema.optional(),
    baseRef: z.string().max(128).optional(),
    headRef: z.string().max(128).optional(),
    paths: z.array(z.string().min(1).max(1024)).max(50).optional(),
    diffViewMode: SessionPaneDiffViewModeSchema.optional(),
    format: SessionPaneStructuredFormatSchema.optional(),
    data: z.unknown().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.kind === 'markdown' && val.content === undefined && !val.filePath) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'markdown 分栏需提供 content 或 filePath', path: ['content'] })
    }
    if (val.kind === 'code' && val.code === undefined && !val.filePath) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'code 分栏需提供 code 或 filePath', path: ['code'] })
    }
    if (val.kind === 'image' && (!val.images || val.images.length === 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'image 分栏至少需要 1 张图片', path: ['images'] })
    }
    if (val.kind === 'structured') {
      const format = val.format ?? 'json'
      const check = validateStructuredPaneData(format, val.data)
      if (!check.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: check.error, path: ['data'] })
      }
    }
  })

export const SessionPaneUpdateInputSchema = z.object({
  paneId: SessionPaneIdSchema,
  op: SessionPaneUpdateOpSchema.optional(),
  expectedRevision: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(64).optional(),
  pinned: z.boolean().optional(),
  focus: z.boolean().optional(),
  tocEnabled: z.boolean().optional(),
  content: z.string().optional(),
  code: z.string().optional(),
  language: z.string().max(48).optional(),
  filePath: z.string().min(1).max(2048).optional(),
  highlightLines: SessionPaneHighlightLinesSchema.optional(),
  separator: z.string().max(32).optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  replaceAll: z.boolean().optional(),
  imageMode: SessionPaneImageModeSchema.optional(),
  images: z.array(SessionPaneImageInputSchema).max(MAX_PANE_IMAGES).optional(),
  diffSource: SessionPaneDiffSourceSchema.optional(),
  diffViewMode: SessionPaneDiffViewModeSchema.optional(),
  unifiedDiff: z.string().optional(),
  before: z.string().optional(),
  after: z.string().optional(),
  gitScope: SessionPaneGitScopeSchema.optional(),
  baseRef: z.string().max(128).optional(),
  headRef: z.string().max(128).optional(),
  paths: z.array(z.string().min(1).max(1024)).max(50).optional(),
  format: SessionPaneStructuredFormatSchema.optional(),
  data: z.unknown().optional(),
})

export const SessionPaneOpenFileInputSchema = z.object({
  filePath: z.string().trim().min(1, '文件路径不能为空').max(2048),
  baseFilePath: z.string().trim().min(1).max(2048).optional(),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(64).optional(),
  paneId: SessionPaneIdSchema.optional(),
})

export const SessionPaneCloseInputSchema = z
  .object({
    paneId: SessionPaneIdSchema.optional(),
    all: z.boolean().optional(),
  })
  .refine((val) => val.all === true || Boolean(val.paneId), '未指定 all: true 时必须提供 paneId')

export const SessionPaneSummarySchema = z.object({
  id: SessionPaneIdSchema,
  sessionId: z.string().min(1).max(120),
  title: z.string().min(1).max(64),
  kind: SessionPaneKindSchema,
  status: SessionPaneStatusSchema,
  revision: z.number().int().positive(),
  order: z.number().int().nonnegative(),
  pinned: z.boolean().optional(),
  unread: z.boolean().optional(),
  trustLevel: z.enum(['trusted-user', 'untrusted-trigger']).optional(),
  sourceHint: z.string().max(240).optional(),
  approxBytes: z.number().int().nonnegative(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
})

export const SessionPaneImageItemSchema = z.object({
  assetId: SessionPaneAssetIdSchema,
  name: z.string().min(1).max(160),
  caption: z.string().max(500).optional(),
  mimeType: SessionPaneImageMimeSchema,
  sizeBytes: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  source: SessionPaneImageSourceSchema,
  workspaceRelPath: z.string().max(2048).optional(),
  attachmentId: z.string().max(120).optional(),
  snapshotted: z.boolean().optional(),
})

export const SessionPaneDiffFileSchema = z.object({
  path: z.string().min(1).max(2048),
  oldPath: z.string().min(1).max(2048).optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  unifiedDiff: z.string(),
  language: z.string().max(48).optional(),
  isBinary: z.boolean().optional(),
  truncated: z.boolean().optional(),
})

export const SessionPaneGitMetaSchema = z.object({
  scope: SessionPaneGitScopeSchema,
  baseRef: z.string().max(128).optional(),
  headRef: z.string().max(128).optional(),
  paths: z.array(z.string().max(1024)).max(50).optional(),
})

export const SessionPanePayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('markdown'),
    content: z.string(),
    tocEnabled: z.boolean().optional(),
    filePath: z.string().max(2048).optional(),
    highlightLines: SessionPaneHighlightLinesSchema.optional(),
    snapshotted: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('code'),
    code: z.string(),
    language: z.string().max(48).optional(),
    filePath: z.string().max(2048).optional(),
    highlightLines: SessionPaneHighlightLinesSchema.optional(),
    snapshotted: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('image'),
    mode: SessionPaneImageModeSchema,
    items: z.array(SessionPaneImageItemSchema).max(MAX_PANE_IMAGES),
  }),
  z.object({
    kind: z.literal('diff'),
    source: SessionPaneDiffSourceSchema,
    viewMode: SessionPaneDiffViewModeSchema,
    gitMeta: SessionPaneGitMetaSchema.optional(),
    files: z.array(SessionPaneDiffFileSchema).max(MAX_PANE_DIFF_FILES),
    truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('structured'),
    format: SessionPaneStructuredFormatSchema,
    data: z.unknown(),
  }),
])

export const SessionPaneDetailSchema = SessionPaneSummarySchema.extend({
  payload: SessionPanePayloadSchema,
})

export const SessionPaneManifestSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1).max(120),
  paneRevision: z.number().int().nonnegative(),
  panes: z.array(SessionPaneSummarySchema),
})

// ---- Phase 34 Voice Input & DeepSeek Platform / ASR Schemas ----

export const VoiceAuthPreferenceSchema = z.enum(['auto', 'account', 'api-key'])
export const VoiceDockDeliveryModeSchema = z.enum(['launcher-fill', 'active-target'])
export const VoiceLauncherAutoSubmitSchema = z.enum(['none'])
export const VoiceTriggerSourceSchema = z.enum([
  'dock',
  'launchpad-dock',
  'launcher-auto',
  'launcher-manual',
  'agent-composer',
])

export const VoiceOriginSchema = z
  .string()
  .trim()
  .refine((v) => isSafeVoiceOrigin(v), 'Origin 必须为无路径/查询/凭据的 HTTPS 或回环 HTTP origin')

export const VoiceConfigSchema = z.object({
  enabled: z.boolean().default(true),
  authPreference: VoiceAuthPreferenceSchema.default('auto'),
  autoListenOnLauncherOpen: z.boolean().default(false),
  dockDeliveryMode: VoiceDockDeliveryModeSchema.default('launcher-fill'),
  launcherAutoSubmit: VoiceLauncherAutoSubmitSchema.default('none'),
  vadEnabled: z.boolean().default(true),
  vadSpeechThresholdRms: z
    .number()
    .finite()
    .min(VOICE_VAD_SPEECH_RMS_MIN)
    .max(VOICE_VAD_SPEECH_RMS_MAX)
    .default(VOICE_VAD_SPEECH_RMS_DEFAULT),
  vadSilenceMs: z
    .number()
    .int()
    .min(VOICE_VAD_SILENCE_MS_MIN)
    .max(VOICE_VAD_SILENCE_MS_MAX)
    .default(VOICE_VAD_SILENCE_MS_DEFAULT),
  maxDurationSeconds: z
    .number()
    .finite()
    .min(VOICE_MAX_DURATION_MIN_SECONDS)
    .max(VOICE_MAX_DURATION_SECONDS)
    .default(VOICE_MAX_DURATION_SECONDS),
  preferredDeviceId: z.string().trim().min(1).max(256).optional(),
  platformOrigin: VoiceOriginSchema.optional(),
  inferenceOrigin: VoiceOriginSchema.optional(),
})

export const VoiceConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  authPreference: VoiceAuthPreferenceSchema.optional(),
  autoListenOnLauncherOpen: z.boolean().optional(),
  dockDeliveryMode: VoiceDockDeliveryModeSchema.optional(),
  launcherAutoSubmit: VoiceLauncherAutoSubmitSchema.optional(),
  vadEnabled: z.boolean().optional(),
  vadSpeechThresholdRms: z
    .number()
    .finite()
    .min(VOICE_VAD_SPEECH_RMS_MIN)
    .max(VOICE_VAD_SPEECH_RMS_MAX)
    .optional(),
  vadSilenceMs: z
    .number()
    .int()
    .min(VOICE_VAD_SILENCE_MS_MIN)
    .max(VOICE_VAD_SILENCE_MS_MAX)
    .optional(),
  maxDurationSeconds: z
    .number()
    .finite()
    .min(VOICE_MAX_DURATION_MIN_SECONDS)
    .max(VOICE_MAX_DURATION_SECONDS)
    .optional(),
  preferredDeviceId: z.string().trim().max(256).nullable().optional(),
  platformOrigin: z.union([VoiceOriginSchema, z.literal(''), z.null()]).optional(),
  inferenceOrigin: z.union([VoiceOriginSchema, z.literal(''), z.null()]).optional(),
})

export const VoiceBeginSessionRequestSchema = z.object({
  source: VoiceTriggerSourceSchema,
  ownerWindowRole: z.string().trim().min(1).max(64).optional(),
  ownerDisplayId: z.string().trim().min(1).max(128).optional(),
})

export const VoiceTranscribeRequestSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  audioBase64: z
    .string()
    .min(1)
    .refine(
      (v) => isValidBase64Audio(v, VOICE_DEFAULT_MAX_AUDIO_BYTES),
      '音频必须为规范 base64 编码的 16kHz PCM16 WAV 且未超出大小限制'
    ),
  language: z.literal('auto').optional(),
})

export const VoiceDeliverRequestSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  source: VoiceTriggerSourceSchema,
  text: z.string().max(32_768),
  target: z.enum(['launcher', 'launchpad', 'agent-composer']).optional(),
})

export const DeepSeekAsrResponseSchema = z.object({
  text: z.string(),
  duration_ms: z.number().finite().nonnegative().optional(),
})

export const DeepSeekAsrErrorResponseSchema = z.object({
  error: z.object({
    message: z.string(),
  }),
})

export const DeepSeekPlatformUnauthorizedSchema = z.object({
  code: z.literal(40003),
})

export const DeepSeekPlatformEnvelopeSchema = z.object({
  code: z.literal(0),
  data: z.object({
    biz_code: z.number().int(),
    biz_data: z.unknown(),
  }),
})

export const DeepSeekAuthInitBizDataSchema = z.object({
  authorize_url: z.string().url(),
  authorize_id: z.string().min(1),
  expires_in: z.number().positive(),
})

export const DeepSeekAuthExchangeBizDataSchema = z.object({
  token: z.string().regex(/^[\x21-\x7e]+$/),
  authorized_url: z.string().url(),
  user: z.unknown().optional(),
})

export const DeepSeekUserCurrentBizDataSchema = z.object({
  id: z.string().nullish(),
  email: z.string(),
  mobile: z.string().optional(),
  mobile_number: z.string().optional(),
  id_profile: z
    .object({
      name: z.string().nullable(),
      picture: z.string().nullish(),
    })
    .nullish(),
})

export const DeepSeekWalletSchema = z.object({
  currency: z.enum(['CNY', 'USD']),
  balance: z.string().regex(DEEPSEEK_DECIMAL_RE),
})

export const DeepSeekUserSummaryBizDataSchema = z.object({
  normal_wallets: z.array(DeepSeekWalletSchema),
  bonus_wallets: z.array(DeepSeekWalletSchema),
})
