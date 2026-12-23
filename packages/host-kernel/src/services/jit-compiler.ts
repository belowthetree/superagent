import { Service, type Context } from '@deepseek-ai/cordis'
import * as esbuild from 'esbuild'
import '../types'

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
            color: '#fecaca',
            background: 'rgba(127, 29, 29, 0.35)',
            fontSize: '12px',
            lineHeight: 1.5,
          },
        },
        React.createElement('strong', { style: { fontSize: '13px', color: '#fca5a5' } }, '插件渲染异常'),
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
 * In-memory esbuild JIT compiler for dynamic AI-generated plugins.
 * Compiles TSX/TS directly from strings into ESM bundles in ~20-100ms,
 * rewriting React / Lucide imports to `plugin://shared-runtime/*.js`
 * and rejecting forbidden host/Node imports.
 */
export class JitCompilerService extends Service {
  static readonly provide = 'jitCompiler'

  constructor(ctx: Context) {
    super(ctx, 'jitCompiler')
  }

  async compilePlugin(pluginId: string, sourceTsx: string): Promise<CompileResult> {
    const start = performance.now()
    // Pre-scan imports so forbidden modules are rejected even if TypeScript elides unused imports
    const importMatches = [
      ...sourceTsx.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g),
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

    const virtualPlugin: esbuild.Plugin = {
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
      const result = await esbuild.build({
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
      const res = await esbuild.transform(sourceJs, {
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
