import fsp from 'node:fs/promises'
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

const tempDirs: string[] = []

async function setupEnv() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-sbx-test-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const ctx = new Context()
  ctx.provide('hostDeps', {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: true,
  } satisfies HostRuntimeDeps)
  new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  const sandboxHost = new SandboxHostService(ctx)
  const osBridge = new OSBridgeService(ctx)
  return { ctx, sandboxHost, osBridge }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const BOUNDS = { x: 10, y: 20, width: 320, height: 220 }

class FakeWebContents {
  closed = false
  private destroyed = false
  getOSProcessId(): number {
    return 4242
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  close(): void {
    this.closed = true
    this.destroyed = true
  }
  forcefullyCrashRenderer(): void {
    // 空操作
  }
  send(): void {
    // 空操作
  }
  on(): void {
    // 空操作
  }
  loadURL(): Promise<void> {
    return Promise.resolve()
  }
}

interface FakeViewInstance {
  webContents: FakeWebContents
  setBackgroundColor: (color: string) => void
  setVisible: (visible: boolean) => void
  setBounds: (bounds: Electron.Rectangle) => void
}

interface FakeDesktopWindow {
  window: Electron.BrowserWindow
  added: unknown[]
  removed: unknown[]
}

async function setupTier2Env() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-tier2-display-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const windows = new Map<string, FakeDesktopWindow>()
  for (const displayId of ['display-1', 'display-2']) {
    const added: unknown[] = []
    const removed: unknown[] = []
    const window = {
      isDestroyed: () => false,
      contentView: {
        addChildView: (view: unknown) => added.push(view),
        removeChildView: (view: unknown) => removed.push(view),
      },
    } as unknown as Electron.BrowserWindow
    windows.set(displayId, { window, added, removed })
  }

  const viewInstances: FakeViewInstance[] = []
  class FakeWebContentsView implements FakeViewInstance {
    webContents = new FakeWebContents()
    constructor() {
      viewInstances.push(this)
    }
    setBackgroundColor(_color: string): void {
      // 空操作
    }
    setVisible(_visible: boolean): void {
      // 空操作
    }
    setBounds(_bounds: Electron.Rectangle): void {
      // 空操作
    }
  }

  const ctx = new Context()
  ctx.provide('hostDeps', {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: true,
    getDesktopWindow: (displayId?: string) =>
      (displayId ? windows.get(displayId)?.window : windows.get('display-1')?.window) ?? null,
  } satisfies HostRuntimeDeps)
  new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  const sandboxHost = new SandboxHostService(ctx, {
    WebContentsView: FakeWebContentsView as unknown as typeof Electron.WebContentsView,
  })
  return { ctx, sandboxHost, viewInstances, windows }
}

async function registerTier2Plugin(
  sandboxHost: SandboxHostService,
  pluginId: string
): Promise<void> {
  await sandboxHost.registerPlugin({
    manifest: {
      id: pluginId,
      name: 'Tier 2 Display Test',
      version: '1.0.0',
      tier: 2,
      mountMode: 'canvas-widget',
      defaultRect: { x: 0, y: 0, w: 320, h: 220 },
      permissions: [],
    },
    sourceTsx: `import React from 'react'; export default () => <div>t2</div>;`,
    source: 'builtin',
  })
}

describe('Phase 2/4/5: Sandbox isolation, circuit breaker, .deskp & OS bridge', () => {
  it('enforces Tier 1 node:vm timeout on infinite loops and rejects undeclared permissions', async () => {
    const { ctx, sandboxHost } = await setupEnv()

    await sandboxHost.registerPlugin({
      manifest: {
        id: 'test.vm-plugin',
        name: 'VM Test',
        version: '1.0.0',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: [],
      },
      sourceTsx: `import React from 'react'; export default () => <div>ok</div>;`,
      source: 'dynamic',
    })

    // node:vm 内的死循环会通过超时机制安全终止
    const hangRes = await sandboxHost.runTier1HostScript('test.vm-plugin', 'while (true) {}', 120)
    expect(hangRes.ok).toBe(false)
    expect(hangRes.error).toMatch(/timed out/i)

    // 权限校验阻止未声明的 clipboard.read
    await expect(
      sandboxHost.handlePluginCall('test.vm-plugin', 'clipboard.readText', [])
    ).rejects.toThrow(/Permission denied/)

    // 存储严格按 pluginId 命名空间隔离
    await sandboxHost.handlePluginCall('test.vm-plugin', 'storage.set', ['counter', 42])
    expect(await sandboxHost.handlePluginCall('test.vm-plugin', 'storage.get', ['counter'])).toBe(42)

    await ctx.fiber.dispose()
  })

  it('triggers Tier 2 watchdog circuit-breaker when heartbeats time out', async () => {
    const { ctx, sandboxHost } = await setupEnv()
    const events: string[] = []
    ctx.gateway.addEventSink((frame) => {
      if (frame.event === 'sandbox:circuit-broken') {
        events.push((frame.payload as { pluginId: string }).pluginId)
      }
    })

    await sandboxHost.registerPlugin({
      manifest: {
        id: 'test.tier2-hang',
        name: 'Tier 2 Hang Test',
        version: '1.0.0',
        tier: 2,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: [],
      },
      sourceTsx: `import React from 'react'; export default () => <div>t2</div>;`,
      source: 'builtin',
    })

    expect(sandboxHost.triggerTier2HangTest('test.tier2-hang')).toBe(true)
    sandboxHost.tickWatchdog()

    expect(events).toContain('test.tier2-hang')
    expect(sandboxHost.getPlugin('test.tier2-hang')?.status).toBe('circuit-broken')

    // 重启后恢复 active 状态
    await sandboxHost.restartPlugin('test.tier2-hang')
    expect(sandboxHost.getPlugin('test.tier2-hang')?.status).toBe('active')

    await ctx.fiber.dispose()
  })

  it('roundtrips .deskp package export and import with SHA-256 verification', async () => {
    const { ctx, sandboxHost } = await setupEnv()

    await sandboxHost.registerPlugin({
      manifest: {
        id: 'test.export-me',
        name: 'Exportable Widget',
        version: '1.2.3',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 10, y: 60, w: 280, h: 200 },
        permissions: [],
      },
      sourceTsx: `import React from 'react'; export default function W(){ return <div>hi</div>; }`,
      source: 'dynamic',
    })

    const pkg = await sandboxHost.exportDeskp('test.export-me')
    expect(pkg.format).toBe('superagent-deskp-v1')
    expect(pkg.sha256).toHaveLength(64)

    await sandboxHost.destroyPlugin('test.export-me')
    expect(sandboxHost.getPlugin('test.export-me')).toBeNull()

    const imported = await sandboxHost.importDeskp(JSON.stringify(pkg))
    expect(imported.manifest.id).toBe('test.export-me')
    expect(imported.status).toBe('active')

    // 拒绝校验和被篡改的包
    const badPkg = { ...pkg, sourceTsx: 'export default () => <div>hacked</div>;' }
    await expect(sandboxHost.importDeskp(JSON.stringify(badPkg))).rejects.toThrow(/SHA-256/)

    await ctx.fiber.dispose()
  })

  it('re-parents Tier 2 views across displays without closing webContents', async () => {
    const { ctx, sandboxHost, viewInstances, windows } = await setupTier2Env()
    await registerTier2Plugin(sandboxHost, 'test.tier2-move')

    expect(sandboxHost.mountTier2View('test.tier2-move', BOUNDS, 'display-2')).toBe(true)
    expect(viewInstances).toHaveLength(1)
    const view = viewInstances[0]
    expect(windows.get('display-2')!.added).toContain(view)

    expect(sandboxHost.mountTier2View('test.tier2-move', BOUNDS, 'display-1')).toBe(true)
    expect(viewInstances).toHaveLength(1)
    expect(windows.get('display-2')!.removed).toContain(view)
    expect(windows.get('display-1')!.added).toContain(view)
    expect(view.webContents.closed).toBe(false)
    expect(view.webContents.isDestroyed()).toBe(false)

    await ctx.fiber.dispose()
  })

  it('ignores stale unmountTier2View for old display but destroys for current display', async () => {
    const { ctx, sandboxHost, viewInstances, windows } = await setupTier2Env()
    await registerTier2Plugin(sandboxHost, 'test.tier2-unmount')

    expect(sandboxHost.mountTier2View('test.tier2-unmount', BOUNDS, 'display-2')).toBe(true)
    expect(sandboxHost.mountTier2View('test.tier2-unmount', BOUNDS, 'display-1')).toBe(true)
    const view = viewInstances[0]

    sandboxHost.unmountTier2View('test.tier2-unmount', 'display-2')
    expect(view.webContents.isDestroyed()).toBe(false)
    expect(view.webContents.closed).toBe(false)
    expect(windows.get('display-1')!.removed).not.toContain(view)

    sandboxHost.unmountTier2View('test.tier2-unmount', 'display-1')
    expect(view.webContents.closed).toBe(true)
    expect(view.webContents.isDestroyed()).toBe(true)
    expect(windows.get('display-1')!.removed).toContain(view)

    await ctx.fiber.dispose()
  })

  it('detachTier2ViewsForDisplay removes child view without closing webContents and allows reuse', async () => {
    const { ctx, sandboxHost, viewInstances, windows } = await setupTier2Env()
    await registerTier2Plugin(sandboxHost, 'test.tier2-detach')

    expect(sandboxHost.mountTier2View('test.tier2-detach', BOUNDS, 'display-2')).toBe(true)
    const view = viewInstances[0]

    expect(sandboxHost.detachTier2ViewsForDisplay('display-2')).toBe(1)
    expect(windows.get('display-2')!.removed).toContain(view)
    expect(view.webContents.closed).toBe(false)
    expect(view.webContents.isDestroyed()).toBe(false)

    expect(sandboxHost.mountTier2View('test.tier2-detach', BOUNDS, 'display-1')).toBe(true)
    expect(viewInstances).toHaveLength(1)
    expect(windows.get('display-1')!.added).toContain(view)
    expect(view.webContents.closed).toBe(false)

    await ctx.fiber.dispose()
  })

  it('loads koffi Win32 bridge on Windows and scans local applications', async () => {
    const { ctx, osBridge } = await setupEnv()
    if (process.platform === 'win32') {
      expect(osBridge.isWin32Loaded()).toBe(true)
      const wins = osBridge.listOpenWindows()
      expect(Array.isArray(wins)).toBe(true)
      // 在 Vitest 单测环境下，未 mock 的真实 OSBridgeService 必须硬拦截一切宿主机窗口写操作
      const sampleHwnd = wins[0]?.hwnd ?? '12345'
      expect(
        osBridge.applyWindowRectsBatch([{ hwnd: sampleHwnd, rect: { x: 0, y: 40, w: 600, h: 400 } }])
      ).toEqual({ applied: [], failed: [] })
      expect(
        osBridge.applyWindowStackBatch([{ hwnd: sampleHwnd, rect: { x: 0, y: 40, w: 600, h: 400 } }])
      ).toEqual({ applied: [], failed: [] })
      expect(osBridge.focusWindow(sampleHwnd)).toBe(false)
      expect(osBridge.moveWindow(sampleHwnd, { x: 0, y: 40, w: 600, h: 400 })).toBe(false)
    }
    const apps = await osBridge.scanApplications()
    expect(Array.isArray(apps)).toBe(true)
    if (process.platform === 'win32') {
      expect(apps.some((a) => a.path === 'notepad.exe')).toBe(true)
    }
    await ctx.fiber.dispose()
  })
})
