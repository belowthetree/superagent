import type { Context } from '@deepseek-ai/cordis'
import type {
  TriggerInstanceConfig,
  TriggerProbeResult,
  TriggerProviderSpec,
} from '@superagent/shared'
import type { TriggerEmitFn, TriggerProviderRuntime, TriggerRuntimeHelpers } from '@superagent/host-kernel'

export class TriggerProviderRegistry {
  private readonly providers = new Map<string, TriggerProviderRuntime>()
  private readonly pluginProviderTypes = new Map<string, Set<string>>()

  register(runtime: TriggerProviderRuntime): () => void {
    this.providers.set(runtime.spec.type, runtime)
    return () => {
      if (this.providers.get(runtime.spec.type) === runtime) {
        this.providers.delete(runtime.spec.type)
      }
    }
  }

  unregister(providerType: string): boolean {
    return this.providers.delete(providerType)
  }

  get(providerType: string): TriggerProviderRuntime | undefined {
    return this.providers.get(providerType)
  }

  listSpecs(): TriggerProviderSpec[] {
    return Array.from(this.providers.values())
      .map((p) => structuredClone(p.spec))
      .sort((a, b) => a.type.localeCompare(b.type))
  }

  /**
   * 同步沙箱插件 `manifest.routerTriggers` 为统一 `TriggerProviderRuntime`。
   * 返回被卸载/禁用/熔断插件对应的 providerType 列表，供上层停止对应触发器实例。
   */
  syncPluginProviders(ctx: Context): {
    removedProviders: Array<{ providerType: string; runtime: TriggerProviderRuntime }>
  } {
    const plugins = ctx.sandboxHost.listPlugins()
    const nextPluginTypes = new Map<string, Set<string>>()
    const removedProviders: Array<{ providerType: string; runtime: TriggerProviderRuntime }> = []

    for (const plugin of plugins) {
      if (!plugin.enabled || plugin.status === 'circuit-broken' || plugin.status === 'error') {
        continue
      }
      const decls = plugin.manifest.routerTriggers ?? []
      if (decls.length === 0) continue

      const pluginId = plugin.manifest.id
      const typeSet = new Set<string>()
      for (const decl of decls) {
        const fullType = `plugin.${pluginId}.${decl.name}`
        typeSet.add(fullType)
        const spec: TriggerProviderSpec = {
          type: fullType,
          source: 'plugin',
          pluginId,
          label: decl.label,
          description: decl.description,
          // P1-1：第三方沙箱插件触发器固定为不可信来源，执行 mutate 工具须受污点钳制
          trustLevel: 'untrusted-trigger',
          events: decl.events.map((e) => ({ ...e })),
          configSchema: decl.configSchema ?? { type: 'object', properties: {} },
          payloadSchema: decl.payloadSchema,
        }
        const runtime: TriggerProviderRuntime = {
          spec,
          startInstance: async (
            instance: TriggerInstanceConfig,
            _emit: TriggerEmitFn,
            helpers: TriggerRuntimeHelpers
          ) => {
            const res = await ctx.sandboxHost.sendTriggerCommand(pluginId, {
              triggerId: instance.id,
              providerType: fullType,
              action: 'start',
              config: instance.config,
              events: instance.events,
            })
            if (!res.ok) {
              helpers.reportError(res.error || `插件触发器 ${fullType} 启动失败`)
              throw new Error(res.error || `插件触发器 ${fullType} 启动失败`)
            }
          },
          stopInstance: async (triggerId: string) => {
            await ctx.sandboxHost
              .sendTriggerCommand(
                pluginId,
                {
                  triggerId,
                  providerType: fullType,
                  action: 'stop',
                },
                2000
              )
              .catch(() => undefined)
          },
          probe: async (instance: TriggerInstanceConfig): Promise<TriggerProbeResult> => {
            const res = await ctx.sandboxHost.sendTriggerCommand(pluginId, {
              triggerId: instance.id,
              providerType: fullType,
              action: 'probe',
              config: instance.config,
              events: instance.events,
            })
            return {
              ok: res.ok,
              summary: res.summary || (res.ok ? '插件触发器探测成功' : res.error || '探测失败'),
              details: res.details,
              error: res.error,
            }
          },
        }
        this.providers.set(fullType, runtime)
      }
      nextPluginTypes.set(pluginId, typeSet)
    }

    for (const [oldPluginId, oldTypes] of this.pluginProviderTypes.entries()) {
      const nextTypes = nextPluginTypes.get(oldPluginId)
      for (const oldType of oldTypes) {
        if (!nextTypes?.has(oldType)) {
          const runtime = this.providers.get(oldType)
          this.providers.delete(oldType)
          if (runtime) {
            removedProviders.push({ providerType: oldType, runtime })
          }
        }
      }
    }

    this.pluginProviderTypes.clear()
    for (const [k, v] of nextPluginTypes.entries()) {
      this.pluginProviderTypes.set(k, v)
    }

    return { removedProviders }
  }
}
