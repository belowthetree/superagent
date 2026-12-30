import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import * as esbuild from 'esbuild'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const nodeAliases = [
  {
    find: /^@superagent\/builtin-plugins\/client\/(.+)$/,
    replacement: path.resolve(__dirname, 'packages/builtin-plugins/src/client/$1.ts'),
  },
  {
    find: '@superagent/builtin-plugins/host',
    replacement: path.resolve(__dirname, 'packages/builtin-plugins/src/host.ts'),
  },
  {
    find: '@superagent/builtin-plugins/client',
    replacement: path.resolve(__dirname, 'packages/builtin-plugins/src/client.ts'),
  },
  {
    find: '@superagent/builtin-plugins',
    replacement: path.resolve(__dirname, 'packages/builtin-plugins/src/index.ts'),
  },
  {
    find: '@superagent/host-kernel',
    replacement: path.resolve(__dirname, 'packages/host-kernel/src/index.ts'),
  },
  {
    find: /^@superagent\/remote-protocol\/(.+)$/,
    replacement: path.resolve(__dirname, 'packages/remote-protocol/src/$1.ts'),
  },
  {
    find: '@superagent/remote-protocol',
    replacement: path.resolve(__dirname, 'packages/remote-protocol/src/index.ts'),
  },
  {
    find: /^@superagent\/remote-relay\/(.+)$/,
    replacement: path.resolve(__dirname, 'packages/remote-relay/src/$1.ts'),
  },
  {
    find: '@superagent/remote-relay',
    replacement: path.resolve(__dirname, 'packages/remote-relay/src/index.ts'),
  },
  {
    find: /^@superagent\/remote-client\/(.+)$/,
    replacement: path.resolve(__dirname, 'packages/remote-client/src/$1.ts'),
  },
  {
    find: '@superagent/remote-client',
    replacement: path.resolve(__dirname, 'packages/remote-client/src/index.ts'),
  },
  {
    find: /^@superagent\/shared\/(.+)$/,
    replacement: path.resolve(__dirname, 'packages/shared/src/$1.ts'),
  },
  {
    find: '@superagent/shared',
    replacement: path.resolve(__dirname, 'packages/shared/src/index.ts'),
  },
]

const rendererAliases = [
  ...nodeAliases.slice(0, -1),
  {
    find: '@superagent/shared',
    replacement: path.resolve(__dirname, 'packages/shared/src/client.ts'),
  },
]

/**
 * Chromium / Electron 仅加载 `.woff2` 字体；剔除 KaTeX 冗余 `.woff` / `.ttf` 资产
 * 及 CSS `@font-face` 中的旧格式回退源，缩减 ~600 KB 渲染产物。
 */
function stripLegacyKatexFonts(): Plugin {
  return {
    name: 'superagent-strip-legacy-katex-fonts',
    generateBundle(_options, bundle) {
      for (const [fileName, item] of Object.entries(bundle)) {
        if (/KaTeX_.*\.(?:ttf|woff)$/i.test(fileName)) {
          delete bundle[fileName]
          continue
        }
        if (item.type === 'asset' && fileName.endsWith('.css') && typeof item.source === 'string') {
          item.source = item.source.replace(
            /,\s*url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)[^)]*\)\s*format\(["'](?:woff|truetype)["']\)/gi,
            ''
          )
        }
      }
    },
  }
}

/**
 * 将 Tier 2 后端 worker 独立打包到 `out/worker/tier2-worker.js`（单文件自包含 CJS，无跨 chunk 依赖），
 * 以便打包 `app.asar` 时仅将该最小目录解包到 `app.asar.unpacked/out/worker` 并最小化 `--allow-fs-read` 授权面。
 */
function buildIsolatedTier2Worker(): Plugin {
  const workerEntry = path.resolve(__dirname, 'packages/host-kernel/src/workers/tier2-worker.ts')
  const workerOut = path.resolve(__dirname, 'out/worker/tier2-worker.js')
  const sharedEntry = path.resolve(__dirname, 'packages/shared/src/index.ts')

  const bundleWorker = async () => {
    await esbuild.build({
      entryPoints: [workerEntry],
      outfile: workerOut,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      minify: true,
      sourcemap: false,
      logLevel: 'warning',
      alias: {
        '@superagent/shared': sharedEntry,
      },
    })
  }

  return {
    name: 'superagent-isolated-tier2-worker',
    async buildStart() {
      this.addWatchFile(workerEntry)
      await bundleWorker()
    },
  }
}

export default defineConfig({
  main: {
    resolve: {
      alias: nodeAliases,
    },
    plugins: [buildIsolatedTier2Worker()],
    build: {
      outDir: path.resolve(__dirname, 'out/main'),
      minify: true,
      externalizeDeps: false,
      rollupOptions: {
        input: {
          bootstrap: path.resolve(__dirname, 'packages/host-kernel/src/bootstrap.ts'),
        },
        external: ['electron', 'esbuild', 'koffi', 'bufferutil', 'utf-8-validate'],
        output: {
          format: 'cjs',
          entryFileNames: '[name].js',
        },
      },
    },
  },
  preload: {
    resolve: {
      alias: nodeAliases,
    },
    build: {
      outDir: path.resolve(__dirname, 'out/preload'),
      minify: true,
      externalizeDeps: false,
      isolatedEntries: true,
      rollupOptions: {
        input: {
          'shell-preload': path.resolve(__dirname, 'packages/preload/src/shell-preload.ts'),
          'sandbox-preload': path.resolve(__dirname, 'packages/preload/src/sandbox-preload.ts'),
        },
        external: ['electron'],
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    root: path.resolve(__dirname, 'packages/client-shell'),
    resolve: {
      alias: rendererAliases,
    },
    plugins: [react(), tailwindcss(), stripLegacyKatexFonts()],
    build: {
      outDir: path.resolve(__dirname, 'out/renderer'),
      minify: true,
      emptyOutDir: true,
      rollupOptions: {
        input: path.resolve(__dirname, 'packages/client-shell/index.html'),
      },
    },
  },
})
