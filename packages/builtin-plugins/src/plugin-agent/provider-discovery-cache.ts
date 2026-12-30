import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  enrichProviderModeOption,
  type ProviderModeOption,
  type ProviderModelOption,
  type ProviderModelsResponse,
  type ProviderReasoningSnapshot,
  type ReasoningOptionItem,
} from '@superagent/shared'

export type { ProviderReasoningSnapshot }

export type ProviderModeMechanism = 'session-mode' | 'config-option' | 'codex-mode'

export interface ProviderDiscoveryCacheEntry {
  providerKind: 'llm' | 'acp'
  providerId: string
  models: ProviderModelOption[]
  source: 'endpoint' | 'acp' | 'catalog'
  currentModel?: string
  modes?: ProviderModeOption[]
  currentMode?: string
  modeMechanism?: ProviderModeMechanism
  modeConfigId?: string
  modelConfigId?: string
  reasoningConfigId?: string
  reasoningOptions?: ReasoningOptionItem[]
  currentReasoning?: string
  reasoningByModel?: Record<string, ProviderReasoningSnapshot>
  supportsFork?: boolean
  supportsRewind?: boolean
  configFingerprint?: string
  updatedAt: number
}

function makeKey(kind: 'llm' | 'acp', id: string): string {
  return `${kind}:${id}`
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, content, 'utf8')
  try {
    await fsp.rename(tmp, filePath)
  } catch (err) {
    await fsp.unlink(tmp).catch(() => undefined)
    throw err
  }
}

function cloneEntry(entry: ProviderDiscoveryCacheEntry): ProviderDiscoveryCacheEntry {
  return {
    ...entry,
    models: entry.models.map((m) => ({ ...m })),
    ...(entry.modes ? { modes: entry.modes.map((m) => ({ ...m })) } : {}),
    ...(entry.reasoningOptions
      ? { reasoningOptions: entry.reasoningOptions.map((r) => ({ ...r })) }
      : {}),
    ...(entry.reasoningByModel
      ? {
          reasoningByModel: Object.fromEntries(
            Object.entries(entry.reasoningByModel).map(([k, v]) => [
              k,
              {
                options: v.options.map((r) => ({ ...r })),
                ...(v.current !== undefined ? { current: v.current } : {}),
              },
            ])
          ),
        }
      : {}),
  }
}

export class ProviderDiscoveryCache {
  readonly filePath: string
  private entries = new Map<string, ProviderDiscoveryCacheEntry>()
  private loaded = false
  private loadPromise: Promise<void> | null = null
  private writeTail: Promise<unknown> = Promise.resolve()

  constructor(userdataDir: string) {
    this.filePath = path.join(userdataDir, 'agent', 'provider-discovery-cache.json')
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeTail.then(fn, fn)
    this.writeTail = task.then(() => undefined, () => undefined)
    return task
  }

  async load(): Promise<void> {
    if (this.loaded) return
    if (this.loadPromise) return this.loadPromise
    this.loadPromise = (async () => {
      try {
        const raw = await fsp.readFile(this.filePath, 'utf8')
        const parsed = JSON.parse(raw) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, ProviderDiscoveryCacheEntry>
          for (const [key, item] of Object.entries(rec)) {
            if (
              !item ||
              typeof item !== 'object' ||
              (item.providerKind !== 'llm' && item.providerKind !== 'acp') ||
              typeof item.providerId !== 'string' ||
              !Array.isArray(item.models)
            ) {
              continue
            }
            this.entries.set(key || makeKey(item.providerKind, item.providerId), cloneEntry(item))
          }
        }
      } catch {
        // 首次启动或损坏文件忽略，回退为空缓存
      } finally {
        this.loaded = true
      }
    })()
    return this.loadPromise
  }

  getSync(kind: 'llm' | 'acp', id: string): ProviderDiscoveryCacheEntry | null {
    const entry = this.entries.get(makeKey(kind, id))
    return entry ? cloneEntry(entry) : null
  }

  async get(kind: 'llm' | 'acp', id: string): Promise<ProviderDiscoveryCacheEntry | null> {
    await this.load()
    return this.getSync(kind, id)
  }

  private async persistUnlocked(): Promise<void> {
    const obj: Record<string, ProviderDiscoveryCacheEntry> = {}
    for (const [k, v] of this.entries.entries()) {
      obj[k] = v
    }
    await writeAtomic(this.filePath, JSON.stringify(obj, null, 2))
  }

  async set(entry: ProviderDiscoveryCacheEntry): Promise<ProviderDiscoveryCacheEntry> {
    await this.load()
    const key = makeKey(entry.providerKind, entry.providerId)
    const cloned = cloneEntry({ ...entry, updatedAt: entry.updatedAt || Date.now() })
    this.entries.set(key, cloned)
    await this.enqueue(() => this.persistUnlocked())
    return cloneEntry(cloned)
  }

  async patch(
    kind: 'llm' | 'acp',
    id: string,
    updater: (prev: ProviderDiscoveryCacheEntry | null) => ProviderDiscoveryCacheEntry | null
  ): Promise<ProviderDiscoveryCacheEntry | null> {
    await this.load()
    const key = makeKey(kind, id)
    const prev = this.entries.get(key)
    const next = updater(prev ? cloneEntry(prev) : null)
    if (!next) return null
    const cloned = cloneEntry({ ...next, updatedAt: next.updatedAt || Date.now() })
    this.entries.set(key, cloned)
    await this.enqueue(() => this.persistUnlocked())
    return cloneEntry(cloned)
  }

  async delete(kind: 'llm' | 'acp', id: string): Promise<boolean> {
    await this.load()
    const key = makeKey(kind, id)
    if (!this.entries.has(key)) return false
    this.entries.delete(key)
    await this.enqueue(() => this.persistUnlocked())
    return true
  }

  async flush(): Promise<void> {
    if (this.loadPromise) {
      await this.loadPromise.catch(() => undefined)
    }
    await this.writeTail.catch(() => undefined)
  }

  listIds(kind: 'llm' | 'acp'): string[] {
    const prefix = `${kind}:`
    const out: string[] = []
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) out.push(key.slice(prefix.length))
    }
    return out
  }

  toResponse(entry: ProviderDiscoveryCacheEntry, modelId?: string): ProviderModelsResponse {
    const cleanModel = modelId && modelId !== 'default' ? modelId.trim() : undefined
    const hasModelEntry = Boolean(
      cleanModel &&
        entry.reasoningByModel &&
        Object.prototype.hasOwnProperty.call(entry.reasoningByModel, cleanModel)
    )
    const modelReasoning = hasModelEntry ? entry.reasoningByModel![cleanModel!] : undefined
    const isExhaustiveLlmMiss =
      !hasModelEntry &&
      entry.providerKind === 'llm' &&
      Boolean(cleanModel) &&
      Boolean(entry.reasoningByModel && Object.keys(entry.reasoningByModel).length > 0)
    const reasoningOptions = hasModelEntry
      ? modelReasoning!.options
      : isExhaustiveLlmMiss
        ? undefined
        : entry.reasoningOptions
    const currentReasoning = hasModelEntry
      ? modelReasoning!.current
      : isExhaustiveLlmMiss
        ? undefined
        : entry.currentReasoning
    const clonedReasoningByModel =
      entry.reasoningByModel && Object.keys(entry.reasoningByModel).length > 0
        ? Object.fromEntries(
            Object.entries(entry.reasoningByModel).map(([k, v]) => [
              k,
              {
                options: v.options.map((r) => ({ ...r })),
                ...(v.current !== undefined ? { current: v.current } : {}),
              },
            ])
          )
        : undefined
    return {
      models: entry.models.map((m) => ({ ...m })),
      source: entry.source,
      ...(entry.currentModel !== undefined ? { currentModel: entry.currentModel } : {}),
      ...(entry.modes && entry.modes.length > 0
        ? {
            modes: entry.modes.map((m) => enrichProviderModeOption({ ...m }, entry.providerId)),
            ...(entry.currentMode !== undefined ? { currentMode: entry.currentMode } : {}),
          }
        : {}),
      ...(reasoningOptions && reasoningOptions.length > 0
        ? {
            reasoningOptions: reasoningOptions.map((r) => ({ ...r })),
            ...(currentReasoning !== undefined ? { currentReasoning } : {}),
          }
        : {}),
      ...(clonedReasoningByModel ? { reasoningByModel: clonedReasoningByModel } : {}),
      cached: true,
      updatedAt: entry.updatedAt,
    }
  }
}
