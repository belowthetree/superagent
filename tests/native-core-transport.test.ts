import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  NATIVE_MAX_CONTROL_PAYLOAD_BYTES,
  NATIVE_PIPE_PREFIX,
  NATIVE_PROTOCOL_VERSION,
  NativeFrameDecoder,
  NativeFramePriority,
  NativeFrameType,
  TrayBackendModeSchema,
  computeTaskbarEffectivelyVisible,
  decodeBinaryChunkPayload,
  encodeBinaryChunkPayload,
  encodeNativeFrame,
  normalizeTrayBackendMode,
  resolveNativeBackendMode,
  type NativeBootstrapConfig,
  type SessionSyncSnapshot,
} from '@superagent/shared'
import {
  BinaryBlobCollector,
  ConfigPatchService,
  IpcGatewayService,
  MockNativeTransport,
  NamedPipeTransport,
  NativeReadMirror,
  OSBridgeService,
  RestartCircuitBreaker,
  loadInprocShim,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  filterMsysFromPath,
  linkerEnvVarForTarget,
  resolveRustTargetTriple,
} from '../scripts/build-native-core.mjs'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function setupWithMockTransport(transport: MockNativeTransport) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-native-test-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })
  await transport.connect()

  const ctx = new Context()
  ctx.provide('hostDeps', {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    disableWin32Mutations: true,
    nativeBackendMode: 'rust',
    nativeTransport: transport,
  } satisfies HostRuntimeDeps)
  new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  const osBridge = new OSBridgeService(ctx)
  return { ctx, osBridge, userdataDir }
}

describe('Native binary frame protocol & backend mode resolution', () => {
  it('defaults backend mode to rust in Phase B and allows explicit legacy/fallback rollback', () => {
    expect(resolveNativeBackendMode({})).toBe('rust')
    expect(resolveNativeBackendMode({ SUPERAGENT_NATIVE_BACKEND: 'RUST' })).toBe('rust')
    expect(resolveNativeBackendMode({ SUPERAGENT_NATIVE_BACKEND: 'legacy' })).toBe('legacy')
    expect(resolveNativeBackendMode({ SUPERAGENT_NATIVE_BACKEND: 'fallback' })).toBe('legacy')
  })

  it('roundtrips all 7 frame types across partial reads and sticky packets', () => {
    const req = encodeNativeFrame({
      frameType: NativeFrameType.Req,
      priority: NativeFramePriority.Normal,
      reqId: 1,
      payload: Buffer.from(JSON.stringify({ method: 'session.sync' }), 'utf8'),
    })
    const resOk = encodeNativeFrame({
      frameType: NativeFrameType.ResOk,
      priority: NativeFramePriority.Normal,
      reqId: 1,
      payload: Buffer.from('{"ok":true}', 'utf8'),
    })
    const resErr = encodeNativeFrame({
      frameType: NativeFrameType.ResErr,
      priority: NativeFramePriority.Normal,
      reqId: 2,
      payload: Buffer.from('{"code":"err","message":"bad","retryable":false}', 'utf8'),
    })
    const ev = encodeNativeFrame({
      frameType: NativeFrameType.Event,
      priority: NativeFramePriority.High,
      reqId: 0,
      payload: Buffer.from('{"event":"hook.event","payload":{"type":"win-tap"}}', 'utf8'),
    })
    const chunkPayload = encodeBinaryChunkPayload(
      { reqId: 3, blobId: 'b1', seq: 0, isFinal: true, totalBytes: 4, mime: 'image/png' },
      Buffer.from([1, 2, 3, 4])
    )
    const bin = encodeNativeFrame({
      frameType: NativeFrameType.BinaryChunk,
      priority: NativeFramePriority.Low,
      reqId: 3,
      payload: chunkPayload,
    })
    const ts = Buffer.alloc(8)
    ts.writeBigUInt64LE(123456n, 0)
    const ping = encodeNativeFrame({
      frameType: NativeFrameType.Ping,
      priority: NativeFramePriority.High,
      reqId: 0,
      payload: ts,
    })
    const pong = encodeNativeFrame({
      frameType: NativeFrameType.Pong,
      priority: NativeFramePriority.High,
      reqId: 0,
      payload: ts,
    })

    const combined = Buffer.concat([req, resOk, resErr, ev, bin, ping, pong])
    const decoder = new NativeFrameDecoder()
    const frames = []
    for (let i = 0; i < combined.length; i += 5) {
      decoder.push(combined.subarray(i, Math.min(combined.length, i + 5)))
      let f
      while ((f = decoder.nextFrame()) !== null) {
        frames.push(f)
      }
    }
    expect(frames.map((f) => f.frameType)).toEqual([
      NativeFrameType.Req,
      NativeFrameType.ResOk,
      NativeFrameType.ResErr,
      NativeFrameType.Event,
      NativeFrameType.BinaryChunk,
      NativeFrameType.Ping,
      NativeFrameType.Pong,
    ])
    const decodedBlob = decodeBinaryChunkPayload(frames[4].payload)
    expect(decodedBlob.meta.blobId).toBe('b1')
    expect(decodedBlob.data).toEqual(Buffer.from([1, 2, 3, 4]))
  })

  it('rejects oversized control frames (> 1 MiB)', () => {
    const header = Buffer.alloc(10)
    header.writeUInt32LE(NATIVE_MAX_CONTROL_PAYLOAD_BYTES + 1, 0)
    header.writeUInt8(NativeFrameType.Req, 4)
    header.writeUInt8(NativeFramePriority.Normal, 5)
    header.writeUInt32LE(1, 6)
    const dec = new NativeFrameDecoder()
    dec.push(header)
    expect(() => dec.nextFrame()).toThrow(/too large/i)
  })
})

describe('NativeReadMirror, OSBridgeService integration, and ledger v1/v2', () => {
  it('hydrates mirror monotonically from session.sync and incremental deltas', () => {
    const mirror = new NativeReadMirror()
    const snap: SessionSyncSnapshot = {
      snapshotEpoch: 5,
      hasShellTakeoverLock: true,
      taskbarState: {
        mode: 'immersive',
        taskbarHidden: true,
        autoHideActive: true,
        autoHideChangedByUs: true,
        prevAutoHideState: 0,
        visibility: {
          hwndVisible: true,
          alpha: 0,
          clickThrough: true,
          effectivelyVisible: false,
        },
        message: 'active',
      },
      registeredAppBars: [],
      trayIcons: [],
      trayBadges: [],
      trayProgress: [],
      windowsSnapshot: [],
      foregroundHwnd: '100',
      topmostBandSnapshot: [],
      workAreas: [],
      hookConfig: {
        altTabEnabled: true,
        winDEnabled: true,
        winEEnabled: false,
        winSEnabled: true,
        winWEnabled: false,
        winTapEnabled: true,
        tilingWinEnabled: false,
        winArrowEnabled: false,
      },
      heldOverlayArms: null,
    }
    expect(mirror.applySessionSync(snap)).toBe(true)
    expect(mirror.snapshotEpoch).toBe(5)
    expect(mirror.foregroundHwnd).toBe('100')
    expect(mirror.taskbarVisibilityDetail?.effectivelyVisible).toBe(false)

    // Stale delta is ignored
    expect(mirror.applyDelta({ snapshotEpoch: 4, foregroundHwnd: '99' })).toBe(false)
    expect(mirror.foregroundHwnd).toBe('100')

    // Newer delta updates mirror
    expect(mirror.applyDelta({ snapshotEpoch: 6, foregroundHwnd: '200' })).toBe(true)
    expect(mirror.foregroundHwnd).toBe('200')
  })

  it('computes effective visibility properly for transparent click-through keep-alive', () => {
    expect(computeTaskbarEffectivelyVisible(true, 0, true)).toBe(false)
    expect(computeTaskbarEffectivelyVisible(true, 0, false)).toBe(true)
    expect(computeTaskbarEffectivelyVisible(true, 255, true)).toBe(true)
    expect(computeTaskbarEffectivelyVisible(false, 255, false)).toBe(false)
  })

  it('preserves daemon across shell.rebootHost via detach(), coalesces layoutEpoch, and bridges events', async () => {
    const transport = new MockNativeTransport()
    const { ctx, osBridge, userdataDir } = await setupWithMockTransport(transport)

    const seenAppBarCodes: number[] = []
    osBridge.setAppBarNotifyHandler((code) => seenAppBarCodes.push(code))

    const seenHookEvents: string[] = []
    osBridge.startAltTabHook('unused', (ev) => seenHookEvents.push(ev.type))
    expect(osBridge.getAltTabHookStatus().running).toBe(true)

    transport.emitMockEvent('appbar.notify', { displayId: 'primary', code: 2, lParam: 1 })
    expect(seenAppBarCodes).toEqual([2])

    transport.emitMockEvent('hook.event', { type: 'win-tap' })
    expect(seenHookEvents).toEqual(['win-tap'])

    transport.emitMockEvent('taskbar.status', {
      snapshotEpoch: 10,
      taskbarState: {
        mode: 'immersive',
        taskbarHidden: true,
        autoHideActive: true,
        autoHideChangedByUs: true,
        prevAutoHideState: 0,
        visibility: {
          hwndVisible: true,
          alpha: 0,
          clickThrough: true,
          effectivelyVisible: false,
        },
        message: 'transparent',
      },
    })
    expect(osBridge.getTaskbarVisibilityDetail()).toEqual({
      hwndVisible: true,
      alpha: 0,
      clickThrough: true,
      effectivelyVisible: false,
    })
    expect(osBridge.isPrimaryTaskbarEffectivelyVisible()).toBe(false)
    expect(osBridge.isPrimaryTaskbarVisible()).toBe(false)

    // layoutEpoch coalescing drops stale batches
    transport.fire('wm.batch', { id: 'new' }, { layoutEpoch: 10 })
    transport.fire('wm.batch', { id: 'stale' }, { layoutEpoch: 9 })
    const wmFires = transport.fired.filter((f) => f.method === 'wm.batch')
    expect(wmFires).toHaveLength(1)
    expect(wmFires[0].params).toEqual({ id: 'new' })

    // setWinDTakeoverEnabled routes through Rust hook.configure
    await osBridge.setWinDTakeoverEnabled(false)
    await osBridge.setWinDTakeoverEnabled(true)
    const hookFires = transport.fired.filter((f) => f.method === 'hook.configure')
    expect(hookFires.length).toBeGreaterThanOrEqual(2)
    expect((hookFires[hookFires.length - 2].params as { winDEnabled: boolean }).winDEnabled).toBe(false)
    expect((hookFires[hookFires.length - 1].params as { winDEnabled: boolean }).winDEnabled).toBe(true)

    // registerTopAppBar / unregisterAllTopAppBars route through Rust AppBar host
    const fakeWin = {
      isDestroyed: () => false,
      getNativeWindowHandle: () => {
        const b = Buffer.alloc(8)
        b.writeBigUInt64LE(0x12345n)
        return b
      },
    } as unknown as Electron.BrowserWindow
    const appBarRes = osBridge.registerTopAppBar(
      fakeWin,
      { x: 0, y: 0, w: 1920, h: 1080 },
      1,
      40,
      { displayId: 'primary', boundsPx: { x: 0, y: 0, w: 1920, h: 1080 } }
    )
    expect(appBarRes.ok).toBe(true)
    expect(transport.fired.some((f) => f.method === 'appbar.register')).toBe(true)
    expect(osBridge.unregisterAllTopAppBars()).toBe(true)
    expect(transport.fired.some((f) => f.method === 'appbar.unregisterAll')).toBe(true)

    // Verify v1 ledger compatibility via private read path
    await fsp.mkdir(userdataDir, { recursive: true })
    await fsp.writeFile(
      path.join(userdataDir, '.taskbar-takeover.json'),
      JSON.stringify({
        prevAutoHideState: 0,
        autoHideChangedByUs: true,
        taskbarHiddenByUs: true,
        pid: 123,
        ts: Date.now(),
      }),
      'utf8'
    )
    const v1 = (osBridge as unknown as { readPersistedTaskbarTakeover: () => { schemaVersion: number; modifiedWindows: unknown[] } | null }).readPersistedTaskbarTakeover()
    expect(v1?.schemaVersion).toBe(1)
    expect(v1?.modifiedWindows).toEqual([])

    // Hot reboot detaches WITHOUT sending taskbar.restore or shutting down daemon
    const firesBeforeReboot = transport.fired.length
    await osBridge.prepareForReboot()
    await ctx.fiber.dispose()
    expect(transport.detachCount).toBe(1)
    expect(transport.shutdownCount).toBe(0)
    expect(transport.fired.slice(firesBeforeReboot).some((f) => f.method === 'taskbar.restore')).toBe(false)
  })

  it('treats alpha=null with clickThrough=true as effectively visible in NativeReadMirror', async () => {
    const transport = new MockNativeTransport()
    const { ctx, osBridge } = await setupWithMockTransport(transport)

    transport.emitMockEvent('taskbar.status', {
      snapshotEpoch: 11,
      taskbarState: {
        mode: 'immersive',
        taskbarHidden: true,
        autoHideActive: true,
        autoHideChangedByUs: true,
        prevAutoHideState: 0,
        visibility: {
          hwndVisible: true,
          alpha: null,
          clickThrough: true,
          effectivelyVisible: computeTaskbarEffectivelyVisible(true, null, true),
        },
        message: 'colorkey-only',
      },
    })
    const detail = osBridge.getTaskbarVisibilityDetail()
    expect(detail.alpha).toBeNull()
    expect(detail.clickThrough).toBe(true)
    expect(detail.effectivelyVisible).toBe(true)

    await ctx.fiber.dispose()
  })

  it('handles BinaryChunk arrival both BEFORE and AFTER ResOk without racing', async () => {
    const collector = new BinaryBlobCollector()
    // Case 1: chunk arrives before waiter
    collector.ingest(
      { reqId: 1, blobId: 'early', totalBytes: 3, mime: 'image/png' },
      Buffer.from([1, 2, 3])
    )
    const early = await collector.waitFor('early', 200)
    expect(early?.data).toEqual(Buffer.from([1, 2, 3]))

    // Case 2: waiter registered before chunk arrives
    const pending = collector.waitFor('late', 500)
    setTimeout(() => {
      collector.ingest(
        { reqId: 2, blobId: 'late', totalBytes: 2, mime: 'image/png' },
        Buffer.from([9, 8])
      )
    }, 15)
    const late = await pending
    expect(late?.data).toEqual(Buffer.from([9, 8]))

    // OSBridgeService.getAppIcons works in both arrival orders
    const transport = new MockNativeTransport()
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    transport.mockHandler = (method, params) => {
      if (method === 'icons.extractBatch') {
        const targets = (params as { targets: string[] }).targets
        // Emit first blob BEFORE ResOk resolves
        transport.emitMockBlob(
          { reqId: 1, blobId: 'b-early', totalBytes: pngBytes.length, mime: 'image/png' },
          pngBytes
        )
        // Emit second blob AFTER ResOk resolves
        setTimeout(() => {
          transport.emitMockBlob(
            { reqId: 1, blobId: 'b-late', totalBytes: pngBytes.length, mime: 'image/png' },
            pngBytes
          )
        }, 15)
        return {
          blobs: [
            { target: targets[0], blobId: 'b-early', mime: 'image/png' },
            { target: targets[1], blobId: 'b-late', mime: 'image/png' },
          ],
        }
      }
      return { ok: true }
    }
    const { ctx, osBridge } = await setupWithMockTransport(transport)
    const icons = await osBridge.getAppIcons(['C:\\early.exe', 'C:\\late.exe'])
    const expected = `data:image/png;base64,${pngBytes.toString('base64')}`
    expect(icons['C:\\early.exe']).toBe(expected)
    expect(icons['C:\\late.exe']).toBe(expected)
    await ctx.fiber.dispose()
  })

  it('refreshes desktopAttachStatus immediately on local mode transitions and avoids stale mirror shadowing', async () => {
    const transport = new MockNativeTransport()
    transport.mockHandler = (method) => {
      if (method === 'session.sync') {
        return {
          snapshotEpoch: 2,
          hasShellTakeoverLock: true,
          desktopAttachStatus: {
            supported: true,
            attached: false,
            mode: 'detached',
            message: 'detached',
          },
          registeredAppBars: [],
          trayIcons: [],
          trayBadges: [],
          trayProgress: [],
          windowsSnapshot: [],
          foregroundHwnd: null,
          topmostBandSnapshot: [],
          workAreas: [],
          hookConfig: {
            altTabEnabled: false,
            winDEnabled: true,
            winEEnabled: false,
            winSEnabled: true,
            winWEnabled: false,
            winTapEnabled: true,
            tilingWinEnabled: false,
            winArrowEnabled: false,
          },
          heldOverlayArms: null,
        }
      }
      return { ok: true }
    }
    const { ctx, osBridge } = await setupWithMockTransport(transport)
    await osBridge.syncNativeMirror()
    expect(osBridge.getDesktopAttachStatus().mode).toBe('detached')

    const fakeWin = {
      isDestroyed: () => false,
      getNativeWindowHandle: () => {
        const b = Buffer.alloc(8)
        b.writeBigUInt64LE(0x2222n)
        return b
      },
    } as unknown as Electron.BrowserWindow

    const pinned = osBridge.pinWindowToBottom(fakeWin)
    expect(pinned.mode).toBe('bottom-lock')
    expect(pinned.attached).toBe(true)
    expect(osBridge.getDesktopAttachStatus()).toMatchObject({ mode: 'bottom-lock', attached: true })

    const attached = osBridge.attachToDesktop(fakeWin)
    expect(attached.mode).toBe('workerw-sibling')
    expect(attached.attached).toBe(true)
    expect(osBridge.getDesktopAttachStatus()).toMatchObject({ mode: 'workerw-sibling', attached: true })

    const detached = osBridge.detachFromDesktop(fakeWin)
    expect(detached.mode).toBe('detached')
    expect(detached.attached).toBe(false)
    expect(osBridge.getDesktopAttachStatus()).toMatchObject({ mode: 'detached', attached: false })

    transport.emitMockEvent('mirror.delta', {
      snapshotEpoch: 3,
      desktopAttachStatus: {
        supported: true,
        attached: true,
        mode: 'workerw-child',
        message: 'child',
      },
    })
    expect(osBridge.getDesktopAttachStatus()).toMatchObject({
      mode: 'workerw-child',
      attached: true,
      message: 'child',
    })
    await ctx.fiber.dispose()
  })

  it('caps NamedPipeTransport blobAssemblies, deduplicates seq byte counts, and clears blobs on disconnect', async () => {
    const transport = new NamedPipeTransport({
      binaryPath: 'unused.exe',
      userdataDir: os.tmpdir(),
      autoRestart: false,
    })
    const completed: Array<{ blobId: string; data: Buffer }> = []
    transport.onBinaryBlob((meta, data) => completed.push({ blobId: meta.blobId, data }))
    const feed = (opts: { reqId: number; blobId: string; seq: number; isFinal: boolean; totalBytes: number }, data: Buffer) => {
      ;(transport as unknown as { handleFrame: (f: unknown) => void }).handleFrame({
        frameType: NativeFrameType.BinaryChunk,
        priority: NativeFramePriority.Low,
        reqId: opts.reqId,
        payload: encodeBinaryChunkPayload({ ...opts, mime: 'image/png' }, data),
      })
    }

    // Duplicate seq=0 must not trigger premature completion.
    feed({ reqId: 1, blobId: 'dup', seq: 0, isFinal: false, totalBytes: 10 }, Buffer.from('hello'))
    feed({ reqId: 1, blobId: 'dup', seq: 0, isFinal: false, totalBytes: 10 }, Buffer.from('hello'))
    expect(completed).toHaveLength(0)
    feed({ reqId: 1, blobId: 'dup', seq: 1, isFinal: true, totalBytes: 10 }, Buffer.from('world'))
    expect(completed).toHaveLength(1)
    expect(completed[0].data.toString('utf8')).toBe('helloworld')

    // Incomplete blobs are capped at 64 entries (FIFO eviction).
    for (let i = 0; i < 70; i++) {
      feed({ reqId: 2, blobId: `inc-${i}`, seq: 0, isFinal: false, totalBytes: 100 }, Buffer.from('x'))
    }
    const assemblies = (transport as unknown as { blobAssemblies: Map<string, unknown> }).blobAssemblies
    expect(assemblies.size).toBe(64)
    expect(assemblies.has('inc-0')).toBe(false)
    expect(assemblies.has('inc-69')).toBe(true)

    // Unexpected disconnect and shutdown clear in-flight assemblies.
    ;(transport as unknown as { handleUnexpectedDisconnect: (r: string) => void }).handleUnexpectedDisconnect('test')
    expect(assemblies.size).toBe(0)

    feed({ reqId: 3, blobId: 'after', seq: 0, isFinal: false, totalBytes: 100 }, Buffer.from('y'))
    expect(assemblies.size).toBe(1)
    await transport.shutdown(200)
    expect(assemblies.size).toBe(0)

    // OSBridgeService clears blobCollector on transport:disconnected so waitFor resolves promptly.
    const mock = new MockNativeTransport()
    mock.mockHandler = (method, params) => {
      if (method === 'icons.extractBatch') {
        const targets = (params as { targets: string[] }).targets
        return { blobs: [{ target: targets[0], blobId: 'never-arrives', mime: 'image/png' }] }
      }
      return { ok: true }
    }
    const { ctx, osBridge } = await setupWithMockTransport(mock)
    const start = Date.now()
    const timer = setTimeout(() => mock.emitMockEvent('transport:disconnected', { reason: 'drop' }), 20)
    const icons = await osBridge.getAppIcons(['C:\\pending.exe'])
    clearTimeout(timer)
    expect(Date.now() - start).toBeLessThan(1000)
    expect(icons['C:\\pending.exe']).toBeUndefined()
    await ctx.fiber.dispose()
  })
})

describe('RestartCircuitBreaker & build-native-core helpers', () => {
  it('breaks immediately on flash crash (< 60s) and after 3 crashes within 1 hour', () => {
    let now = 1_000_000
    const flash = new RestartCircuitBreaker(() => now)
    flash.recordStart()
    now += 15_000
    const d0 = flash.recordUnexpectedExit(false)
    expect(d0.shouldRestart).toBe(false)
    expect(d0.reason).toBe('flash-crash')
    expect(flash.isBroken()).toBe(true)

    now = 1_000_000
    const cb = new RestartCircuitBreaker(() => now)
    cb.recordStart()
    now += 120_000
    expect(cb.recordUnexpectedExit(false).shouldRestart).toBe(true)

    cb.recordStart()
    now += 120_000
    expect(cb.recordUnexpectedExit(false).shouldRestart).toBe(true)

    cb.recordStart()
    now += 120_000
    const d3 = cb.recordUnexpectedExit(false)
    expect(d3.shouldRestart).toBe(false)
    expect(d3.reason).toBe('max-crashes')
    expect(cb.isBroken()).toBe(true)
  })

  it('filters MSYS2/MinGW directories out of PATH and resolves MSVC target triple', () => {
    const raw = 'C:\\Windows\\System32;D:\\mingw\\mingw64\\bin;C:\\msys64\\usr\\bin;C:\\Program Files\\Git\\usr\\bin;C:\\VS\\MSVC\\bin'
    const filtered = filterMsysFromPath(raw, ';')
    expect(filtered).toBe('C:\\Windows\\System32;C:\\VS\\MSVC\\bin')
    expect(resolveRustTargetTriple('x64')).toBe('x86_64-pc-windows-msvc')
    expect(resolveRustTargetTriple('arm64')).toBe('aarch64-pc-windows-msvc')
    expect(linkerEnvVarForTarget('x86_64-pc-windows-msvc')).toBe(
      'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER'
    )
  })
})

describe('Live sa-native-core.exe integration (zero host mutation)', () => {
  const nativeCoreExe = path.resolve(__dirname, '..', 'out', 'native', 'sa-native-core.exe')

  it.skipIf(process.platform !== 'win32' || !fs.existsSync(nativeCoreExe))(
    'reports --version and runs --shell-context clip-get cleanly',
    async () => {
      const runCli = (args: string[]) =>
        new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const child = spawn(nativeCoreExe, args, { windowsHide: true })
          let stdout = ''
          child.stdout.on('data', (d: Buffer) => {
            stdout += d.toString('utf8')
          })
          child.on('exit', (code) => resolve({ code, stdout }))
        })
      const ver = await runCli(['--version'])
      expect(ver.code).toBe(0)
      expect(JSON.parse(ver.stdout)).toMatchObject({
        name: 'sa-native-core',
        protocolVersion: NATIVE_PROTOCOL_VERSION,
      })

      const clip = await runCli(['--shell-context', 'clip-get'])
      expect(clip.code).toBe(0)
      const parsedClip = JSON.parse(clip.stdout) as { effect: string; paths: string[] }
      expect(['none', 'copy', 'cut']).toContain(parsedClip.effect)
      expect(Array.isArray(parsedClip.paths)).toBe(true)
    }
  )

  it.skipIf(process.platform !== 'win32' || !fs.existsSync(nativeCoreExe))(
    'authenticates via stdin bootstrap + Named Pipe, responds to session.sync, and exits on lifecycle.shutdown',
    async () => {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-pipe-live-'))
      tempDirs.push(dir)
      const transport = new NamedPipeTransport({
        binaryPath: nativeCoreExe,
        userdataDir: dir,
        electronPid: process.pid,
        disableShellTakeover: true,
        disableHooks: true,
        autoRestart: false,
      })
      await transport.connect()
      expect(transport.isConnected()).toBe(true)
      expect(transport.hasShellLock).toBe(false)

      const snap = await transport.request<SessionSyncSnapshot>('session.sync', {})
      expect(snap.snapshotEpoch).toBeGreaterThanOrEqual(1)
      expect(snap.hasShellTakeoverLock).toBe(false)
      expect(snap.taskbarState.mode).toBe('native')

      // Fire-and-forget (reqId = 0) skips server reply without breaking subsequent RPCs
      transport.fire('hook.resetAltTab', {})
      transport.fire('appbar.clear', {})
      const snap2 = await transport.request<SessionSyncSnapshot>('session.sync', {})
      expect(snap2.snapshotEpoch).toBeGreaterThanOrEqual(snap.snapshotEpoch)

      await transport.shutdown(1500)
      expect(transport.isConnected()).toBe(false)

      // Transport stays reusable after shutdown -> fresh connect() clears shuttingDown
      await transport.connect()
      expect(transport.isConnected()).toBe(true)
      await transport.shutdown(1500)
    }
  )

  it.skipIf(process.platform !== 'win32' || !fs.existsSync(nativeCoreExe))(
    'stays reusable after a failed hello handshake attempt',
    async () => {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-pipe-reuse-'))
      tempDirs.push(dir)
      const transport = new NamedPipeTransport({
        binaryPath: nativeCoreExe,
        userdataDir: dir,
        electronPid: process.pid,
        disableShellTakeover: true,
        disableHooks: true,
        autoRestart: false,
        quietStderr: true,
      })
      const priv = transport as unknown as {
        abortFailedConnect: () => Promise<void>
        shuttingDown: boolean
      }
      await transport.connect()
      expect(transport.isConnected()).toBe(true)
      await priv.abortFailedConnect()
      expect(priv.shuttingDown).toBe(false)
      expect(transport.isConnected()).toBe(false)
      await transport.connect()
      expect(transport.isConnected()).toBe(true)
      await transport.shutdown(1500)
    }
  )

  it.skipIf(process.platform !== 'win32' || !fs.existsSync(nativeCoreExe))(
    'rejects unauthorized token during hello handshake',
    async () => {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-pipe-auth-'))
      tempDirs.push(dir)
      const pipeName = `${NATIVE_PIPE_PREFIX}auth-${crypto.randomBytes(8).toString('hex')}`
      const cfg: NativeBootstrapConfig = {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        pipeName,
        token: crypto.randomBytes(32).toString('hex'),
        electronPid: process.pid,
        userdataDir: dir,
        disableShellTakeover: true,
        disableHooks: true,
      }
      const child = spawn(nativeCoreExe, ['--serve'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      })
      child.stdin.write(`${JSON.stringify(cfg)}\n`)
      child.stdin.end()

      const deadline = Date.now() + 4000
      let sock: net.Socket | null = null
      while (Date.now() < deadline) {
        try {
          sock = await new Promise<net.Socket>((resolve, reject) => {
            const s = net.connect(pipeName)
            s.once('error', reject)
            s.once('connect', () => {
              s.removeListener('error', reject)
              resolve(s)
            })
          })
          break
        } catch {
          await new Promise((r) => setTimeout(r, 40))
        }
      }
      expect(sock).not.toBeNull()
      sock!.write(
        encodeNativeFrame({
          frameType: NativeFrameType.Req,
          priority: NativeFramePriority.High,
          reqId: 1,
          payload: Buffer.from(
            JSON.stringify({
              method: 'hello',
              params: {
                protocolVersion: NATIVE_PROTOCOL_VERSION,
                token: 'wrong-token-00000000000000000000',
                pid: process.pid,
              },
            }),
            'utf8'
          ),
        })
      )
      const respFrame = await new Promise<ReturnType<NativeFrameDecoder['nextFrame']>>((resolve) => {
        const dec = new NativeFrameDecoder()
        sock!.on('data', (chunk: Buffer) => {
          dec.push(chunk)
          const f = dec.nextFrame()
          if (f) resolve(f)
        })
        setTimeout(() => resolve(null), 2000)
      })
      sock!.destroy()
      expect(respFrame?.frameType).toBe(NativeFrameType.ResErr)
      const exitCode = await new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) return resolve(child.exitCode)
        child.once('exit', (code) => resolve(code))
        setTimeout(() => {
          child.kill()
          resolve(null)
        }, 2000)
      })
      expect(exitCode).toBe(10)
    }
  )

  const shimNode = path.resolve(__dirname, '..', 'out', 'native', 'sa-inproc-shim.node')
  it.skipIf(process.platform !== 'win32' || !fs.existsSync(shimNode))(
    'loads sa-inproc-shim.node and runs all 5 in-process API groups safely',
    () => {
      const shim = loadInprocShim(path.resolve(__dirname, '..'))
      expect(shim).not.toBeNull()
      const wpBuf = Buffer.alloc(40, 0)
      wpBuf.writeBigUInt64LE(0x1234n, 0)
      const lParam = Buffer.alloc(8)
      lParam.writeBigUInt64LE(shim!.getBufferAddress(wpBuf), 0)
      expect(shim!.clampWindowPosToBottom(lParam, true, 0n, Buffer.alloc(0), true)).toBe(true)
      expect(wpBuf.readBigInt64LE(8)).toBe(1n)
      expect(wpBuf.readUInt32LE(32)).toBe(0x10)
      expect(shim!.getPhysicalWindowRect(0n)).toBeNull()
      expect(shim!.registerDwmThumbnail(0n, 0n)).toBe(0n)
      expect(shim!.disableDwmTransitions(0n)).toBe(false)
      const badLow = Buffer.alloc(8)
      badLow.writeBigUInt64LE(0x100n, 0)
      expect(shim!.clampWindowPosToBottom(badLow, false, 0n, Buffer.alloc(0), true)).toBe(false)
      const unaligned = Buffer.alloc(8)
      unaligned.writeBigUInt64LE(shim!.getBufferAddress(wpBuf) + 1n, 0)
      expect(shim!.clampWindowPosToBottom(unaligned, false, 0n, Buffer.alloc(0), true)).toBe(false)
      expect(shim!.signalLauncherReady(`Local\\SuperagentShimUnitTest_${process.pid}`)).toBe(true)
    }
  )

  it.skipIf(process.platform !== 'win32' || !fs.existsSync(nativeCoreExe))(
    'serves Phase B read-only RPCs (monitors, drives, apps, P2 BinaryChunk icons, files.search)',
    async () => {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-phaseb-live-'))
      tempDirs.push(dir)
      const needleFile = path.join(dir, 'phaseb-unique-needle-doc.txt')
      await fsp.writeFile(needleFile, 'ok', 'utf8')

      const transport = new NamedPipeTransport({
        binaryPath: nativeCoreExe,
        userdataDir: path.join(dir, 'userdata'),
        electronPid: process.pid,
        disableShellTakeover: true,
        disableHooks: true,
        autoRestart: false,
      })
      await transport.connect()
      const collector = new BinaryBlobCollector()
      const unsub = transport.onBinaryBlob((meta, data) => collector.ingest(meta, data))
      try {
        const snap = await transport.request<SessionSyncSnapshot>('session.sync', {})
        expect(Array.isArray(snap.monitors) && snap.monitors.length > 0).toBe(true)
        expect(snap.virtualScreenBoundsPx?.w).toBeGreaterThan(0)
        expect(snap.systemWorkAreaPx?.w).toBeGreaterThan(0)

        const drivesRes = await transport.request<{ drives: Array<{ rootPath: string; driveType: string }> }>('drives.list', {})
        expect(drivesRes.drives.length).toBeGreaterThan(0)
        expect(drivesRes.drives[0].rootPath).toBeTruthy()
        expect(drivesRes.drives[0].driveType).toBeTruthy()

        const appsRes = await transport.request<{ apps: Array<{ path: string; name: string }> }>('apps.scan', {}, { timeoutMs: 10000 })
        expect(appsRes.apps.some((a) => a.path === 'notepad.exe')).toBe(true)
        expect(appsRes.apps.some((a) => a.path.toLowerCase().startsWith('shell:appsfolder\\'))).toBe(true)

        const iconRes = await transport.request<{ blobs: Array<{ target: string; blobId: string; mime: string }> }>(
          'icons.extractBatch',
          { targets: ['notepad.exe'] },
          { timeoutMs: 8000 }
        )
        expect(iconRes.blobs.length).toBe(1)
        const blob = await collector.waitFor(iconRes.blobs[0].blobId, 3000)
        expect(blob).not.toBeNull()
        expect(blob!.data.readUInt32BE(16)).toBe(64)
        expect(blob!.data.readUInt32BE(20)).toBe(64)

        const fbSearch = await transport.request<{ backendUsed: string; items: Array<{ path: string }> }>(
          'files.search',
          { query: 'phaseb-unique-needle-doc', limit: 10, searchBackend: 'fallback', repoRoot: dir }
        )
        expect(fbSearch.backendUsed).toBe('fallback')
        expect(fbSearch.items.some((i) => i.path === needleFile)).toBe(true)

        const autoSearch = await transport.request<{ backendUsed: string; items: Array<{ path: string }> }>(
          'files.search',
          { query: 'phaseb-unique-needle-doc', limit: 10, searchBackend: 'auto', repoRoot: dir }
        )
        expect(['everything', 'windows-index', 'fallback']).toContain(autoSearch.backendUsed)

        // Phase C: tray.list returns inactive cleanly when disableShellTakeover=true (zero host mutation).
        const trayRes = await transport.request<{ ok: boolean; proxyActive: boolean; items: unknown[] }>('tray.list', {})
        expect(trayRes.ok).toBe(true)
        expect(trayRes.proxyActive).toBe(false)
        expect(trayRes.items).toEqual([])

        // Phase D: all winrt-system subsystems default to OFF (disabled, zero resident threads).
        const sysNotifyRes = await transport.request<{ available: boolean; degradedReason?: string; items: unknown[] }>('sysNotify.list', {})
        expect(sysNotifyRes.available).toBe(false)
        expect(sysNotifyRes.degradedReason).toBe('subsystem_disabled')
        expect(sysNotifyRes.items).toEqual([])

        const clipRes = await transport.request<{ ok: boolean; enabled: boolean; items: unknown[] }>('clipboardHistory.list', {})
        expect(clipRes.ok).toBe(true)
        expect(clipRes.enabled).toBe(false)
        expect(clipRes.items).toEqual([])

        const ocrBadRes = await transport.request<{ ok: boolean; error?: string }>('clipboardHistory.ocr', { imageBase64: '!!!' })
        expect(ocrBadRes.ok).toBe(false)
        expect(ocrBadRes.error).toBe('invalid_base64')
      } finally {
        unsub()
        collector.clear()
        await transport.shutdown(1500)
      }
    }
  )

  it('enforces Phase B architectural hygiene (koffi removed from runtime, kept in blacklists, line budgets)', () => {
    const root = path.resolve(__dirname, '..')
    for (const rel of ['package.json', 'packages/host-kernel/package.json', 'electron.vite.config.ts', 'scripts/package-release.mjs']) {
      expect(fs.readFileSync(path.join(root, rel), 'utf8')).not.toMatch(/\bkoffi\b/)
    }
    for (const rel of [
      'packages/host-kernel/src/services/bundle-security.ts',
      'packages/host-kernel/src/services/jit-compiler.ts',
      'scripts/superagent-pack.mjs',
    ]) {
      expect(fs.readFileSync(path.join(root, rel), 'utf8')).toMatch(/'koffi'/)
    }
    expect(fs.existsSync(path.join(root, 'packages/host-kernel/src/services/os-win32-ffi.ts'))).toBe(false)
    expect(fs.readFileSync(path.join(root, 'packages/host-kernel/src/services/os-bridge.ts'), 'utf8').split(/\r?\n/).length).toBeLessThan(800)
    expect(fs.readFileSync(path.join(root, 'native/crates/sa-inproc-shim/src/lib.rs'), 'utf8').split(/\r?\n/).length).toBeLessThan(400)
    // Phase D hygiene: koffi stays out of pnpm-workspace.yaml; tray-bridge.c, sa-tray-bridge.exe & system-tray-matcher.ts retired; zero rusqlite/libsqlite3-sys.
    expect(fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).not.toMatch(/\bkoffi\b/)
    expect(fs.existsSync(path.join(root, 'packages/host-kernel/native/tray-bridge.c'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'out/native/sa-tray-bridge.exe'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'packages/host-kernel/src/services/system-tray-matcher.ts'))).toBe(false)
    expect(fs.readFileSync(path.join(root, 'scripts/build-native-hook.mjs'), 'utf8')).not.toMatch(/tray-bridge/)
    expect(fs.readFileSync(path.join(root, 'native/Cargo.toml'), 'utf8')).not.toMatch(/rusqlite|libsqlite3-sys/)
    expect(fs.readFileSync(path.join(root, 'native/Cargo.lock'), 'utf8')).not.toMatch(/rusqlite|libsqlite3-sys/)
  })

  it('validates trayBackend schema, syncs tray snapshot mirror, and forwards start-menu-intercepted', async () => {
    expect(TrayBackendModeSchema.parse('proxy')).toBe('proxy')
    expect(TrayBackendModeSchema.parse('uia-legacy')).toBe('uia-legacy')
    expect(() => TrayBackendModeSchema.parse('invalid')).toThrow()
    expect(normalizeTrayBackendMode('uia-legacy')).toBe('uia-legacy')
    expect(normalizeTrayBackendMode('unknown')).toBe('proxy')

    const transport = new MockNativeTransport()
    const { ctx, osBridge } = await setupWithMockTransport(transport)
    const seen: string[] = []
    osBridge.startAltTabHook('unused', (ev) => seen.push(ev.type))
    transport.emitMockEvent('hook.event', { type: 'start-menu-intercepted' })
    expect(seen).toContain('start-menu-intercepted')

    transport.emitMockEvent('tray.snapshot', {
      snapshotEpoch: 20,
      trayIcons: [{ id: 'tray-1', tip: 'App' }],
      trayBadges: [{ hwnd: 1, hasOverlay: true, description: '1' }],
      trayProgress: [{ hwnd: 1, state: 2, completed: 50, total: 100 }],
    })
    expect(osBridge.nativeMirror.trayIcons).toHaveLength(1)
    expect(osBridge.nativeMirror.trayBadges).toHaveLength(1)
    expect(osBridge.nativeMirror.trayProgress).toHaveLength(1)

    // Reconnect must re-push persisted trayBackend and osdTakeover preferences.
    osBridge.setTrayBackend('uia-legacy')
    osBridge.setOsdTakeoverEnabled(true)
    const firesBeforeReconnect = transport.fired.length
    transport.emitMockEvent('transport:reconnected', { crashCount: 1 })
    await new Promise((r) => setTimeout(r, 20))
    const afterReconnect = transport.fired.slice(firesBeforeReconnect)
    expect(afterReconnect.find((f) => f.method === 'tray.setEnabled')?.params).toEqual({ enabled: false })
    expect(afterReconnect.find((f) => f.method === 'osd.configure')?.params).toEqual({ enabled: true })

    osBridge.setTrayBackend('proxy')
    osBridge.setOsdTakeoverEnabled(false)
    const firesBeforeReconnect2 = transport.fired.length
    transport.emitMockEvent('transport:reconnected', { crashCount: 2 })
    await new Promise((r) => setTimeout(r, 20))
    const afterReconnect2 = transport.fired.slice(firesBeforeReconnect2)
    expect(afterReconnect2.find((f) => f.method === 'tray.setEnabled')?.params).toEqual({ enabled: true })
    expect(afterReconnect2.find((f) => f.method === 'osd.configure')?.params).toEqual({ enabled: false })

    await ctx.fiber.dispose()
  })

  it('suspends ping ticks and resets missedPongs across OS suspend/resume', () => {
    vi.useFakeTimers()
    try {
      const transport = new NamedPipeTransport({
        binaryPath: 'missing.exe',
        userdataDir: os.tmpdir(),
        autoRestart: false,
      })
      const destroyed = vi.fn()
      const fakeSocket = {
        destroyed: false,
        write: vi.fn(),
        destroy: destroyed,
      }
      const priv = transport as unknown as {
        connected: boolean
        socket: typeof fakeSocket
        missedPongs: number
        startPingLoop: () => void
        stopPingLoop: () => void
      }
      priv.connected = true
      priv.socket = fakeSocket
      priv.startPingLoop()

      transport.setPingSuspended(true)
      vi.advanceTimersByTime(10_000)
      expect(fakeSocket.write).not.toHaveBeenCalled()
      expect(destroyed).not.toHaveBeenCalled()

      priv.missedPongs = 2
      transport.resetPingState()
      expect(priv.missedPongs).toBe(0)

      priv.missedPongs = 2
      transport.setPingSuspended(false)
      expect(priv.missedPongs).toBe(0)

      vi.advanceTimersByTime(2_100)
      expect(fakeSocket.write).toHaveBeenCalledTimes(1)
      expect(destroyed).not.toHaveBeenCalled()

      priv.stopPingLoop()
    } finally {
      vi.useRealTimers()
    }
  })
})
