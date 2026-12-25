import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const outDir = path.join(rootDir, 'out', 'shared-runtime')

// 动态发现 React 19 的全部导出（包括与 react-dom 共享的 __CLIENT_INTERNALS_...）
const reactKeys = Object.keys(require('react')).filter((k) => k !== 'default' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k))
const jsxKeys = Object.keys(require('react/jsx-runtime')).filter((k) => k !== 'default' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k))

/**
 * 通过虚拟 ESM 命名空间垫片重写裸导入 'react'（包括 react-dom/client 内的 CJS require('react')），
 * 使 esbuild 生成静态 ESM `import * as ... from './react.js'`，而非 `require('./react.js')`。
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

  // 1) 打包独立的 React 19 ESM 包装层，包含全部内部调度器字段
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

  // 2) 打包 react/jsx-runtime，静态引用 ./react.js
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

  // 3) 打包 react-dom/client，静态引用 ./react.js（杜绝动态 require！）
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

  // 4) 打包 lucide-react，静态引用 ./react.js 与 ./react-jsx-runtime.js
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

  // 校验 React 单例 ESM 不变式，确保不存在动态 require('./react.js')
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
