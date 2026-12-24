import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { AgentService, LlmRouterService } from '@superagent/builtin-plugins/host'

const tempDirs: string[] = []

async function createHostEnv() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-ai-test-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const ctx = new Context()
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: true,
  }
  ctx.provide('hostDeps', deps)
  new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)
  new LlmRouterService(ctx)
  const agent = new AgentService(ctx)
  return { ctx, userdataDir, agent }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 3: esbuild JIT compiler & AI self-healing loop', () => {
  it('compiles TSX in memory, maps shared runtime externals, blocks forbidden imports', async () => {
    const { ctx } = await createHostEnv()

    const okRes = await ctx.jitCompiler.compilePlugin(
      'ai.widget.fast',
      `import React, { useState } from 'react';
       import { Sparkles } from 'lucide-react';
       export default function Fast() {
         const [n, setN] = useState(0);
         return <button onClick={() => setN(n + 1)}><Sparkles size={14} /> {n}</button>;
       }`
    )
    expect(okRes.ok).toBe(true)
    expect(okRes.durationMs).toBeLessThan(2000)
    expect(okRes.code).toContain('plugin://shared-runtime/react.js')
    expect(okRes.code).toContain('plugin://shared-runtime/lucide-react.js')

    // Rejects Node / Electron imports
    const badImport = await ctx.jitCompiler.compilePlugin(
      'ai.widget.bad',
      `import fs from 'fs'; export default () => null;`
    )
    expect(badImport.ok).toBe(false)
    expect(badImport.errors[0].message).toContain('禁止')

    // Reports syntax diagnostics with line/col
    const syntaxErr = await ctx.jitCompiler.compilePlugin(
      'ai.widget.syntax',
      `export default function Bad() { return <div>unclosed; }`
    )
    expect(syntaxErr.ok).toBe(false)
    expect(syntaxErr.errors.length).toBeGreaterThan(0)

    await ctx.fiber.dispose()
  })

  it('auto-heals across syntax error (attempt 1) + runtime trial error (attempt 2) -> succeeds on attempt 3', async () => {
    const { ctx, userdataDir, agent } = await createHostEnv()

    let llmCalls = 0
    let trialCalls = 0

    // Override ctx.llm.chat for deterministic 3-step self-healing verification
    const origChat = ctx.llm.chat.bind(ctx.llm)
    ;(ctx.llm as any).chat = async () => {
      llmCalls += 1
      if (llmCalls === 1) {
        // Attempt 1: Syntax error
        return JSON.stringify({
          manifest: {
            id: 'ai.widget.heal-test',
            name: '自愈验证挂件',
            version: '1.0.0',
            tier: 1,
            mountMode: 'canvas-widget',
            defaultRect: { x: 40, y: 80, w: 320, h: 220 },
            permissions: [],
          },
          sourceTsx: `import React from 'react'; export default function Broken() { return <div>oops`,
        })
      }
      // Attempt 2 & 3: Valid syntax
      return JSON.stringify({
        manifest: {
          id: 'ai.widget.heal-test',
          name: '自愈验证挂件',
          version: '1.0.0',
          tier: 1,
          mountMode: 'canvas-widget',
          defaultRect: { x: 40, y: 80, w: 320, h: 220 },
          permissions: [],
        },
        sourceTsx: `import React from 'react'; export default function Healed() { return <div>Fixed!</div>; }`,
      })
    }

    agent.setTrialRunner(async () => {
      trialCalls += 1
      if (trialCalls === 1) {
        // Attempt 2 fails inside 1500ms runtime trial window
        return { ok: false, message: 'TypeError: cannot read property of undefined', phase: 'react-error-boundary' }
      }
      // Attempt 3 passes!
      return { ok: true }
    })

    const res = await agent.widgetPipeline.generatePlugin({ prompt: '做一个测试自愈的挂件' })
    expect(res.ok).toBe(true)
    expect(res.healed).toBe(true)
    expect(res.attempts).toBe(3)
    expect(llmCalls).toBe(3)
    expect(trialCalls).toBe(2)

    // Verify committed files on disk & desk.patch.yml update
    const pluginDir = path.join(userdataDir, 'dynamic-plugins', 'ai.widget.heal-test')
    expect(fs.existsSync(path.join(pluginDir, 'manifest.json'))).toBe(true)
    expect(fs.existsSync(path.join(pluginDir, 'source.tsx'))).toBe(true)
    expect(fs.existsSync(path.join(pluginDir, 'bundle.js'))).toBe(true)

    const merged = await ctx.configPatch.getMerged()
    expect(merged.plugins['ai.widget.heal-test']?.enabled).toBe(true)

    // Restore & verify US-03 modifyPlugin preserves plugin KV storage
    ;(ctx.llm as any).chat = origChat
    agent.setTrialRunner(async () => ({ ok: true }))
    await ctx.configPatch.storageSet('ai.widget.heal-test', 'note', 'keep-this-data')

    const modRes = await agent.widgetPipeline.modifyPlugin({
      pluginId: 'ai.widget.heal-test',
      instruction: '将当前挂件按钮布局改为环形菜单',
    })
    expect(modRes.ok).toBe(true)
    expect(modRes.sourceTsx).toContain('环形模式')
    expect(await ctx.configPatch.storageGet('ai.widget.heal-test', 'note')).toBe('keep-this-data')

    await ctx.fiber.dispose()
  })

  it('hot-swaps active LLM provider and updates dependents cleanly', async () => {
    const { ctx } = await createHostEnv()
    const events: string[] = []
    ctx.on('llm:provider-changed', (p) => events.push(p.id))

    await ctx.llm.upsertProvider({
      id: 'deepseek',
      provider: 'deepseek',
      api: 'openai-completions',
      label: 'DeepSeek Chat',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
    })
    const next = await ctx.llm.setActiveProvider('deepseek')
    expect(next.id).toBe('deepseek')
    expect(events).toEqual(['deepseek'])

    await ctx.llm.setActiveProvider('mock-demo')
    expect(ctx.llm.getActiveProvider().id).toBe('mock-demo')
    await ctx.fiber.dispose()
  })
})
