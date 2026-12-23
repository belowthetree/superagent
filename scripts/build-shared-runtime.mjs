import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const outDir = path.join(rootDir, 'out', 'shared-runtime')

// Dynamically discover every React 19 export (including __CLIENT_INTERNALS_... shared with react-dom)
const reactKeys = Object.keys(require('react')).filter((k) => k !== 'default' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k))
const jsxKeys = Object.keys(require('react/jsx-runtime')).filter((k) => k !== 'default' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k))

/**
 * Rewrites bare 'react' (including CJS require('react') inside react-dom/client)
 * through a virtual ESM namespace shim so esbuild emits a static ESM
 * `import * as ... from './react.js'` instead of `require('./react.js')`.
 */
function sharedReactShimPlugin(options = {}) {
  const includeJsx = Boolean(options.includeJsx)
  return {
    name: 'shared-react-shim',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({
        path: 'virtual:shared-react',
        namespace: 'sa-shim',
      }))
      if (includeJsx) {
        b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({
          path: 'virtual:shared-jsx',
          namespace: 'sa-shim',
        }))
      }
      b.onResolve({ filter: /^\.\/react(?:-jsx-runtime)?\.js$/ }, (args) => {
        if (args.namespace === 'sa-shim') {
          return { path: args.path, external: true }
        }
        return null
      })
      b.onLoad({ filter: /^virtual:shared-react$/, namespace: 'sa-shim' }, () => ({
        contents: `
import ReactDefault, * as ReactNS from './react.js';
export default ReactDefault;
export const { ${reactKeys.join(', ')} } = ReactNS;
`,
        loader: 'js',
      }))
      b.onLoad({ filter: /^virtual:shared-jsx$/, namespace: 'sa-shim' }, () => ({
        contents: `
import JsxDefault, * as JsxNS from './react-jsx-runtime.js';
export default JsxDefault;
export const { ${jsxKeys.join(', ')} } = JsxNS;
`,
        loader: 'js',
      }))
    },
  }
}

async function main() {
  await fs.mkdir(outDir, { recursive: true })

  // 1) Bundle standalone React 19 ESM wrapper including all internal dispatcher fields
  const reactEntry = `
import * as ReactNS from 'react';
const ReactObj = ReactNS.default ?? ReactNS;
export default ReactObj;
export const { ${reactKeys.join(', ')} } = ReactObj;
`

  await build({
    stdin: { contents: reactEntry, resolveDir: rootDir, loader: 'js' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    outfile: path.join(outDir, 'react.js'),
  })

  // 2) Bundle react/jsx-runtime referencing ./react.js statically
  await build({
    stdin: {
      contents: `
import * as jsxRt from 'react/jsx-runtime';
export const Fragment = jsxRt.Fragment;
export const jsx = jsxRt.jsx;
export const jsxs = jsxRt.jsxs;
export const jsxDEV = jsxRt.jsx;
export default jsxRt;
`,
      resolveDir: rootDir,
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [sharedReactShimPlugin()],
    outfile: path.join(outDir, 'react-jsx-runtime.js'),
  })

  // 3) Bundle react-dom/client referencing ./react.js statically (ZERO dynamic require!)
  await build({
    stdin: {
      contents: `
import * as ReactDOMClient from 'react-dom/client';
export const createRoot = ReactDOMClient.createRoot;
export const hydrateRoot = ReactDOMClient.hydrateRoot;
export const version = ReactDOMClient.version;
export default ReactDOMClient;
`,
      resolveDir: rootDir,
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [sharedReactShimPlugin()],
    outfile: path.join(outDir, 'react-dom-client.js'),
  })

  // 4) Bundle lucide-react referencing ./react.js & ./react-jsx-runtime.js statically
  await build({
    stdin: {
      contents: `export * from 'lucide-react';`,
      resolveDir: rootDir,
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [sharedReactShimPlugin({ includeJsx: true })],
    outfile: path.join(outDir, 'lucide-react.js'),
  })

  // Verify single-instance React ESM invariant & zero dynamic require('./react.js')
  for (const file of ['react-dom-client.js', 'lucide-react.js']) {
    const content = await fs.readFile(path.join(outDir, file), 'utf8')
    if (!content.includes('./react.js')) {
      throw new Error(`Expected ${file} to import shared ./react.js`)
    }
    if (/require\(["']\.\/react/.test(content) || /\w\(["']\.\/react\.js["']\)/.test(content)) {
      throw new Error(`Forbidden dynamic require('./react.js') found in ${file}`)
    }
  }

  console.log(`[shared-runtime] Built successfully (${reactKeys.length} React exports) in`, outDir)
}

main().catch((err) => {
  console.error('[shared-runtime] Build failed:', err)
  process.exit(1)
})
