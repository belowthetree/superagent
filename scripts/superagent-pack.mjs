import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const PLUGIN_ID_REGEX = /^[a-z0-9][a-z0-9._-]{1,63}$/
const VALID_MOUNT_MODES = new Set(['canvas-widget', 'floating-window', 'overlay', 'headless'])
const NAMED_ONLY_EXTERNALS = new Set(['lucide-react'])

const SHARED_RUNTIME_EXTERNALS = {
  react: 'plugin://shared-runtime/react.js',
  'react/jsx-runtime': 'plugin://shared-runtime/react-jsx-runtime.js',
  'react/jsx-dev-runtime': 'plugin://shared-runtime/react-jsx-runtime.js',
  'react-dom/client': 'plugin://shared-runtime/react-dom-client.js',
  'lucide-react': 'plugin://shared-runtime/lucide-react.js',
}

const SAFE_HOST_BUILTINS = new Set([
  'buffer',
  'events',
  'stream',
  'string_decoder',
  'url',
  'util',
  'crypto',
  'zlib',
  'querystring',
  'path',
])

const FORBIDDEN_HOST_EXTRA = new Set(['electron', 'koffi'])

const FORBIDDEN_BUNDLE_MODULES = new Set([
  'fs',
  'fs/promises',
  'child_process',
  'net',
  'dgram',
  'tls',
  'http',
  'https',
  'worker_threads',
  'vm',
  'inspector',
  'module',
  'electron',
  'koffi',
  'path',
  'os',
  'crypto',
  'zlib',
  'stream',
  'buffer',
  'events',
  'util',
  'url',
])

const RESERVED_ROOT_ASSET_NAMES = new Set([
  'manifest.json',
  'bundle.js',
  'host.js',
  'host.cjs',
  'source.tsx',
  'index.html',
])

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`
}

function normalizeAssetRelPath(rawPath) {
  let cleaned = rawPath.trim()
  if (cleaned.startsWith('assets/')) {
    cleaned = cleaned.slice('assets/'.length)
  }
  return cleaned
}

function isValidAssetRelPath(relPath) {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/')) {
    return false
  }
  const segments = relPath.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false
  }
  if (segments.length === 1 && RESERVED_ROOT_ASSET_NAMES.has(segments[0].toLowerCase())) {
    return false
  }
  return true
}

function computeDeskpV2Sha256(pkg) {
  const normalizedAssets = {}
  if (pkg.assets) {
    for (const key of Object.keys(pkg.assets).sort()) {
      const normKey = normalizeAssetRelPath(key)
      if (Object.prototype.hasOwnProperty.call(normalizedAssets, normKey)) {
        throw new Error(`Duplicate normalized asset path: "${normKey}"`)
      }
      normalizedAssets[normKey] = pkg.assets[key]
    }
  }
  const preimage = canonicalStringify({
    manifest: pkg.manifest,
    bundleJs: pkg.bundleJs,
    hostCjs: pkg.hostCjs ?? '',
    sourceTsx: pkg.sourceTsx ?? '',
    assets: normalizedAssets,
  })
  return crypto.createHash('sha256').update(preimage).digest('hex')
}

function makeWrapperEntry(pluginId, entryAbsPath) {
  const entryLiteral = JSON.stringify(entryAbsPath.split(path.sep).join('/'))
  return `
import React from 'react';
import { createRoot } from 'react-dom/client';
import * as UserModule from ${entryLiteral};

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
    throw new Error('插件 ' + ${JSON.stringify(pluginId)} + ' 必须导出一个默认 React 函数组件 (export default function ...)');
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

function firstExisting(baseDir, candidates) {
  for (const rel of candidates) {
    const full = path.resolve(baseDir, rel)
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return full
    }
  }
  return null
}

async function collectAssets(assetsDir, curDir = assetsDir, out = {}) {
  if (!fs.existsSync(curDir)) return out
  const entries = await fsp.readdir(curDir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(curDir, entry.name)
    if (entry.isDirectory()) {
      await collectAssets(assetsDir, full, out)
    } else if (entry.isFile()) {
      const rel = path.relative(assetsDir, full).split(path.sep).join('/')
      if (!isValidAssetRelPath(rel)) {
        throw new Error(`Invalid asset path inside plugin assets/: ${rel}`)
      }
      const buf = await fsp.readFile(full)
      out[rel] = buf.toString('base64')
    }
  }
  return out
}

function extractBundledDepsFromMetafile(metafile, pluginDir, depsOut) {
  const inputs = Object.keys(metafile?.inputs ?? {})
  for (const inputPath of inputs) {
    const normalized = inputPath.split(path.sep).join('/')
    const marker = '/node_modules/'
    let baseDir
    let after
    if (normalized.startsWith('node_modules/')) {
      baseDir = path.join(pluginDir, 'node_modules')
      after = normalized.slice('node_modules/'.length)
    } else {
      const idx = normalized.lastIndexOf(marker)
      if (idx < 0) continue
      const prefix = normalized.slice(0, idx + marker.length)
      baseDir = path.isAbsolute(prefix) ? prefix : path.resolve(pluginDir, prefix)
      after = normalized.slice(idx + marker.length)
    }
    const parts = after.split('/')
    const pkgName = parts[0].startsWith('@') && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0]
    if (!pkgName || pkgName.startsWith('.')) continue
    if (depsOut[pkgName]) continue
    const pkgRoot = path.join(baseDir, pkgName)
    const pkgJsonPath = path.join(pkgRoot, 'package.json')
    if (fs.existsSync(pkgJsonPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
        depsOut[pkgName] = String(meta.version || '0.0.0')
      } catch {
        depsOut[pkgName] = '0.0.0'
      }
    } else {
      depsOut[pkgName] = '0.0.0'
    }
  }
}

function sortRecord(obj) {
  const out = {}
  for (const k of Object.keys(obj).sort()) {
    out[k] = obj[k]
  }
  return out
}

/**
 * Offline `.deskp` v2 prebuilt bundle packager.
 * Pre-bundles plugin code and arbitrary pure-JS npm dependencies into `bundleJs` (+ optional `hostCjs`)
 * while keeping shared React / Lucide externals pointing to `plugin://shared-runtime/*.js`.
 */
export async function packDeskpV2(options) {
  const pluginDir = path.resolve(options.pluginDir)
  const manifestPath = path.join(pluginDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${pluginDir}`)
  }

  const rawManifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
  if (!rawManifest.id || !rawManifest.name || !rawManifest.version) {
    throw new Error('manifest.json must include id, name, and version')
  }
  if (
    typeof rawManifest.id !== 'string' ||
    !PLUGIN_ID_REGEX.test(rawManifest.id) ||
    rawManifest.id.includes('..')
  ) {
    throw new Error(`Invalid manifest.id "${rawManifest.id}": must match ${PLUGIN_ID_REGEX}`)
  }
  if (rawManifest.builtin === true) {
    throw new Error('Third-party plugins are forbidden from setting manifest.builtin = true')
  }
  if (rawManifest.id.startsWith('builtin.')) {
    throw new Error(`Plugin id "${rawManifest.id}" uses reserved "builtin." namespace`)
  }
  if (![0, 1, 2].includes(rawManifest.tier)) {
    throw new Error(`Invalid manifest.tier "${rawManifest.tier}": expected 0, 1, or 2`)
  }
  if (!VALID_MOUNT_MODES.has(rawManifest.mountMode)) {
    throw new Error(`Invalid manifest.mountMode "${rawManifest.mountMode}"`)
  }
  const rect = rawManifest.defaultRect
  if (
    !rect ||
    typeof rect !== 'object' ||
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.w) ||
    !Number.isFinite(rect.h) ||
    rect.w <= 0 ||
    rect.h <= 0
  ) {
    throw new Error('manifest.defaultRect must have finite x, y, w > 0, h > 0')
  }

  const entryPath = options.entry
    ? path.resolve(pluginDir, options.entry)
    : firstExisting(pluginDir, ['src/index.tsx', 'index.tsx', 'src/index.ts', 'index.ts'])
  if (!entryPath || !fs.existsSync(entryPath)) {
    throw new Error(`Frontend entry not found in ${pluginDir}`)
  }

  const hostEntryPath = options.hostEntry
    ? path.resolve(pluginDir, options.hostEntry)
    : firstExisting(pluginDir, ['src/host.ts', 'host.ts', 'src/host.js', 'host.js'])

  const usedExternals = new Set(Array.isArray(rawManifest.externals) ? rawManifest.externals : [])
  const bundledDeps = {}

  const frontendPlugin = {
    name: 'superagent-pack-frontend',
    setup(build) {
      build.onResolve({ filter: /^virtual:sa-pack-entry$/ }, () => ({
        path: 'virtual:sa-pack-entry',
        namespace: 'sa-pack',
      }))
      build.onLoad({ filter: /^virtual:sa-pack-entry$/, namespace: 'sa-pack' }, () => ({
        contents: makeWrapperEntry(rawManifest.id, entryPath),
        loader: 'js',
        resolveDir: pluginDir,
      }))
      build.onLoad({ filter: /.*/, namespace: 'sa-shared-shim' }, (args) => {
        const spec = args.path
        const targetUrl = SHARED_RUNTIME_EXTERNALS[spec]
        const urlLiteral = JSON.stringify(targetUrl)
        const contents = NAMED_ONLY_EXTERNALS.has(spec)
          ? `export * from ${urlLiteral};`
          : `import DefaultExport from ${urlLiteral};\nexport default DefaultExport;\nexport * from ${urlLiteral};`
        return { contents, loader: 'js' }
      })
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path.startsWith('plugin://')) {
          return { path: args.path, external: true }
        }
        if (/\.node(?:$|[?#])/i.test(args.path) && !options.allowNativeAddons) {
          return {
            errors: [
              {
                text: `Native addon "${args.path}" is rejected by default. Declare manifest.nativeAddons and pass --allow-native-addons only when explicitly required.`,
              },
            ],
          }
        }
        if (Object.prototype.hasOwnProperty.call(SHARED_RUNTIME_EXTERNALS, args.path)) {
          usedExternals.add(args.path)
          return { path: args.path, namespace: 'sa-shared-shim' }
        }
        const normalized = args.path.startsWith('node:') ? args.path.slice(5) : args.path
        const basePkg = normalized.startsWith('@')
          ? normalized.split('/').slice(0, 2).join('/')
          : normalized.split('/')[0]
        if (
          args.path.startsWith('node:') ||
          FORBIDDEN_BUNDLE_MODULES.has(normalized) ||
          FORBIDDEN_BUNDLE_MODULES.has(basePkg)
        ) {
          return {
            errors: [
              {
                text: `Forbidden Node/Electron module "${args.path}" in frontend bundle. Move backend logic to host.ts or use props.sdk.`,
              },
            ],
          }
        }
        return null
      })
    },
  }

  const frontResult = await esbuild.build({
    entryPoints: ['virtual:sa-pack-entry'],
    absWorkingDir: pluginDir,
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'react',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    metafile: true,
    logLevel: 'silent',
    plugins: [frontendPlugin],
  })

  const bundleJs = frontResult.outputFiles?.[0]?.text ?? ''
  if (!bundleJs) {
    throw new Error('esbuild produced empty frontend bundleJs')
  }
  extractBundledDepsFromMetafile(frontResult.metafile, pluginDir, bundledDeps)

  let hostCjs
  if (hostEntryPath && fs.existsSync(hostEntryPath)) {
    const hostPlugin = {
      name: 'superagent-pack-host',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          if (/\.node(?:$|[?#])/i.test(args.path) && !options.allowNativeAddons) {
            return {
              errors: [
                {
                  text: `Native addon "${args.path}" is rejected by default in host.cjs.`,
                },
              ],
            }
          }
          const normalized = args.path.startsWith('node:') ? args.path.slice(5) : args.path
          if (FORBIDDEN_HOST_EXTRA.has(normalized)) {
            return {
              errors: [
                {
                  text: `Forbidden host module "${args.path}" in Tier 2 host.cjs sandbox.`,
                },
              ],
            }
          }
          if (args.path.startsWith('node:') || isBuiltin(args.path)) {
            if (SAFE_HOST_BUILTINS.has(normalized)) {
              return { path: args.path, external: true }
            }
            return {
              errors: [
                {
                  text: `Disallowed Node builtin "${args.path}" in Tier 2 host.cjs sandbox. Allowed builtins: ${Array.from(SAFE_HOST_BUILTINS).sort().join(', ')}.`,
                },
              ],
            }
          }
          return null
        })
      },
    }

    const hostResult = await esbuild.build({
      entryPoints: [hostEntryPath],
      absWorkingDir: pluginDir,
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'node',
      target: 'node20',
      minify: true,
      metafile: true,
      logLevel: 'silent',
      plugins: [hostPlugin],
    })
    hostCjs = hostResult.outputFiles?.[0]?.text ?? ''
    extractBundledDepsFromMetafile(hostResult.metafile, pluginDir, bundledDeps)
  }

  const assetsDir = path.join(pluginDir, 'assets')
  const collectedAssets = await collectAssets(assetsDir)
  const assets = Object.keys(collectedAssets).length > 0 ? sortRecord(collectedAssets) : undefined

  const sourceTsx = options.includeSource ? await fsp.readFile(entryPath, 'utf8') : undefined

  const manifest = {
    ...rawManifest,
    buildMode: 'prebuilt-bundle',
    engines: rawManifest.engines ?? {
      superagent: '>=0.1.0 <1.0.0',
      sdkProtocol: 1,
    },
    externals: Array.from(usedExternals).sort(),
    bundledDependencies: sortRecord(bundledDeps),
    hasHostScript: Boolean(hostCjs),
  }

  const pkg = {
    format: 'superagent-deskp-v2',
    exportedAt: Date.now(),
    manifest,
    bundleJs,
    ...(hostCjs ? { hostCjs } : {}),
    ...(assets ? { assets } : {}),
    ...(sourceTsx ? { sourceTsx } : {}),
    sha256: '',
  }
  pkg.sha256 = computeDeskpV2Sha256(pkg)

  const outFile = options.outFile
    ? path.resolve(options.outFile)
    : path.join(pluginDir, `${manifest.id}-${manifest.version}.deskp`)
  await fsp.mkdir(path.dirname(outFile), { recursive: true })
  await fsp.writeFile(outFile, JSON.stringify(pkg, null, 2), 'utf8')

  return { outFile, pkg }
}

function parseCliArgs(argv) {
  const opts = {
    pluginDir: '',
    outFile: undefined,
    entry: undefined,
    hostEntry: undefined,
    includeSource: false,
    allowNativeAddons: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out' && argv[i + 1]) {
      opts.outFile = argv[++i]
    } else if (a === '--entry' && argv[i + 1]) {
      opts.entry = argv[++i]
    } else if (a === '--host' && argv[i + 1]) {
      opts.hostEntry = argv[++i]
    } else if (a === '--include-source') {
      opts.includeSource = true
    } else if (a === '--allow-native-addons') {
      opts.allowNativeAddons = true
    } else if (!a.startsWith('-') && !opts.pluginDir) {
      opts.pluginDir = a
    }
  }
  return opts
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  const opts = parseCliArgs(process.argv.slice(2))
  if (!opts.pluginDir) {
    console.error(
      'Usage: node scripts/superagent-pack.mjs <pluginDir> [--out <file.deskp>] [--entry <rel>] [--host <rel>] [--include-source] [--allow-native-addons]'
    )
    process.exit(1)
  }
  packDeskpV2(opts)
    .then(({ outFile, pkg }) => {
      console.log(
        `[superagent-pack] Packed ${pkg.manifest.id}@${pkg.manifest.version} -> ${outFile} (deps: ${Object.keys(pkg.manifest.bundledDependencies).length}, sha256: ${pkg.sha256.slice(0, 12)}...)`
      )
    })
    .catch((err) => {
      console.error('[superagent-pack] Failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
