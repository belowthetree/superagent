import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'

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

    // Dispose plugin fiber -> IPC handler must disappear automatically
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
    expect(initial.plugins['builtin.clock-note'].enabled).toBe(true)

    await cfg.setPluginEnabled('builtin.clock-note', false)
    const patched = await cfg.getMerged()
    expect(patched.plugins['builtin.clock-note'].enabled).toBe(false)

    const rolled = await cfg.rollbackLastPatch()
    expect(rolled).toBe(true)
    const afterRollback = await cfg.getMerged()
    expect(afterRollback.plugins['builtin.clock-note'].enabled).toBe(true)

    // Scoped FS rejects path traversal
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

    // Shared runtime check
    const rt = await proto.resolveRequest('plugin://shared-runtime/react.js')
    expect(rt.status).toBe(200)
    expect(rt.headers['Access-Control-Allow-Origin']).toBe('*')
    expect(rt.headers['Content-Security-Policy']).toContain("default-src 'none'")

    // Memory-first overrides disk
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

    // Clearing virtual memory falls back to disk
    proto.clearVirtualPlugin('demo.widget')
    const diskRes = await proto.resolveRequest('plugin://demo.widget/bundle.js')
    expect(new TextDecoder().decode(diskRes.body)).toBe('console.log("disk")')

    // Path traversal blocked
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
        id: 'builtin.clock-note',
        name: 'Clock Note',
        version: '1.0.0',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 24, y: 68, w: 320, h: 240 },
        permissions: [],
        builtin: true,
      },
      sourceTsx: `import React from 'react'; export default () => <div>clock</div>;`,
      source: 'builtin',
      enabled: true,
    })

    expect(sandboxHost.getPlugin('builtin.clock-note')?.enabled).toBe(true)
    expect(sandboxHost.getPlugin('builtin.clock-note')?.status).toBe('active')

    // Toggle off via patch overlay -> live sync disables plugin without reboot
    await cfg.setPluginEnabled('builtin.clock-note', false)
    await sandboxHost.syncEnabledFromConfig()
    expect(sandboxHost.getPlugin('builtin.clock-note')?.enabled).toBe(false)
    expect(sandboxHost.getPlugin('builtin.clock-note')?.status).toBe('disabled')

    // Toggle back on via patch overlay -> live sync re-enables plugin
    await cfg.setPluginEnabled('builtin.clock-note', true)
    await sandboxHost.syncEnabledFromConfig()
    expect(sandboxHost.getPlugin('builtin.clock-note')?.enabled).toBe(true)
    expect(sandboxHost.getPlugin('builtin.clock-note')?.status).toBe('active')

    await ctx.fiber.dispose()
  })
})
