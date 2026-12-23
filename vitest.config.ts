import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@superagent/shared': path.resolve(__dirname, 'packages/shared/src/index.ts'),
      '@superagent/builtin-plugins/host': path.resolve(__dirname, 'packages/builtin-plugins/src/host.ts'),
      '@superagent/builtin-plugins/client': path.resolve(__dirname, 'packages/builtin-plugins/src/client.ts'),
      '@superagent/builtin-plugins': path.resolve(__dirname, 'packages/builtin-plugins/src/index.ts'),
      '@superagent/host-kernel': path.resolve(__dirname, 'packages/host-kernel/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/**/*.test.ts', 'tests/**/*.test.ts'],
    testTimeout: 15000,
  },
})
