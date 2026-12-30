import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  isValidAssetRelPath,
  isValidPluginId,
  normalizeAssetRelPath,
  type DeskPluginManifest,
} from '@superagent/shared'
import { writeAtomic } from './config-patch'
import '../types'

async function writeAtomicBinary(filePath: string, data: Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  await fsp.writeFile(tmpPath, data)
  await fsp.rename(tmpPath, filePath)
}

async function readAssetsRecursive(rootDir: string, curDir = rootDir, out: Record<string, string> = {}): Promise<Record<string, string>> {
  if (!fs.existsSync(curDir)) return out
  const entries = await fsp.readdir(curDir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(curDir, entry.name)
    if (entry.isDirectory()) {
      await readAssetsRecursive(rootDir, full, out)
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full).split(path.sep).join('/')
      if (isValidAssetRelPath(rel)) {
        const buf = await fsp.readFile(full)
        out[rel] = buf.toString('base64')
      }
    }
  }
  return out
}

export interface VirtualAsset {
  data: Uint8Array | string
  mimeType: string
}

export interface ProtocolResolvedResponse {
  status: number
  headers: Record<string, string>
  body: Uint8Array
}

export interface ElectronProtocolLike {
  handle(scheme: string, handler: (request: Request) => Response | Promise<Response>): void
  unhandle?(scheme: string): void
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
}

const BASE_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' plugin:",
  "style-src 'self' 'unsafe-inline' plugin:",
  "img-src 'self' data: blob: plugin: https:",
  "font-src 'self' data: plugin:",
  "connect-src 'self' plugin: https: http://localhost:* http://127.0.0.1:*",
].join('; ')

function guessMime(filePath: string): string {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

export function buildPluginIndexHtml(pluginId: string): string {
  const escapedId = JSON.stringify(pluginId)
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${BASE_CSP}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${pluginId}</title>
  <style>
    :root {
      --desk-bg-surface: #ffffff;
      --desk-bg-surface-strong: #ffffff;
      --desk-bg-control: #f4f5f7;
      --desk-bg-hover: rgba(15, 23, 42, 0.045);
      --desk-bg-active: rgba(15, 23, 42, 0.085);
      --desk-bg-raised: #ffffff;
      --desk-scrim: rgba(15, 23, 42, 0.16);
      --desk-blur: 0px;
      --desk-radius: 12px;
      --desk-radius-sm: 7px;
      --desk-border: rgba(15, 23, 42, 0.07);
      --desk-border-active: rgba(29, 29, 31, 0.75);
      --desk-separator: rgba(15, 23, 42, 0.07);
      --desk-text-primary: #1d1d1f;
      --desk-text-secondary: rgba(60, 60, 67, 0.6);
      --desk-text-on-accent: #ffffff;
      --desk-accent: #1d1d1f;
      --desk-accent-soft: rgba(0, 0, 0, 0.07);
      --desk-danger: #ff3b30;
      --desk-danger-soft: rgba(255, 59, 48, 0.12);
      --desk-warning: #ff9f0a;
      --desk-warning-soft: rgba(255, 159, 10, 0.14);
      --desk-success: #34c759;
      --desk-success-soft: rgba(52, 199, 89, 0.14);
      --desk-shadow: 0 10px 30px rgba(15, 23, 42, 0.08), 0 2px 8px rgba(15, 23, 42, 0.04);
      --desk-font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    }
    :root[data-desk-theme='neumorph-light'] {
      --desk-surface-convex: linear-gradient(145deg, #f0f4fa 0%, #e1e7f0 100%);
      --desk-shadow-sm: 4px 4px 9px rgba(163, 177, 198, 0.55), -4px -4px 9px rgba(255, 255, 255, 0.88);
      --desk-shadow-inset: inset 6px 6px 12px rgba(163, 177, 198, 0.52), inset -6px -6px 12px rgba(255, 255, 255, 0.88);
      --desk-shadow-inset-sm: inset 3px 3px 6px rgba(163, 177, 198, 0.5), inset -3px -3px 6px rgba(255, 255, 255, 0.85);
    }
    :root[data-desk-theme='neumorph-dark'] {
      --desk-surface-convex: linear-gradient(145deg, #282d38 0%, #1f232b 100%);
      --desk-shadow-sm: 4px 4px 9px rgba(11, 13, 18, 0.68), -4px -4px 8px rgba(52, 59, 74, 0.45);
      --desk-shadow-inset: inset 6px 6px 12px rgba(11, 13, 18, 0.68), inset -5px -5px 10px rgba(52, 59, 74, 0.42);
      --desk-shadow-inset-sm: inset 3px 3px 6px rgba(11, 13, 18, 0.65), inset -3px -3px 6px rgba(52, 59, 74, 0.38);
    }
    * { box-sizing: border-box; }
    html, body, #root {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
      color: var(--desk-text-primary);
      font-family: var(--desk-font-family);
      -webkit-font-smoothing: antialiased;
      accent-color: var(--desk-accent);
    }
    button, input, textarea, select {
      font-family: inherit;
    }
    ::-webkit-scrollbar { width: 10px; height: 10px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb {
      min-height: 28px;
      min-width: 28px;
      background-color: color-mix(in srgb, var(--desk-text-primary) 22%, transparent);
      border: 2px solid transparent;
      border-radius: 999px;
      background-clip: content-box;
    }
    *:hover::-webkit-scrollbar-thumb {
      background-color: color-mix(in srgb, var(--desk-text-primary) 34%, transparent);
    }
    ::-webkit-scrollbar-thumb:hover {
      background-color: color-mix(in srgb, var(--desk-text-primary) 50%, transparent);
    }
  </style>
  <script>
    (function () {
      const pluginId = ${escapedId};
      const params = new URLSearchParams(window.location.search);
      const trialId = params.get('trialId') || undefined;

      function applyTheme(tokens) {
        if (!tokens || typeof tokens !== 'object') return;
        const root = document.documentElement;
        if (typeof tokens.presetId === 'string') {
          root.dataset.deskTheme = tokens.presetId;
        }
        for (const [k, v] of Object.entries(tokens)) {
          if (k.startsWith('--desk-') && typeof v === 'string') {
            root.style.setProperty(k, v);
          }
        }
      }

      // Only install postMessage proxy shim when Tier 2 preload did not already inject window.superagent
      if (!window.superagent) {
        let reqSeq = 0;
        const pending = new Map();
        const propsHandlers = new Set();
        const themeHandlers = new Set();
        const busHandlers = new Map();
        const dockStateHandlers = new Set();
        const triggerCommandHandlers = new Set();

        function post(msg) {
          window.parent.postMessage(Object.assign({ source: 'superagent-plugin', pluginId }, msg), '*');
        }

        function rpcCall(method, ...args) {
          const reqId = 'r-' + (++reqSeq) + '-' + Date.now();
          return new Promise((resolve, reject) => {
            pending.set(reqId, { resolve, reject });
            post({ type: 'rpc:call', reqId, method, args });
            setTimeout(() => {
              if (pending.has(reqId)) {
                pending.delete(reqId);
                reject(new Error('RPC timeout: ' + method));
              }
            }, 30000);
          });
        }

        window.addEventListener('message', (event) => {
          const data = event.data;
          if (!data || data.source !== 'superagent-host') return;
          if (data.type === 'rpc:reply') {
            const p = pending.get(data.reqId);
            if (!p) return;
            pending.delete(data.reqId);
            if (data.ok) p.resolve(data.result);
            else p.reject(new Error(data.error || 'RPC error'));
          } else if (data.type === 'props:update') {
            for (const h of propsHandlers) { try { h(data.props || {}); } catch {} }
          } else if (data.type === 'theme:update') {
            applyTheme(data.tokens);
            for (const h of themeHandlers) { try { h(data.tokens || {}); } catch {} }
          } else if (data.type === 'bus:event') {
            const set = busHandlers.get(data.topic);
            if (set) {
              for (const h of set) { try { h(data.payload); } catch {} }
            }
          } else if (data.type === 'dock:state') {
            for (const h of dockStateHandlers) { try { h(data.state); } catch {} }
          } else if (data.type === 'trigger:command') {
            for (const h of triggerCommandHandlers) { try { h(data.command); } catch {} }
          }
        });

        window.superagent = {
          pluginId,
          call: rpcCall,
          storage: {
            get: (k) => rpcCall('storage.get', k),
            set: (k, v) => rpcCall('storage.set', k, v),
            remove: (k) => rpcCall('storage.remove', k),
            list: () => rpcCall('storage.list'),
          },
          fs: {
            read: (p) => rpcCall('fs.read', p),
            write: (p, c) => rpcCall('fs.write', p, c),
            list: (d) => rpcCall('fs.list', d),
          },
          clipboard: {
            readText: () => rpcCall('clipboard.readText'),
            writeText: (t) => rpcCall('clipboard.writeText', t),
          },
          shell: {
            openExternal: (u) => rpcCall('shell.openExternal', u),
            launchApp: (t) => rpcCall('shell.launchApp', t),
          },
          os: {
            listWindows: () => rpcCall('os.listWindows'),
            focusWindow: (h) => rpcCall('os.focusWindow', h),
          },
          llm: {
            chat: (messages, options) => rpcCall('llm.chat', messages, options),
          },
          bus: {
            publish: (topic, payload) => rpcCall('bus.publish', topic, payload),
            subscribe: (topic, handler) => {
              let set = busHandlers.get(topic);
              if (!set) {
                set = new Set();
                busHandlers.set(topic, set);
                post({ type: 'bus:subscribe', topic });
              }
              set.add(handler);
              return () => {
                set.delete(handler);
                if (set.size === 0) {
                  busHandlers.delete(topic);
                  post({ type: 'bus:unsubscribe', topic });
                }
              };
            },
          },
          dock: {
            getState: () => rpcCall('dock.getState'),
            setPinned: (pinned) => rpcCall('dock.setPinned', pinned),
            collapse: (forceUnpin) => rpcCall('dock.collapse', forceUnpin),
            setAutoHidePaused: (paused) => rpcCall('dock.setAutoHidePaused', paused),
            onStateChange: (h) => { dockStateHandlers.add(h); return () => dockStateHandlers.delete(h); },
          },
          router: {
            emitTrigger: (payload) => rpcCall('router.emitTrigger', payload),
            reportTriggerProgress: (triggerId, snapshot) =>
              rpcCall('router.reportTriggerProgress', triggerId, snapshot).catch((err) => ({
                ok: false,
                error: (err && err.message) || String(err || 'reportTriggerProgress failed'),
              })),
            replyTriggerCommand: (reqId, result) => rpcCall('router.replyTriggerCommand', reqId, result),
            onTriggerCommand: (h) => { triggerCommandHandlers.add(h); return () => triggerCommandHandlers.delete(h); },
            listTriggers: () => rpcCall('router.listTriggers'),
            getStatus: () => rpcCall('router.getStatus'),
          },
          __notifyMounted: () => post({ type: 'plugin:mounted', trialId }),
          __reportError: (err) => post({
            type: 'plugin:error',
            trialId,
            message: String((err && err.message) || err || 'Unknown plugin error'),
            stack: err && err.stack ? String(err.stack) : undefined,
            phase: (err && err.phase) || 'runtime',
          }),
          __onPropsChange: (h) => { propsHandlers.add(h); return () => propsHandlers.delete(h); },
          __onThemeChange: (h) => { themeHandlers.add(h); return () => themeHandlers.delete(h); },
        };
      }

      window.addEventListener('error', (event) => {
        const msg = event.message || (event.error && event.error.message) || 'Script error';
        const stack = event.error && event.error.stack ? String(event.error.stack) : (event.filename + ':' + event.lineno + ':' + event.colno);
        window.superagent.__reportError({ message: msg, stack, phase: 'window.onerror' });
      });

      window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason;
        window.superagent.__reportError({
          message: reason && reason.message ? String(reason.message) : String(reason || 'Unhandled promise rejection'),
          stack: reason && reason.stack ? String(reason.stack) : undefined,
          phase: 'unhandledrejection',
        });
      });

      // 自动上报输入控件聚焦状态，供 edge-dock 宿主在打字期间暂停自动收起；
      // 路由查看器 L2 详情视图（?routerDetailView=...）跳过上报，避免串扰顶部下拉抽屉焦点锁。
      const isRouterDetailView = /(?:^|[?&])routerDetailView=/.test(String(window.location && window.location.search || ''));
      let lastInputFocused = false;
      function isTextInputElement(el) {
        if (!el || typeof el !== 'object') return false;
        if (el.isContentEditable) return true;
        const tag = String(el.tagName || '').toUpperCase();
        if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
        if (tag === 'INPUT') {
          const t = String(el.type || 'text').toLowerCase();
          return t !== 'button' && t !== 'checkbox' && t !== 'radio' && t !== 'submit' && t !== 'reset' && t !== 'range' && t !== 'color' && t !== 'file';
        }
        return false;
      }
      function reportInputFocus(focused) {
        if (isRouterDetailView) return;
        if (focused === lastInputFocused) return;
        lastInputFocused = focused;
        try {
          if (window.superagent && typeof window.superagent.call === 'function') {
            window.superagent.call('dock.setInputFocused', focused).catch(() => {});
          }
        } catch {}
      }
      function syncInputFocus() {
        reportInputFocus(document.hasFocus() && isTextInputElement(document.activeElement));
      }
      document.addEventListener('focusin', syncInputFocus, true);
      document.addEventListener('focusout', () => setTimeout(syncInputFocus, 0), true);
      window.addEventListener('focus', () => setTimeout(syncInputFocus, 0));
      window.addEventListener('blur', () => reportInputFocus(false));
    })();
  </script>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="plugin://${pluginId}/bundle.js"></script>
</body>
</html>`
}

/**
 * 以内存优先、磁盘兜底的方式提供 `plugin://<plugin-id>/<path>` 资源服务。
 * 始终返回 `Access-Control-Allow-Origin: *`（不透明源 `sandbox="allow-scripts"` 的 ES 模块必需），
 * 并注入严格的 Content-Security-Policy 响应头。
 */
export class PluginProtocolService extends Service {
  static readonly provide = 'protocol'
  static readonly inject = ['hostDeps', 'configPatch']

  private readonly ownerCtx: Context
  private readonly virtualAssets = new Map<string, Map<string, VirtualAsset>>()
  private readonly sharedRuntimeCache = new Map<string, { body: Uint8Array; mimeType: string }>()
  private readonly sharedRuntimeDir: string
  private readonly dynamicPluginsDir: string
  private readonly encoder = new TextEncoder()

  constructor(ctx: Context, electronProtocol?: ElectronProtocolLike) {
    super(ctx, 'protocol')
    this.ownerCtx = ctx
    this.sharedRuntimeDir = ctx.hostDeps.sharedRuntimeDir
    this.dynamicPluginsDir = ctx.configPatch.dynamicPluginsDir

    if (electronProtocol) {
      electronProtocol.handle('plugin', async (request) => {
        const resolved = await this.resolveRequest(request.url)
        const zeroCopyBuf = Buffer.from(
          resolved.body.buffer,
          resolved.body.byteOffset,
          resolved.body.byteLength
        )
        return new Response(zeroCopyBuf, {
          status: resolved.status,
          headers: resolved.headers,
        })
      })
      ctx.effect(() => () => {
        electronProtocol.unhandle?.('plugin')
        this.sharedRuntimeCache.clear()
      }, 'protocol:plugin-handle')
    }
  }

  private makeHeaders(mimeType: string, immutable = false): Record<string, string> {
    return {
      'Content-Type': mimeType,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': '*',
      'Content-Security-Policy': BASE_CSP,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
    }
  }

  private toBytes(data: Uint8Array | string): Uint8Array {
    return typeof data === 'string' ? this.encoder.encode(data) : data
  }

  setVirtualAsset(pluginId: string, fileName: string, asset: VirtualAsset): void {
    let bucket = this.virtualAssets.get(pluginId)
    if (!bucket) {
      bucket = new Map()
      this.virtualAssets.set(pluginId, bucket)
    }
    bucket.set(fileName.replace(/^\/+/, ''), asset)
  }

  setVirtualPlugin(
    pluginId: string,
    assets: {
      manifest?: DeskPluginManifest
      bundleJs: string
      indexHtml?: string
      sourceTsx?: string
      assets?: Record<string, string>
    }
  ): void {
    if (!isValidPluginId(pluginId)) throw new Error(`Invalid pluginId: ${pluginId}`)
    this.virtualAssets.delete(pluginId)
    this.setVirtualAsset(pluginId, 'bundle.js', {
      data: assets.bundleJs,
      mimeType: 'application/javascript; charset=utf-8',
    })
    this.setVirtualAsset(pluginId, 'index.html', {
      data: assets.indexHtml ?? buildPluginIndexHtml(pluginId),
      mimeType: 'text/html; charset=utf-8',
    })
    if (assets.manifest) {
      this.setVirtualAsset(pluginId, 'manifest.json', {
        data: JSON.stringify(assets.manifest, null, 2),
        mimeType: 'application/json; charset=utf-8',
      })
    }
    if (assets.sourceTsx) {
      this.setVirtualAsset(pluginId, 'source.tsx', {
        data: assets.sourceTsx,
        mimeType: 'text/plain; charset=utf-8',
      })
    }
    if (assets.assets) {
      const seenAssets = new Set<string>()
      for (const [rawKey, b64] of Object.entries(assets.assets)) {
        const normKey = normalizeAssetRelPath(rawKey)
        if (!isValidAssetRelPath(normKey)) {
          throw new Error(`Invalid plugin asset path: ${rawKey}`)
        }
        if (seenAssets.has(normKey)) {
          throw new Error(`Duplicate normalized plugin asset path: ${normKey}`)
        }
        seenAssets.add(normKey)
        const bytes = Buffer.from(b64, 'base64')
        this.setVirtualAsset(pluginId, `assets/${normKey}`, {
          data: new Uint8Array(bytes),
          mimeType: guessMime(normKey),
        })
      }
    }
  }

  clearVirtualPlugin(pluginId: string): void {
    this.virtualAssets.delete(pluginId)
  }

  hasVirtualPlugin(pluginId: string): boolean {
    return this.virtualAssets.has(pluginId)
  }

  async commitPluginToDisk(
    pluginId: string,
    payload: {
      manifest: DeskPluginManifest
      sourceTsx: string
      bundleJs: string
      hostJs?: string
      hostCjs?: string
      assets?: Record<string, string>
    }
  ): Promise<string> {
    if (!isValidPluginId(pluginId)) throw new Error(`Invalid pluginId: ${pluginId}`)
    await fsp.mkdir(this.dynamicPluginsDir, { recursive: true })
    const pluginDir = path.join(this.dynamicPluginsDir, pluginId)
    const stamp = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`
    const stagingDir = path.join(this.dynamicPluginsDir, `.staging-${pluginId}-${stamp}`)
    const backupDir = path.join(this.dynamicPluginsDir, `.prev-${pluginId}-${stamp}`)

    try {
      await fsp.mkdir(stagingDir, { recursive: true })
      await writeAtomic(path.join(stagingDir, 'manifest.json'), JSON.stringify(payload.manifest, null, 2))
      if (payload.sourceTsx) {
        await writeAtomic(path.join(stagingDir, 'source.tsx'), payload.sourceTsx)
      }
      await writeAtomic(path.join(stagingDir, 'bundle.js'), payload.bundleJs)
      if (payload.hostJs) {
        await writeAtomic(path.join(stagingDir, 'host.js'), payload.hostJs)
      }
      if (payload.hostCjs) {
        await writeAtomic(path.join(stagingDir, 'host.cjs'), payload.hostCjs)
      }
      if (payload.assets) {
        const assetsRoot = path.resolve(stagingDir, 'assets')
        const seenAssets = new Set<string>()
        for (const [rawKey, b64] of Object.entries(payload.assets)) {
          const normKey = normalizeAssetRelPath(rawKey)
          if (!isValidAssetRelPath(normKey)) {
            throw new Error(`Invalid plugin asset path: ${rawKey}`)
          }
          if (seenAssets.has(normKey)) {
            throw new Error(`Duplicate normalized plugin asset path: ${normKey}`)
          }
          seenAssets.add(normKey)
          const target = path.resolve(assetsRoot, normKey)
          if (!target.startsWith(assetsRoot + path.sep)) {
            throw new Error(`Asset path escapes staging directory: ${rawKey}`)
          }
          await writeAtomicBinary(target, Buffer.from(b64, 'base64'))
        }
      }

      const hadExisting = fs.existsSync(pluginDir)
      if (hadExisting) {
        await fsp.rename(pluginDir, backupDir)
      }
      try {
        await fsp.rename(stagingDir, pluginDir)
      } catch (err) {
        if (hadExisting && fs.existsSync(backupDir)) {
          await fsp.rename(backupDir, pluginDir).catch(() => undefined)
        }
        throw err
      }
      if (hadExisting && fs.existsSync(backupDir)) {
        await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch (err) {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }

    // 同步保持虚拟内存副本一致
    this.setVirtualPlugin(pluginId, {
      manifest: payload.manifest,
      bundleJs: payload.bundleJs,
      sourceTsx: payload.sourceTsx,
      assets: payload.assets,
    })
    return pluginDir
  }

  async loadDiskPlugin(pluginId: string): Promise<{
    manifest: DeskPluginManifest
    sourceTsx: string
    bundleJs: string
    hostJs?: string
    hostCjs?: string
    assets?: Record<string, string>
  } | null> {
    if (!isValidPluginId(pluginId)) return null
    const pluginDir = path.join(this.dynamicPluginsDir, pluginId)
    const manifestPath = path.join(pluginDir, 'manifest.json')
    if (!fs.existsSync(manifestPath)) return null
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8')) as DeskPluginManifest
    const sourceTsx = fs.existsSync(path.join(pluginDir, 'source.tsx'))
      ? await fsp.readFile(path.join(pluginDir, 'source.tsx'), 'utf8')
      : ''
    const bundleJs = fs.existsSync(path.join(pluginDir, 'bundle.js'))
      ? await fsp.readFile(path.join(pluginDir, 'bundle.js'), 'utf8')
      : ''
    const hostJs = fs.existsSync(path.join(pluginDir, 'host.js'))
      ? await fsp.readFile(path.join(pluginDir, 'host.js'), 'utf8')
      : undefined
    const hostCjs = fs.existsSync(path.join(pluginDir, 'host.cjs'))
      ? await fsp.readFile(path.join(pluginDir, 'host.cjs'), 'utf8')
      : undefined
    const assetsDir = path.join(pluginDir, 'assets')
    const assetsMap = fs.existsSync(assetsDir) ? await readAssetsRecursive(assetsDir) : {}
    const assets = Object.keys(assetsMap).length > 0 ? assetsMap : undefined
    return { manifest, sourceTsx, bundleJs, hostJs, hostCjs, assets }
  }

  async resolveRequest(urlStr: string): Promise<ProtocolResolvedResponse> {
    // 在 WHATWG URL 规范化之前，对原始字符串预检查编码或字面量路径穿越
    const lowerRaw = urlStr.toLowerCase()
    if (lowerRaw.includes('\0') || lowerRaw.includes('%00') || lowerRaw.includes('%2e%2e') || lowerRaw.includes('%5c') || /\/\.\.(?:\/|$|\?|#)/.test(lowerRaw) || lowerRaw.includes('\\')) {
      return {
        status: 403,
        headers: this.makeHeaders('text/plain; charset=utf-8'),
        body: this.toBytes('Forbidden path traversal'),
      }
    }

    let parsed: URL
    try {
      parsed = new URL(urlStr)
    } catch {
      return {
        status: 400,
        headers: this.makeHeaders('text/plain; charset=utf-8'),
        body: this.toBytes('Invalid plugin URL'),
      }
    }

    if (parsed.protocol !== 'plugin:') {
      return {
        status: 400,
        headers: this.makeHeaders('text/plain; charset=utf-8'),
        body: this.toBytes('Unsupported protocol'),
      }
    }

    const host = parsed.hostname
    const decodedPath = decodeURIComponent(parsed.pathname || '/index.html').replace(/^\/+/, '')
    const relPath = decodedPath === '' ? 'index.html' : decodedPath

    // 严格拒绝路径穿越与空字节
    if (relPath.includes('\0') || relPath.split('/').some((seg) => seg === '..' || seg === '.') || relPath.includes('\\')) {
      return {
        status: 403,
        headers: this.makeHeaders('text/plain; charset=utf-8'),
        body: this.toBytes('Forbidden path traversal'),
      }
    }

    const hasVersionNonce = parsed.searchParams.has('v') && parsed.searchParams.get('v') !== ''

    // 1) 共享运行时模块（plugin://shared-runtime/*）：内存常驻缓存 + immutable 头以启用 V8 字节码缓存
    if (host === 'shared-runtime') {
      const cached = this.sharedRuntimeCache.get(relPath)
      if (cached) {
        return {
          status: 200,
          headers: this.makeHeaders(cached.mimeType, true),
          body: cached.body,
        }
      }
      const root = path.resolve(this.sharedRuntimeDir)
      const target = path.resolve(root, relPath)
      if (!target.startsWith(root + path.sep)) {
        return {
          status: 403,
          headers: this.makeHeaders('text/plain; charset=utf-8'),
          body: this.toBytes('Forbidden'),
        }
      }
      try {
        const st = await fsp.stat(target)
        if (st.isFile()) {
          const bytes = await fsp.readFile(target)
          const body = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          const mimeType = guessMime(target)
          this.sharedRuntimeCache.set(relPath, { body, mimeType })
          return {
            status: 200,
            headers: this.makeHeaders(mimeType, true),
            body,
          }
        }
      } catch {
        // 文件不存在则向下走 404
      }
      return {
        status: 404,
        headers: this.makeHeaders('text/plain; charset=utf-8'),
        body: this.toBytes(`Shared runtime asset not found: ${relPath}`),
      }
    }

    if (!isValidPluginId(host)) {
      return {
        status: 400,
        headers: this.makeHeaders('text/plain; charset=utf-8'),
        body: this.toBytes(`Invalid plugin host: ${host}`),
      }
    }

    // 2) 内存优先查找（带 ?v= 版本号的资源启用 immutable 缓存）
    const virtualBucket = this.virtualAssets.get(host)
    if (virtualBucket?.has(relPath)) {
      const asset = virtualBucket.get(relPath)!
      const body = this.toBytes(asset.data)
      if (typeof asset.data === 'string') {
        asset.data = body
      }
      return {
        status: 200,
        headers: this.makeHeaders(asset.mimeType, hasVersionNonce),
        body,
      }
    }

    // 3) 磁盘兜底：在 userdata/dynamic-plugins/<host>/ 目录内查找
    const pluginRoot = path.resolve(this.dynamicPluginsDir, host)
    const diskTarget = path.resolve(pluginRoot, relPath)
    if (!diskTarget.startsWith(pluginRoot + path.sep)) {
      return {
        status: 403,
        headers: this.makeHeaders('text/plain; charset=utf-8'),
        body: this.toBytes('Forbidden'),
      }
    }
    try {
      const st = await fsp.stat(diskTarget)
      if (st.isFile()) {
        const bytes = await fsp.readFile(diskTarget)
        return {
          status: 200,
          headers: this.makeHeaders(guessMime(diskTarget), hasVersionNonce),
          body: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        }
      }
    } catch {
      // 文件不存在则尝试 index.html 兜底
    }

    // 当插件存在于磁盘（含有 bundle.js）时，动态生成 index.html 兜底
    if (relPath === 'index.html' && fs.existsSync(path.join(pluginRoot, 'bundle.js'))) {
      return {
        status: 200,
        headers: this.makeHeaders('text/html; charset=utf-8'),
        body: this.toBytes(buildPluginIndexHtml(host)),
      }
    }

    return {
      status: 404,
      headers: this.makeHeaders('text/plain; charset=utf-8'),
      body: this.toBytes(`Not found: plugin://${host}/${relPath}`),
    }
  }
}
