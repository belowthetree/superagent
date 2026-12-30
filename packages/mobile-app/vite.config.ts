import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')

/**
 * Android WebView (Chromium) only needs `.woff2` KaTeX font files;
 * drop legacy `.woff` / `.ttf` font assets and fallback CSS URLs to keep APK size compact.
 */
function stripLegacyKatexFonts(): Plugin {
  return {
    name: 'superagent-mobile-strip-legacy-katex-fonts',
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

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), stripLegacyKatexFonts()],
  resolve: {
    alias: [
      {
        find: /^@superagent\/shared\/(.+)$/,
        replacement: path.resolve(repoRoot, 'packages/shared/src/$1.ts'),
      },
      {
        find: '@superagent/shared',
        replacement: path.resolve(repoRoot, 'packages/shared/src/client.ts'),
      },
      {
        find: /^@superagent\/remote-protocol\/(.+)$/,
        replacement: path.resolve(repoRoot, 'packages/remote-protocol/src/$1.ts'),
      },
      {
        find: '@superagent/remote-protocol',
        replacement: path.resolve(repoRoot, 'packages/remote-protocol/src/index.ts'),
      },
      {
        find: /^@superagent\/remote-client\/(.+)$/,
        replacement: path.resolve(repoRoot, 'packages/remote-client/src/$1.ts'),
      },
      {
        find: '@superagent/remote-client',
        replacement: path.resolve(repoRoot, 'packages/remote-client/src/index.ts'),
      },
      {
        find: /^@superagent\/agent-core\/(.+)$/,
        replacement: path.resolve(repoRoot, 'packages/builtin-plugins/src/plugin-agent/$1.ts'),
      },
    ],
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'es2022',
    minify: true,
    rollupOptions: {
      input: path.resolve(__dirname, 'index.html'),
    },
  },
})
