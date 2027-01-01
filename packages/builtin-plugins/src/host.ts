import type { Context } from '@deepseek-ai/cordis'
import '@superagent/host-kernel'
import { LlmRouterService } from './plugin-llm-router'
import { AgentService } from './plugin-agent/host'
import { AgentRouterService } from './plugin-agent/router/service'
import { RemoteBridgeService } from './plugin-remote-bridge/service'
import { WindowManagerService } from './plugin-window-manager/host'
import { WindowSwitcherService } from './plugin-window-switcher/host'
import { FileExplorerService } from './plugin-file-explorer/host'
import { VoiceService } from './plugin-voice/host'
import { CLOCK_NOTE_MANIFEST, CLOCK_NOTE_SOURCE_TSX } from './plugin-clock-note'
import { TIER2_DEMO_HOST_JS, TIER2_DEMO_MANIFEST, TIER2_DEMO_SOURCE_TSX } from './plugin-tier2-demo'

export * from './plugin-llm-router'
export * from './plugin-agent/host'
export * from './plugin-agent/router/service'
export * from './plugin-agent/router/store'
export * from './plugin-agent/router/scope-guard'
export * from './plugin-agent/router/hook-engine'
export * from './plugin-agent/router/memory-distiller'
export * from './plugin-agent/router/comm-bus'
export * from './plugin-agent/router/trigger-registry'
export * from './plugin-agent/router/skill-registry'
export * from './plugin-agent/router/skills/builtin-skills'
export * from './plugin-agent/router/triggers/git-local'
export * from './plugin-agent/router/triggers/github-repo'
export * from './plugin-agent/widget-pipeline'
export * from './plugin-agent/tool-registry'
export * from './plugin-agent/tool-detail-parser'
export * from './plugin-agent/usage-store'
export * from './plugin-agent/workspace-file-search'
export * from './plugin-agent/external-mcp-server'
export * from './plugin-agent/session-store'
export * from './plugin-agent/pane-store'
export * from './plugin-agent/pane-tools'
export * from './plugin-agent/mcp-manager'
export * from './plugin-agent/loopback-mcp'
export * from './plugin-agent/conversation-model'
export * from './plugin-agent/external-runtimes'
export * from './plugin-agent/acp-runtime'
export * from './plugin-agent/codex-runtime'
export * from './plugin-agent/provider-discovery-cache'
export * from './plugin-remote-bridge'
export * from './plugin-window-manager/host'
export * from './plugin-window-switcher/host'
export * from './plugin-file-explorer/host'
export * from './plugin-voice/asr-deepseek'
export * from './plugin-voice/deepseek-account'
export * from './plugin-voice/host'
export * from './plugin-clock-note'
export * from './plugin-tier2-demo'

/**
 * 注册所有官方内置宿主端 Cordis 插件及 Tier 1/2 示例挂件，
 * 并遵循 `desk.bundle.yml` 与 `desk.patch.yml` 中的启用/禁用配置。
 */
export async function registerBuiltinHostPlugins(ctx: Context): Promise<void> {
  const merged = await ctx.configPatch.getMerged()

  // 能力接缝提供者：ctx.llm
  if (merged.plugins['plugin-llm-router']?.enabled ?? true) {
    const llm = new LlmRouterService(ctx)
    void llm
  }

  // 统一桌面智体：ctx.agent（依赖 ctx.llm）
  if ((merged.plugins['plugin-agent']?.enabled ?? true) && Boolean(ctx.get('llm'))) {
    const agent = new AgentService(ctx)
    void agent
    // 路由 Agent 编排层：ctx.agentRouter（依赖 ctx.agent）
    const agentRouter = new AgentRouterService(ctx)
    void agentRouter
    // 移动端远程连接网桥：ctx.remoteBridge（默认关闭，用户主动启用）
    const remoteBridge = new RemoteBridgeService(ctx)
    void remoteBridge
  }

  // 窗口管理器插件：ctx.wm（依赖 ctx.osBridge）
  if ((merged.plugins['plugin-window-manager']?.enabled ?? true) && Boolean(ctx.get('osBridge'))) {
    const wm = new WindowManagerService(ctx, {
      initialMode: merged.windowLayoutMode,
      dwindleConfig: merged.dwindle,
      deckConfig: merged.deck,
      windowRules: merged.windowRules,
      focusBorderEnabled: merged.plugins['plugin-focus-border']?.enabled !== false,
      snapPreviewEnabled: merged.plugins['plugin-snap-preview']?.enabled !== false,
    })
    void wm
  }

  // 窗口切换器插件：ctx.switcher（依赖 ctx.osBridge）
  if ((merged.plugins['plugin-window-switcher']?.enabled ?? true) && Boolean(ctx.get('osBridge'))) {
    const switcher = new WindowSwitcherService(ctx)
    void switcher
  }

  // 智能优先独立文件浏览器插件：ctx.explorer（依赖 ctx.osBridge）
  if ((merged.plugins['plugin-file-explorer']?.enabled ?? true) && Boolean(ctx.get('osBridge'))) {
    const explorer = new FileExplorerService(
      ctx,
      merged.plugins['plugin-file-explorer']?.config as Record<string, unknown> | undefined
    )
    void explorer
  }

  // 语音输入与 DeepSeek ASR 服务：ctx.voice（依赖 ctx.secrets，默认开启以兼容旧 desk.bundle.yml）
  if ((merged.plugins['plugin-voice']?.enabled ?? true) && Boolean(ctx.get('secrets'))) {
    const voice = new VoiceService(ctx)
    void voice
  }

  // 注册官方 Tier 1 挂件（经由 JIT esbuild 编译并通过 plugin:// 协议提供）
  await ctx.sandboxHost.registerPlugin({
    manifest: CLOCK_NOTE_MANIFEST,
    sourceTsx: CLOCK_NOTE_SOURCE_TSX,
    source: 'builtin',
    enabled: merged.plugins[CLOCK_NOTE_MANIFEST.id]?.enabled ?? true,
  })

  // 注册官方 Tier 2 挂件（WebContentsView + utilityProcess）
  await ctx.sandboxHost.registerPlugin({
    manifest: TIER2_DEMO_MANIFEST,
    sourceTsx: TIER2_DEMO_SOURCE_TSX,
    hostJs: TIER2_DEMO_HOST_JS,
    source: 'builtin',
    enabled: merged.plugins[TIER2_DEMO_MANIFEST.id]?.enabled ?? true,
  })
}
