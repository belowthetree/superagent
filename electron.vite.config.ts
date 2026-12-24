import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const sharedAliases = {
  '@superagent/shared': path.resolve(__dirname, 'packages/shared/src/index.ts'),
  '@superagent/builtin-plugins/host': path.resolve(__dirname, 'packages/builtin-plugins/src/host.ts'),
  '@superagent/builtin-plugins/client': path.resolve(__dirname, 'packages/builtin-plugins/src/client.ts'),
  '@superagent/builtin-plugins': path.resolve(__dirname, 'packages/builtin-plugins/src/index.ts'),
  '@superagent/host-kernel': path.resolve(__dirname, 'packages/host-kernel/src/index.ts'),
}

export default defineConfig({
  main: {
    resolve: {
      alias: sharedAliases,
    },
    build: {
      outDir: path.resolve(__dirname, 'out/main'),
      externalizeDeps: {
        exclude: [
          '@superagent/shared',
          '@superagent/builtin-plugins',
          '@superagent/host-kernel',
          'ai',
          '@ai-sdk/openai',
          '@ai-sdk/anthropic',
          '@ai-sdk/google',
          '@ai-sdk/openai-compatible',
          '@agentclientprotocol/sdk',
        ],
      },
      rollupOptions: {
        input: {
          bootstrap: path.resolve(__dirname, 'packages/host-kernel/src/bootstrap.ts'),
          'tier2-worker': path.resolve(__dirname, 'packages/host-kernel/src/workers/tier2-worker.ts'),
        },
        external: ['electron', 'esbuild', 'koffi'],
        output: {
          format: 'cjs',
          entryFileNames: '[name].js',
        },
      },
    },
  },
  preload: {
    resolve: {
      alias: sharedAliases,
    },
    build: {
      outDir: path.resolve(__dirname, 'out/preload'),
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
      alias: sharedAliases,
    },
    plugins: [react(), tailwindcss()],
    build: {
      outDir: path.resolve(__dirname, 'out/renderer'),
      emptyOutDir: true,
      rollupOptions: {
        input: path.resolve(__dirname, 'packages/client-shell/index.html'),
      },
    },
  },
})
