import type { Context } from '@deepseek-ai/cordis'
import '@superagent/host-kernel'
import { LlmRouterService } from './plugin-llm-router'
import { AgentService } from './plugin-agent/host'
import { WindowManagerService } from './plugin-window-manager/host'
import { WindowSwitcherService } from './plugin-window-switcher/host'
import { CLOCK_NOTE_MANIFEST, CLOCK_NOTE_SOURCE_TSX } from './plugin-clock-note'
import { TIER2_DEMO_HOST_JS, TIER2_DEMO_MANIFEST, TIER2_DEMO_SOURCE_TSX } from './plugin-tier2-demo'

export * from './plugin-llm-router'
export * from './plugin-agent/host'
export * from './plugin-agent/widget-pipeline'
export * from './plugin-agent/tool-registry'
export * from './plugin-agent/session-store'
export * from './plugin-agent/mcp-manager'
export * from './plugin-agent/external-runtimes'
export * from './plugin-agent/acp-runtime'
export * from './plugin-window-manager/host'
export * from './plugin-window-switcher/host'
export * from './plugin-clock-note'
export * from './plugin-tier2-demo'

/**
 * Registers all official builtin host-side Cordis plugins & Tier 1/2 example widgets,
 * honoring enable/disable flags from `desk.bundle.yml` + `desk.patch.yml`.
 */
export async function registerBuiltinHostPlugins(ctx: Context): Promise<void> {
  const merged = await ctx.configPatch.getMerged()

  // Capability seam provider: ctx.llm
  if (merged.plugins['plugin-llm-router']?.enabled ?? true) {
    const llm = new LlmRouterService(ctx)
    void llm
  }

  // Unified Desktop Agent: ctx.agent (requires ctx.llm)
  if ((merged.plugins['plugin-agent']?.enabled ?? true) && Boolean(ctx.get('llm'))) {
    const agent = new AgentService(ctx)
    void agent
  }

  // Window Manager plugin: ctx.wm (requires ctx.osBridge)
  if ((merged.plugins['plugin-window-manager']?.enabled ?? true) && Boolean(ctx.get('osBridge'))) {
    const wm = new WindowManagerService(ctx, {
      initialMode: merged.windowLayoutMode,
      dwindleConfig: merged.dwindle,
      deckConfig: merged.deck,
      focusBorderEnabled: merged.plugins['plugin-focus-border']?.enabled !== false,
      snapPreviewEnabled: merged.plugins['plugin-snap-preview']?.enabled !== false,
    })
    void wm
  }

  // Window Switcher plugin: ctx.switcher (requires ctx.osBridge)
  if ((merged.plugins['plugin-window-switcher']?.enabled ?? true) && Boolean(ctx.get('osBridge'))) {
    const switcher = new WindowSwitcherService(ctx)
    void switcher
  }

  // Register official Tier 1 widget (compiled through JIT esbuild + served via plugin://)
  await ctx.sandboxHost.registerPlugin({
    manifest: CLOCK_NOTE_MANIFEST,
    sourceTsx: CLOCK_NOTE_SOURCE_TSX,
    source: 'builtin',
    enabled: merged.plugins[CLOCK_NOTE_MANIFEST.id]?.enabled ?? true,
  })

  // Register official Tier 2 widget (WebContentsView + utilityProcess)
  await ctx.sandboxHost.registerPlugin({
    manifest: TIER2_DEMO_MANIFEST,
    sourceTsx: TIER2_DEMO_SOURCE_TSX,
    hostJs: TIER2_DEMO_HOST_JS,
    source: 'builtin',
    enabled: merged.plugins[TIER2_DEMO_MANIFEST.id]?.enabled ?? true,
  })
}
