import type { Context } from '@deepseek-ai/cordis'
import '@superagent/host-kernel'
import { LlmRouterService } from './plugin-llm-router'
import { AiCreatorService } from './plugin-ai-creator/host'
import { CLOCK_NOTE_MANIFEST, CLOCK_NOTE_SOURCE_TSX } from './plugin-clock-note'
import { TIER2_DEMO_HOST_JS, TIER2_DEMO_MANIFEST, TIER2_DEMO_SOURCE_TSX } from './plugin-tier2-demo'

export * from './plugin-llm-router'
export * from './plugin-ai-creator/host'
export * from './plugin-clock-note'
export * from './plugin-tier2-demo'

/**
 * Registers all official builtin host-side Cordis plugins & Tier 1/2 example widgets.
 */
export async function registerBuiltinHostPlugins(ctx: Context): Promise<void> {
  // Capability seam provider: ctx.llm
  const llm = new LlmRouterService(ctx)
  void llm

  // AI App-to-Plugin pipeline: ctx.aiCreator
  const aiCreator = new AiCreatorService(ctx)
  void aiCreator

  const merged = await ctx.configPatch.getMerged()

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
