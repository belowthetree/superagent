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

    // 拒绝 Node / Electron 导入
    const badImport = await ctx.jitCompiler.compilePlugin(
      'ai.widget.bad',
      `import fs from 'fs'; export default () => null;`
    )
    expect(badImport.ok).toBe(false)
    expect(badImport.errors[0].message).toContain('禁止')

    // 报告含行/列信息的语法诊断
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

    // 覆盖 ctx.llm.chat 以确定性地验证 3 步自愈流程
    const origChat = ctx.llm.chat.bind(ctx.llm)
    ;(ctx.llm as any).chat = async () => {
      llmCalls += 1
      if (llmCalls === 1) {
        // 第 1 次尝试：语法错误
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
      // 第 2、3 次尝试：语法合法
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
        // 第 2 次尝试在 1500ms 运行时试运行窗口内失败
        return { ok: false, message: 'TypeError: cannot read property of undefined', phase: 'react-error-boundary' }
      }
      // 第 3 次尝试通过！
      return { ok: true }
    })

    const res = await agent.widgetPipeline.generatePlugin({ prompt: '做一个测试自愈的挂件' })
    expect(res.ok).toBe(true)
    expect(res.healed).toBe(true)
    expect(res.attempts).toBe(3)
    expect(llmCalls).toBe(3)
    expect(trialCalls).toBe(2)

    // 验证落盘文件与 desk.patch.yml 更新
    const pluginDir = path.join(userdataDir, 'dynamic-plugins', 'ai.widget.heal-test')
    expect(fs.existsSync(path.join(pluginDir, 'manifest.json'))).toBe(true)
    expect(fs.existsSync(path.join(pluginDir, 'source.tsx'))).toBe(true)
    expect(fs.existsSync(path.join(pluginDir, 'bundle.js'))).toBe(true)

    const merged = await ctx.configPatch.getMerged()
    expect(merged.plugins['ai.widget.heal-test']?.enabled).toBe(true)

    // 恢复并验证 US-03 的 modifyPlugin 会保留插件 KV 存储
    ;(ctx.llm as any).chat = async () =>
      JSON.stringify({
        manifest: {
          id: 'ai.widget.heal-test',
          name: '自愈验证挂件',
          version: '1.0.0',
          tier: 1,
          mountMode: 'canvas-widget',
          defaultRect: { x: 40, y: 80, w: 320, h: 220 },
          permissions: [],
        },
        sourceTsx: `import React from 'react'; export default function Healed() { return <div>环形模式</div>; }`,
      })
    agent.setTrialRunner(async () => ({ ok: true }))
    await ctx.configPatch.storageSet('ai.widget.heal-test', 'note', 'keep-this-data')

    const modRes = await agent.widgetPipeline.modifyPlugin({
      pluginId: 'ai.widget.heal-test',
      instruction: '将当前挂件按钮布局改为环形菜单',
    })
    expect(modRes.ok).toBe(true)
    expect(modRes.sourceTsx).toContain('环形模式')
    expect(await ctx.configPatch.storageGet('ai.widget.heal-test', 'note')).toBe('keep-this-data')
    ;(ctx.llm as any).chat = origChat

    await ctx.fiber.dispose()
  })

  it('hot-swaps active LLM provider and updates dependents cleanly', async () => {
    const { ctx } = await createHostEnv()
    const events: Array<string | null> = []
    ctx.on('llm:provider-changed', (p) => events.push(p?.id ?? null))

    await ctx.llm.upsertProvider({
      id: 'deepseek',
      provider: 'deepseek',
      api: 'openai-completions',
      label: 'DeepSeek Chat',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
    })
    await ctx.llm.upsertProvider({
      id: 'openai',
      provider: 'openai',
      api: 'openai-responses',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    })
    const next = await ctx.llm.setActiveProvider('openai')
    expect(next.id).toBe('openai')
    expect(events).toEqual(['deepseek', 'openai'])

    await ctx.llm.setActiveProvider('deepseek')
    expect(ctx.llm.getActiveProvider()?.id).toBe('deepseek')
    await ctx.fiber.dispose()
  })
})
