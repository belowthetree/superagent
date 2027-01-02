import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  IpcGatewayService,
  JitCompilerService,
  OSBridgeService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { DEFAULT_SCENE_GRAPH, type DesktopLayerMode } from '@superagent/shared'

const tempDirs: string[] = []

async function makeTempEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-kernel-test-'))
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fs.mkdir(sharedRuntimeDir, { recursive: true })
  await fs.writeFile(path.join(sharedRuntimeDir, 'react.js'), 'export default {};', 'utf8')
  tempDirs.push(dir)
  return { userdataDir: path.join(dir, 'userdata'), sharedRuntimeDir }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fs.rm(d, { recursive: true, force: true })
  }
})

describe('Phase 1: dual-kernel Cordis services, config patch & plugin:// protocol', () => {
  it('auto-unregisters IPC RPC methods when the exposing plugin fiber disposes', async () => {
    const ctx = new Context()
    const gw = new IpcGatewayService(ctx)

    const fiber = ctx.plugin({
      name: 'temp-plugin',
      inject: ['gateway'],
      apply(pCtx) {
        pCtx.gateway.expose('temp.echo', (msg: string) => `echo:${msg}`)
      },
    })
    await fiber.await()

    expect(gw.hasMethod('temp.echo')).toBe(true)
    expect(await gw.invokeLocal('temp.echo', ['hello'])).toBe('echo:hello')

    // 销毁插件 fiber -> IPC 处理器必须自动消失
    await fiber.dispose()
    expect(gw.hasMethod('temp.echo')).toBe(false)
    await expect(gw.invokeLocal('temp.echo', ['hello'])).rejects.toThrow(/Unknown RPC method/)

    await ctx.fiber.dispose()
  })

  it('merges desk.bundle.yml + desk.patch.yml, writes atomically, and rolls back cleanly', async () => {
    const env = await makeTempEnv()
    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir: env.userdataDir,
      repoRoot: env.userdataDir,
      sharedRuntimeDir: env.sharedRuntimeDir,
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    const cfg = new ConfigPatchService(ctx)

    const initial = await cfg.getMerged()
    expect(initial.plugins['plugin-wallpaper'].enabled).toBe(true)
    expect(initial.plugins['builtin.clock-note']).toBeUndefined()
    expect(initial.plugins['builtin.tier2-monitor']).toBeUndefined()
    expect(DEFAULT_SCENE_GRAPH.nodes).toEqual([])

    await cfg.setPluginEnabled('plugin-wallpaper', false)
    const patched = await cfg.getMerged()
    expect(patched.plugins['plugin-wallpaper'].enabled).toBe(false)

    const rolled = await cfg.rollbackLastPatch()
    expect(rolled).toBe(true)
    const afterRollback = await cfg.getMerged()
    expect(afterRollback.plugins['plugin-wallpaper'].enabled).toBe(true)

    // 受限 FS 拒绝路径穿越
    await expect(cfg.scopedFsWrite('test.plugin', '../escape.txt', 'nope')).rejects.toThrow(/escapes/)
    await cfg.scopedFsWrite('test.plugin', 'notes/ok.txt', 'safe-data')
    expect(await cfg.scopedFsRead('test.plugin', 'notes/ok.txt')).toBe('safe-data')

    await ctx.fiber.dispose()
  })

  it('supports in-process host reboot (dispose + fresh Context) with zero handler leaks', async () => {
    const env = await makeTempEnv()
    const deps: HostRuntimeDeps = {
      userdataDir: env.userdataDir,
      repoRoot: env.userdataDir,
      sharedRuntimeDir: env.sharedRuntimeDir,
    }

    const ctx1 = new Context()
    ctx1.provide('hostDeps', deps)
    const gw1 = new IpcGatewayService(ctx1)
    new ConfigPatchService(ctx1)
    expect(gw1.hasMethod('config.getMerged')).toBe(true)
    await ctx1.fiber.dispose()
    expect(gw1.hasMethod('config.getMerged')).toBe(false)

    const ctx2 = new Context()
    ctx2.provide('hostDeps', deps)
    const gw2 = new IpcGatewayService(ctx2)
    new ConfigPatchService(ctx2)
    expect(gw2.hasMethod('config.getMerged')).toBe(true)
    await ctx2.fiber.dispose()
  })

  it('serves plugin:// memory-first, disk-fallback, blocks traversal, and injects CORS + CSP', async () => {
    const env = await makeTempEnv()
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: env.userdataDir,
      repoRoot: env.userdataDir,
      sharedRuntimeDir: env.sharedRuntimeDir,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    const proto = new PluginProtocolService(ctx)

    // 共享运行时检查
    const rt = await proto.resolveRequest('plugin://shared-runtime/react.js')
    expect(rt.status).toBe(200)
    expect(rt.headers['Access-Control-Allow-Origin']).toBe('*')
    expect(rt.headers['Content-Security-Policy']).toContain("default-src 'none'")

    // 内存优先覆盖磁盘
    await proto.commitPluginToDisk('demo.widget', {
      manifest: {
        id: 'demo.widget',
        name: 'Demo',
        version: '1.0.0',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: [],
      },
      sourceTsx: 'export default () => null;',
      bundleJs: 'console.log("disk")',
    })
    proto.setVirtualAsset('demo.widget', 'bundle.js', {
      data: 'console.log("memory")',
      mimeType: 'application/javascript; charset=utf-8',
    })
    const memRes = await proto.resolveRequest('plugin://demo.widget/bundle.js')
    expect(new TextDecoder().decode(memRes.body)).toBe('console.log("memory")')

    // 清空虚拟内存后回退至磁盘
    proto.clearVirtualPlugin('demo.widget')
    const diskRes = await proto.resolveRequest('plugin://demo.widget/bundle.js')
    expect(new TextDecoder().decode(diskRes.body)).toBe('console.log("disk")')

    // 拦截路径穿越
    const travRes = await proto.resolveRequest('plugin://demo.widget/../../secret.txt')
    expect([403, 404]).toContain(travRes.status)
    const directTrav = await proto.resolveRequest('plugin://demo.widget/%2e%2e/secret.txt')
    expect(directTrav.status).toBe(403)

    await ctx.fiber.dispose()
  })

  it('hot-syncs plugin enabled/disabled state when desk.patch.yml changes without restarting host', async () => {
    const env = await makeTempEnv()
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: env.userdataDir,
      repoRoot: env.userdataDir,
      sharedRuntimeDir: env.sharedRuntimeDir,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const cfg = new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    const sandboxHost = new SandboxHostService(ctx)

    await sandboxHost.registerPlugin({
      manifest: {
        id: 'demo.hot-sync-widget',
        name: 'Hot Sync Widget',
        version: '1.0.0',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 24, y: 68, w: 320, h: 240 },
        permissions: [],
        builtin: false,
      },
      sourceTsx: `import React from 'react'; export default () => <div>clock</div>;`,
      source: 'dynamic',
      enabled: true,
    })

    expect(sandboxHost.getPlugin('demo.hot-sync-widget')?.enabled).toBe(true)
    expect(sandboxHost.getPlugin('demo.hot-sync-widget')?.status).toBe('active')

    // 通过 patch 覆盖层关闭 -> 无需重启实时同步禁用插件
    await cfg.setPluginEnabled('demo.hot-sync-widget', false)
    await sandboxHost.syncEnabledFromConfig()
    expect(sandboxHost.getPlugin('demo.hot-sync-widget')?.enabled).toBe(false)
    expect(sandboxHost.getPlugin('demo.hot-sync-widget')?.status).toBe('disabled')

    // 通过 patch 覆盖层重新开启 -> 实时同步重新启用插件
    await cfg.setPluginEnabled('demo.hot-sync-widget', true)
    await sandboxHost.syncEnabledFromConfig()
    expect(sandboxHost.getPlugin('demo.hot-sync-widget')?.enabled).toBe(true)
    expect(sandboxHost.getPlugin('demo.hot-sync-widget')?.status).toBe('active')

    await ctx.fiber.dispose()
  })

  it('serializes concurrent saveScene calls without leftover .tmp files and routes os.attachDesktop through setDesktopLayerMode', async () => {
    const env = await makeTempEnv()
    const layerCalls: DesktopLayerMode[] = []
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: env.userdataDir,
      repoRoot: env.userdataDir,
      sharedRuntimeDir: env.sharedRuntimeDir,
      setDesktopLayerMode: async (mode) => {
        layerCalls.push(mode)
        return {
          supported: true,
          attached: mode !== 'detached',
          mode: mode === 'workerw' ? 'workerw-child' : mode,
          message: `layer:${mode}`,
        }
      },
    } satisfies HostRuntimeDeps)
    const gw = new IpcGatewayService(ctx)
    const cfg = new ConfigPatchService(ctx)
    new OSBridgeService(ctx)

    // 并发触发多次 saveScene：队列必须严格串行完成，且不得遗留任何 .tmp 文件
    const writes = Array.from({ length: 8 }, (_, idx) =>
      cfg.saveScene({
        ...DEFAULT_SCENE_GRAPH,
        nodes: [
          {
            id: `n-${idx}`,
            pluginId: 'demo.widget',
            x: 20 + idx * 10,
            y: 60,
            w: 300,
            h: 200,
            zIndex: 1,
            frameless: false,
            locked: false,
            visible: true,
            props: {},
          },
        ],
      })
    )
    await Promise.all(writes)

    const finalScene = await cfg.loadScene()
    expect(finalScene.nodes.map((n) => n.id)).toEqual(['n-7'])
    const files = await fs.readdir(env.userdataDir)
    expect(files.filter((f) => f.endsWith('.tmp'))).toEqual([])

    // os.attachDesktop / os.detachDesktop 统一委托给宿主 setDesktopLayerMode 状态机
    const attached = await gw.invokeLocal('os.attachDesktop', [])
    expect(attached).toMatchObject({ mode: 'workerw-child', attached: true })
    const detached = await gw.invokeLocal('os.detachDesktop', [])
    expect(detached).toMatchObject({ mode: 'bottom-lock', attached: true })
    expect(layerCalls).toEqual(['workerw', 'bottom-lock'])

    await ctx.fiber.dispose()
  })
})
