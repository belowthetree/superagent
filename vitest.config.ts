import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  resolve: {
    alias: [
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
        find: /^@superagent\/agent-core\/(.+)$/,
        replacement: path.resolve(__dirname, 'packages/builtin-plugins/src/plugin-agent/$1.ts'),
      },
      {
        find: /^@superagent\/shared\/(.+)$/,
        replacement: path.resolve(__dirname, 'packages/shared/src/$1.ts'),
      },
      {
        find: '@superagent/shared',
        replacement: path.resolve(__dirname, 'packages/shared/src/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['packages/**/*.test.ts', 'tests/**/*.test.ts'],
    testTimeout: 15000,
  },
})
