import { Service, type Context } from '@deepseek-ai/cordis'
import {
  THEME_PRESETS,
  findFreeRect,
  type DesktopInspectSnapshot,
  type PluginRect,
} from '@superagent/shared'
import '../types'

export const PLUGIN_SDK_DTS = `
// Available bare module imports inside dynamic plugin source.tsx:
// - import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
// - import { Copy, Check, Trash2, Sparkles, Clock, Play, Pause, RotateCcw, Plus, X, Settings } from 'lucide-react'
// Forbidden: node:*, fs, path, child_process, electron, relative imports (./foo).

interface SuperagentWidgetProps<P = Record<string, any>> {
  props: P;           // Values declared in manifest.propsSchema, live-updated by Inspector
  sdk: SuperagentSDK; // Permission-checked host API bridge
  theme: Record<string, string>; // Active CSS Design Tokens
}

interface SuperagentSDK {
  pluginId: string;
  storage: {
    get(key: string): Promise<any>;
    set(key: string, value: any): Promise<void>;
    remove(key: string): Promise<void>;
    list(): Promise<string[]>;
  };
  fs: {
    read(relPath: string): Promise<string>;
    write(relPath: string, content: string): Promise<void>;
    list(relDir?: string): Promise<string[]>;
  };
  clipboard: {
    readText(): Promise<string>;
    writeText(text: string): Promise<void>;
  };
  shell: {
    openExternal(url: string): Promise<boolean>;
    launchApp(target: string): Promise<boolean>;
  };
  os: {
    listWindows(): Promise<Array<{ hwnd: string; title: string; bounds: { x: number; y: number; w: number; h: number } }>>;
    focusWindow(hwnd: string): Promise<boolean>;
  };
  llm: {
    chat(messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>): Promise<string>;
  };
  bus: {
    publish(topic: string, payload?: any): Promise<void>;
    subscribe(topic: string, handler: (payload: any) => void): () => void;
  };
  dock?: {
    getState(): Promise<any>;
    setPinned(pinned: boolean): Promise<boolean>;
    collapse(forceUnpin?: boolean): Promise<boolean>;
    setAutoHidePaused(paused: boolean): Promise<boolean>;
    onStateChange?(handler: (state: any) => void): () => void;
  };
}

// Active CSS Custom Properties (always use these for automatic theme switching):
// var(--desk-bg-surface), var(--desk-bg-surface-strong), var(--desk-blur),
// var(--desk-radius), var(--desk-border), var(--desk-border-active),
// var(--desk-text-primary), var(--desk-text-secondary), var(--desk-accent),
// var(--desk-accent-soft), var(--desk-shadow), var(--desk-font-family)

// Component MUST be default-exported:
// export default function MyWidget({ props, sdk, theme }: SuperagentWidgetProps) { ... }
`.trim()

/**
 * 运行时自省服务（`desktop_inspect`）。
 * 收集实时的 Cordis 服务、RPC 方法、事件总线主题、CSS Token、
 * 已安装插件以及空闲画布坐标，供 AI 生成插件使用。
 */
export class InspectHostService extends Service {
  static readonly provide = 'inspectHost'
  static readonly inject = ['gateway', 'sandboxHost', 'hostDeps']

  private readonly ownerCtx: Context

  constructor(ctx: Context) {
    super(ctx, 'inspectHost')
    this.ownerCtx = ctx

    ctx.gateway.expose(
      'inspect.snapshot',
      (opts?: { viewport?: { w: number; h: number }; occupiedRects?: Array<{ id: string; rect: PluginRect }> }) =>
        this.getSnapshot(opts),
      { description: 'Return runtime introspection snapshot for AI plugin creation' }
    )
  }

  getSnapshot(opts?: {
    viewport?: { w: number; h: number }
    occupiedRects?: Array<{ id: string; rect: PluginRect }>
  }): DesktopInspectSnapshot {
    const reflectProps = this.ownerCtx.reflect.props
    const hostServices = Object.keys(reflectProps)
      .filter((k) => reflectProps[k]?.type === 'service')
      .sort()

    const themeTokens = this.ownerCtx.hostDeps.getCurrentTheme?.() ?? THEME_PRESETS['neumorph-light']
    const occupiedRects =
      opts?.occupiedRects ?? this.ownerCtx.hostDeps.getOccupiedRects?.() ?? []
    const viewport = opts?.viewport ?? { w: 1280, h: 800 }
    const suggestedFreeRect = findFreeRect(
      occupiedRects.map((o) => o.rect),
      340,
      260,
      viewport,
      68,
      16,
      24
    )

    const llm = this.ownerCtx.get('llm')
    const activeLlm = llm?.getActiveProvider() ?? {
      id: 'mock-demo',
      provider: 'mock-demo' as const,
      model: 'superagent-demo-v1',
    }

    return {
      ts: Date.now(),
      hostServices,
      rpcMethods: this.ownerCtx.gateway.listMethods(),
      busTopics: this.ownerCtx.gateway.listTopics(),
      themeTokens,
      occupiedRects,
      suggestedFreeRect,
      installedPlugins: this.ownerCtx.sandboxHost.listPlugins().map((p) => ({
        id: p.manifest.id,
        name: p.manifest.name,
        tier: p.manifest.tier,
        status: p.status,
        permissions: p.manifest.permissions,
      })),
      sdkDts: PLUGIN_SDK_DTS,
      llmProvider: {
        id: activeLlm.id,
        provider: activeLlm.provider,
        model: activeLlm.model,
      },
    }
  }
}
