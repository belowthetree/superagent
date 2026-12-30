import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import type * as EsbuildTypes from 'esbuild'
import { isInsideAsarArchivePath, rewriteAsarToUnpackedPath } from './asar-path'
import '../types'

const hostRequire = createRequire(
  typeof __filename === 'string' && __filename ? __filename : import.meta.url
)

export interface ResolveEsbuildBinaryOptions {
  platform?: NodeJS.Platform
  arch?: string
  env?: NodeJS.ProcessEnv
  resolveEsbuildEntry?: () => string
  createRequireFn?: (filename: string) => NodeRequire
  existsSyncFn?: (filePath: string) => boolean
}

export function resolveEsbuildBinaryPath(options: ResolveEsbuildBinaryOptions = {}): string | null {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const resolveEntry = options.resolveEsbuildEntry ?? (() => hostRequire.resolve('esbuild'))
  const makeRequire = options.createRequireFn ?? createRequire
  const existsSyncFn = options.existsSyncFn ?? fs.existsSync

  try {
    const esbuildEntry = resolveEntry()
    const esbuildRequire = makeRequire(esbuildEntry)
    const pkg = `@esbuild/${platform}-${arch}`
    const subpath = platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'
    let rawBinPath: string
    try {
      rawBinPath = esbuildRequire.resolve(`${pkg}/${subpath}`)
    } catch {
      rawBinPath = path.join(
        path.dirname(esbuildEntry),
        `downloaded-${pkg.replace('/', '-')}-${path.posix.basename(subpath)}`
      )
    }
    const candidate = rewriteAsarToUnpackedPath(rawBinPath)
    if (!isInsideAsarArchivePath(candidate) && existsSyncFn(candidate)) {
      return candidate
    }
  } catch {
    // 忽略平台二进制探测异常，交由 esbuild 自身回退处理
  }
  return null
}

export function ensureEsbuildBinaryPath(options: ResolveEsbuildBinaryOptions = {}): string | null {
  const env = options.env ?? process.env
  if (env.ESBUILD_BINARY_PATH) {
    return env.ESBUILD_BINARY_PATH
  }
  const resolved = resolveEsbuildBinaryPath(options)
  if (resolved) {
    env.ESBUILD_BINARY_PATH = resolved
    return resolved
  }
  return null
}

let cachedEsbuild: typeof EsbuildTypes | null = null

function getEsbuild(): typeof EsbuildTypes {
  if (!cachedEsbuild) {
    ensureEsbuildBinaryPath()
    cachedEsbuild = hostRequire('esbuild') as typeof EsbuildTypes
  }
  return cachedEsbuild
}

ensureEsbuildBinaryPath()

export interface CompileDiagnostic {
  message: string
  line?: number
  column?: number
  lineText?: string
}

export interface CompileResult {
  ok: boolean
  code?: string
  durationMs: number
  errors: CompileDiagnostic[]
}

const SHARED_RUNTIME_MAP: Record<string, string> = {
  react: 'plugin://shared-runtime/react.js',
  'react/jsx-runtime': 'plugin://shared-runtime/react-jsx-runtime.js',
  'react/jsx-dev-runtime': 'plugin://shared-runtime/react-jsx-runtime.js',
  'react-dom/client': 'plugin://shared-runtime/react-dom-client.js',
  'lucide-react': 'plugin://shared-runtime/lucide-react.js',
}

const FORBIDDEN_MODULES = new Set([
  'fs',
  'node:fs',
  'path',
  'node:path',
  'child_process',
  'node:child_process',
  'os',
  'node:os',
  'net',
  'node:net',
  'http',
  'node:http',
  'https',
  'node:https',
  'electron',
  'koffi',
  'vm',
  'node:vm',
  'worker_threads',
  'node:worker_threads',
])

function makeVirtualEntrySource(pluginId: string): string {
  return `
import React from 'react';
import { createRoot } from 'react-dom/client';
import * as UserModule from 'virtual:user-plugin';

const UserComponent = UserModule.default || UserModule.Widget || UserModule.App;

class PluginErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: '', stack: '' };
  }
  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      message: (error && error.message) || String(error),
      stack: (error && error.stack) || '',
    };
  }
  componentDidCatch(error, info) {
    const bridge = window.superagent;
    if (bridge && typeof bridge.__reportError === 'function') {
      bridge.__reportError({
        message: (error && error.message) || String(error),
        stack: [error && error.stack, info && info.componentStack].filter(Boolean).join('\\n'),
        phase: 'react-error-boundary',
      });
    }
  }
  render() {
    if (this.state.hasError) {
      return React.createElement(
        'div',
        {
          style: {
            width: '100%',
            height: '100%',
            padding: '16px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            justifyContent: 'center',
            color: 'var(--desk-danger)',
            background: 'var(--desk-danger-soft)',
            fontSize: 'var(--desk-fs-sm)',
            lineHeight: 1.5,
          },
        },
        React.createElement(
          'strong',
          { style: { fontSize: 'var(--desk-fs-base)', color: 'var(--desk-danger)' } },
          '插件渲染异常'
        ),
        React.createElement('div', { style: { opacity: 0.9, wordBreak: 'break-word' } }, this.state.message)
      );
    }
    return this.props.children;
  }
}

function SuperagentHostWrapper() {
  const sdk = window.superagent;
  const [props, setProps] = React.useState({});
  const [theme, setTheme] = React.useState({});

  React.useEffect(() => {
    const unsubProps = sdk && sdk.__onPropsChange ? sdk.__onPropsChange((next) => setProps(next || {})) : () => {};
    const unsubTheme = sdk && sdk.__onThemeChange ? sdk.__onThemeChange((next) => setTheme(next || {})) : () => {};
    if (sdk && typeof sdk.__notifyMounted === 'function') {
      // Wait a microtask / frame so synchronous child errors bubble first
      requestAnimationFrame(() => {
        try {
          sdk.__notifyMounted();
        } catch {}
      });
    }
    return () => {
      unsubProps();
      unsubTheme();
    };
  }, []);

  if (typeof UserComponent !== 'function') {
    throw new Error('插件 ${pluginId} 必须导出一个默认 React 函数组件 (export default function ...)');
  }

  return React.createElement(UserComponent, { props, sdk, theme });
}

const rootEl = document.getElementById('root');
if (!rootEl) {
  window.superagent?.__reportError?.({ message: 'Missing #root element', phase: 'mount' });
} else {
  const root = createRoot(rootEl);
  root.render(
    React.createElement(
      PluginErrorBoundary,
      null,
      React.createElement(SuperagentHostWrapper, null)
    )
  );
}
`
}

/**
 * 面向 AI 动态生成插件的内存级 `esbuild` JIT 编译器。
 * 直接从字符串将 TSX/TS 编译为 ESM bundle（耗时约 20-100ms），
 * 将 React / Lucide 导入重写为 `plugin://shared-runtime/*.js`，
 * 并拒绝被禁止的宿主/Node 导入。
 */
const JIT_CACHE_SCHEMA_VERSION = 'v1'
const JIT_MEM_CACHE_MAX = 128

export class JitCompilerService extends Service {
  static readonly provide = 'jitCompiler'

  private readonly ownerCtx: Context
  private readonly memCache = new Map<string, string>()

  constructor(ctx: Context) {
    super(ctx, 'jitCompiler')
    this.ownerCtx = ctx
  }

  private rememberMemCache(key: string, code: string): void {
    if (this.memCache.has(key)) {
      this.memCache.delete(key)
    } else if (this.memCache.size >= JIT_MEM_CACHE_MAX) {
      const oldest = this.memCache.keys().next().value
      if (oldest !== undefined) this.memCache.delete(oldest)
    }
    this.memCache.set(key, code)
  }

  private resolveDiskCacheFile(hash: string): string | null {
    const userdataDir = this.ownerCtx.get('hostDeps')?.userdataDir
    if (!userdataDir) return null
    return path.join(userdataDir, '.jit-cache', `${hash}.js`)
  }

  async compilePlugin(pluginId: string, sourceTsx: string): Promise<CompileResult> {
    const start = performance.now()
    // 预扫描导入语句，使用无灾难性回溯的线性正则拒绝禁用模块
    const importMatches = [
      ...sourceTsx.matchAll(/\b(?:import|export)\s+(?:[^'"`;]*?\bfrom\s+)?['"]([^'"]+)['"]/g),
      ...sourceTsx.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ]
    for (const m of importMatches) {
      const spec = m[1]
      if (FORBIDDEN_MODULES.has(spec) || spec.startsWith('node:')) {
        return {
          ok: false,
          durationMs: Math.round(performance.now() - start),
          errors: [
            {
              message: `禁止在前端插件中导入宿主/Node 模块 "${spec}"。请改用 props.sdk (window.superagent) 提供的受控能力。`,
            },
          ],
        }
      }
    }

    const cacheKey = crypto
      .createHash('sha256')
      .update(`${JIT_CACHE_SCHEMA_VERSION}\0${pluginId}\0`)
      .update(sourceTsx)
      .digest('hex')

    const memHit = this.memCache.get(cacheKey)
    if (memHit !== undefined) {
      this.rememberMemCache(cacheKey, memHit)
      return {
        ok: true,
        code: memHit,
        durationMs: Math.round(performance.now() - start),
        errors: [],
      }
    }

    const diskCacheFile = this.resolveDiskCacheFile(cacheKey)
    if (diskCacheFile) {
      try {
        const diskHit = await fsp.readFile(diskCacheFile, 'utf8')
        if (diskHit.length > 0) {
          this.rememberMemCache(cacheKey, diskHit)
          return {
            ok: true,
            code: diskHit,
            durationMs: Math.round(performance.now() - start),
            errors: [],
          }
        }
      } catch {
        // 磁盘缓存未命中，继续执行 esbuild 编译
      }
    }

    const virtualPlugin: EsbuildTypes.Plugin = {
      name: 'superagent-virtual-plugin',
      setup(build) {
        build.onResolve({ filter: /^virtual:entry$/ }, () => ({
          path: 'virtual:entry',
          namespace: 'sa-virtual',
        }))
        build.onResolve({ filter: /^virtual:user-plugin$/ }, () => ({
          path: `${pluginId}.tsx`,
          namespace: 'sa-user',
        }))
        build.onResolve({ filter: /.*/ }, (args) => {
          if (args.path.startsWith('plugin://')) {
            return { path: args.path, external: true }
          }
          if (Object.prototype.hasOwnProperty.call(SHARED_RUNTIME_MAP, args.path)) {
            return { path: SHARED_RUNTIME_MAP[args.path], external: true }
          }
          if (FORBIDDEN_MODULES.has(args.path) || args.path.startsWith('node:')) {
            return {
              errors: [
                {
                  text: `禁止在前端插件中导入宿主/Node 模块 "${args.path}"。请改用 props.sdk (window.superagent) 提供的受控能力。`,
                },
              ],
            }
          }
          if (args.path.startsWith('./') || args.path.startsWith('../') || args.path.startsWith('/')) {
            return {
              errors: [
                {
                  text: `动态单文件插件不支持相对路径导入 "${args.path}"。请将组件与工具函数内联写在单文件 source.tsx 中。`,
                },
              ],
            }
          }
          return {
            errors: [
              {
                text: `不支持的外部依赖 "${args.path}"。可用依赖仅包括: react, react-dom/client, lucide-react。`,
              },
            ],
          }
        })
        build.onLoad({ filter: /.*/, namespace: 'sa-virtual' }, () => ({
          contents: makeVirtualEntrySource(pluginId),
          loader: 'js',
        }))
        build.onLoad({ filter: /.*/, namespace: 'sa-user' }, () => ({
          contents: sourceTsx,
          loader: 'tsx',
        }))
      },
    }

    try {
      const result = await getEsbuild().build({
        entryPoints: ['virtual:entry'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        jsx: 'automatic',
        jsxImportSource: 'react',
        minify: false,
        sourcemap: false,
        logLevel: 'silent',
        plugins: [virtualPlugin],
      })
      const durationMs = Math.round(performance.now() - start)
      const output = result.outputFiles?.[0]?.text ?? ''
      if (output.length > 0) {
        this.rememberMemCache(cacheKey, output)
        if (diskCacheFile) {
          void fsp
            .mkdir(path.dirname(diskCacheFile), { recursive: true })
            .then(() => fsp.writeFile(diskCacheFile, output, 'utf8'))
            .catch(() => undefined)
        }
      }
      return {
        ok: true,
        code: output,
        durationMs,
        errors: [],
      }
    } catch (err: unknown) {
      const durationMs = Math.round(performance.now() - start)
      const e = err as { errors?: Array<{ text: string; location?: { line: number; column: number; lineText: string } | null }> }
      const diagnostics: CompileDiagnostic[] = Array.isArray(e.errors) && e.errors.length > 0
        ? e.errors.map((d) => ({
            message: d.text,
            line: d.location?.line,
            column: d.location?.column,
            lineText: d.location?.lineText,
          }))
        : [{ message: err instanceof Error ? err.message : String(err) }]
      return {
        ok: false,
        durationMs,
        errors: diagnostics,
      }
    }
  }

  async compileHostScript(pluginId: string, sourceJs: string): Promise<CompileResult> {
    const start = performance.now()
    try {
      const res = await getEsbuild().transform(sourceJs, {
        loader: 'ts',
        format: 'cjs',
        target: 'node20',
        sourcefile: `${pluginId}.host.ts`,
      })
      return {
        ok: true,
        code: res.code,
        durationMs: Math.round(performance.now() - start),
        errors: [],
      }
    } catch (err: unknown) {
      const durationMs = Math.round(performance.now() - start)
      const e = err as { errors?: Array<{ text: string; location?: { line: number; column: number; lineText: string } | null }> }
      const diagnostics: CompileDiagnostic[] = Array.isArray(e.errors) && e.errors.length > 0
        ? e.errors.map((d) => ({
            message: d.text,
            line: d.location?.line,
            column: d.location?.column,
            lineText: d.location?.lineText,
          }))
        : [{ message: err instanceof Error ? err.message : String(err) }]
      return {
        ok: false,
        durationMs,
        errors: diagnostics,
      }
    }
  }
}
