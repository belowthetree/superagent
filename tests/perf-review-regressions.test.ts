import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  EXPLORER_PREVIEW_CSP,
  IpcGatewayService,
  JitCompilerService,
  OSBridgeService,
  PluginProtocolService,
  SandboxHostService,
  createExplorerPreviewRegistry,
  ensureEsbuildBinaryPath,
  resolveEsbuildBinaryPath,
  resolveUnpackedPath,
  type HostRuntimeDeps,
  type IpcMainLike,
  type IpcSenderLike,
} from '@superagent/host-kernel'
import { FileExplorerService } from '@superagent/builtin-plugins/host'
import { AgentSessionStore } from '../packages/builtin-plugins/src/plugin-agent/session-store'
import { HostRpcService } from '../packages/client-shell/src/client-kernel'
import type { DeskHostBridge, RpcEventFrame } from '@superagent/shared'

interface PackageReleaseModule {
  shouldUnpackRelPath: (relPosix: string) => boolean
  packAppAsar: (srcDir: string, asarPath: string, unpackedDir: string) => Promise<void>
}

async function loadPackageReleaseModule(): Promise<PackageReleaseModule> {
  const spec = '../scripts/package-release.mjs'
  return (await import(spec)) as PackageReleaseModule
}

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Performance optimization review regressions (P0 / P1 / P2)', () => {
  it('P0-1: resolves esbuild binary path out of app.asar into app.asar.unpacked across win32/darwin/linux', () => {
    // 1. Windows app.asar -> app.asar.unpacked
    const winAsarEntry = 'C:\\App\\resources\\app.asar\\node_modules\\esbuild\\lib\\main.js'
    const winAsarBin = 'C:\\App\\resources\\app.asar\\node_modules\\@esbuild\\win32-x64\\esbuild.exe'
    const winUnpackedBin =
      'C:\\App\\resources\\app.asar.unpacked\\node_modules\\@esbuild\\win32-x64\\esbuild.exe'

    const winEnv: NodeJS.ProcessEnv = {}
    const resolvedWin = ensureEsbuildBinaryPath({
      platform: 'win32',
      arch: 'x64',
      env: winEnv,
      resolveEsbuildEntry: () => winAsarEntry,
      createRequireFn: () =>
        ({
          resolve: (spec: string) => {
            expect(spec).toBe('@esbuild/win32-x64/esbuild.exe')
            return winAsarBin
          },
        }) as unknown as NodeRequire,
      existsSyncFn: (p) => p === winUnpackedBin,
    })
    expect(resolvedWin).toBe(winUnpackedBin)
    expect(winEnv.ESBUILD_BINARY_PATH).toBe(winUnpackedBin)

    // 2. macOS app.asar -> app.asar.unpacked
    const macAsarEntry =
      '/Applications/superagent.app/Contents/Resources/app.asar/node_modules/esbuild/lib/main.js'
    const macAsarBin =
      '/Applications/superagent.app/Contents/Resources/app.asar/node_modules/@esbuild/darwin-arm64/bin/esbuild'
    const macUnpackedBin =
      '/Applications/superagent.app/Contents/Resources/app.asar.unpacked/node_modules/@esbuild/darwin-arm64/bin/esbuild'
    const resolvedMac = resolveEsbuildBinaryPath({
      platform: 'darwin',
      arch: 'arm64',
      resolveEsbuildEntry: () => macAsarEntry,
      createRequireFn: () =>
        ({
          resolve: (spec: string) => {
            expect(spec).toBe('@esbuild/darwin-arm64/bin/esbuild')
            return macAsarBin
          },
        }) as unknown as NodeRequire,
      existsSyncFn: (p) => p === macUnpackedBin,
    })
    expect(resolvedMac).toBe(macUnpackedBin)

    // 3. Linux app.asar -> app.asar.unpacked
    const linuxAsarEntry = '/opt/superagent/resources/app.asar/node_modules/esbuild/lib/main.js'
    const linuxAsarBin =
      '/opt/superagent/resources/app.asar/node_modules/@esbuild/linux-x64/bin/esbuild'
    const linuxUnpackedBin =
      '/opt/superagent/resources/app.asar.unpacked/node_modules/@esbuild/linux-x64/bin/esbuild'
    const resolvedLinux = resolveEsbuildBinaryPath({
      platform: 'linux',
      arch: 'x64',
      resolveEsbuildEntry: () => linuxAsarEntry,
      createRequireFn: () =>
        ({
          resolve: (spec: string) => {
            expect(spec).toBe('@esbuild/linux-x64/bin/esbuild')
            return linuxAsarBin
          },
        }) as unknown as NodeRequire,
      existsSyncFn: (p) => p === linuxUnpackedBin,
    })
    expect(resolvedLinux).toBe(linuxUnpackedBin)

    // 4. 若已显式配置 ESBUILD_BINARY_PATH 则保持不覆盖
    const presetEnv: NodeJS.ProcessEnv = { ESBUILD_BINARY_PATH: '/custom/esbuild' }
    expect(
      ensureEsbuildBinaryPath({
        env: presetEnv,
        resolveEsbuildEntry: () => {
          throw new Error('should not be called when ESBUILD_BINARY_PATH is already set')
        },
      })
    ).toBe('/custom/esbuild')

    // 5. 若 app.asar.unpacked 二进制不存在，绝不写入仍带 app.asar 的虚拟路径
    const missingEnv: NodeJS.ProcessEnv = {}
    const missingRes = ensureEsbuildBinaryPath({
      platform: 'win32',
      arch: 'x64',
      env: missingEnv,
      resolveEsbuildEntry: () => winAsarEntry,
      createRequireFn: () =>
        ({
          resolve: () => winAsarBin,
        }) as unknown as NodeRequire,
      existsSyncFn: () => false,
    })
    expect(missingRes).toBeNull()
    expect(missingEnv.ESBUILD_BINARY_PATH).toBeUndefined()
  })

  it('P0-2: unpacks out/worker/tier2-worker.js in package-release and passes unpacked workerDir to utilityProcess.fork', async () => {
    const { shouldUnpackRelPath, packAppAsar } = await loadPackageReleaseModule()
    expect(shouldUnpackRelPath('out/worker')).toBe(true)
    expect(shouldUnpackRelPath('out/worker/tier2-worker.js')).toBe(true)
    expect(shouldUnpackRelPath('out/main/bootstrap.js')).toBe(false)

    // 实测 packAppAsar：out/worker/tier2-worker.js 物理落入 app.asar.unpacked，而 out/main/bootstrap.js 留在 app.asar 内
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-asar-worker-'))
    tempDirs.push(dir)
    const stageAppDir = path.join(dir, 'stage-app')
    await fsp.mkdir(path.join(stageAppDir, 'out', 'main'), { recursive: true })
    await fsp.mkdir(path.join(stageAppDir, 'out', 'worker'), { recursive: true })
    await fsp.writeFile(path.join(stageAppDir, 'out', 'main', 'bootstrap.js'), 'console.log("main")', 'utf8')
    await fsp.writeFile(
      path.join(stageAppDir, 'out', 'worker', 'tier2-worker.js'),
      'console.log("worker")',
      'utf8'
    )

    const resourcesDir = path.join(dir, 'resources')
    await fsp.mkdir(resourcesDir, { recursive: true })
    const asarPath = path.join(resourcesDir, 'app.asar')
    const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked')
    await packAppAsar(stageAppDir, asarPath, unpackedDir)

    const unpackedWorker = path.join(unpackedDir, 'out', 'worker', 'tier2-worker.js')
    expect(fs.existsSync(asarPath)).toBe(true)
    expect(fs.existsSync(unpackedWorker)).toBe(true)
    expect(fs.existsSync(path.join(unpackedDir, 'out', 'main', 'bootstrap.js'))).toBe(false)

    // resolveUnpackedPath 将 app.asar 内的路径映射为物理 app.asar.unpacked 路径
    const virtualWorkerInAsar = path.join(asarPath, 'out', 'worker', 'tier2-worker.js')
    expect(resolveUnpackedPath(virtualWorkerInAsar)).toBe(unpackedWorker)

    // SandboxHostService.mountTier2View 即使收到虚拟 app.asar 路径也会解包，并仅对最小 workerDir 开放 --allow-fs-read
    const forkCalls: Array<{ modulePath: string; options: Electron.ForkOptions | undefined }> = []
    class FakeWebContentsView {
      webContents = {
        getOSProcessId: () => 5150,
        isDestroyed: () => false,
        close: () => undefined,
        forcefullyCrashRenderer: () => undefined,
        send: () => undefined,
        on: () => undefined,
        loadURL: () => Promise.resolve(),
      }
      setBackgroundColor(): void {}
      setVisible(): void {}
      setBounds(): void {}
    }

    const ctx = new Context()
    activeContexts.push(ctx)
    const sharedRuntimeDir = path.join(dir, 'shared-runtime')
    await fsp.mkdir(sharedRuntimeDir, { recursive: true })
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir,
      tier2WorkerPath: virtualWorkerInAsar,
      autoGrantPermissions: true,
      getDesktopWindow: () =>
        ({
          isDestroyed: () => false,
          contentView: { addChildView: () => undefined, removeChildView: () => undefined },
        }) as unknown as Electron.BrowserWindow,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    const sandboxHost = new SandboxHostService(ctx, {
      WebContentsView: FakeWebContentsView as unknown as typeof Electron.WebContentsView,
      utilityProcess: {
        fork: (modulePath: string, _args?: string[], options?: Electron.ForkOptions) => {
          forkCalls.push({ modulePath, options })
          return {
            pid: 9999,
            on: () => undefined,
            postMessage: () => undefined,
            kill: () => true,
          } as unknown as Electron.UtilityProcess
        },
      } as unknown as typeof Electron.utilityProcess,
    })

    await sandboxHost.registerPlugin({
      manifest: {
        id: 'tier2.asar.worker',
        name: 'Tier2 Asar Worker Test',
        version: '1.0.0',
        tier: 2,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: [],
      },
      sourceTsx: 'import React from "react"; export default () => null;',
      hostJs: 'emitBus("demo:topic", { ok: true });',
      source: 'builtin',
    })

    const mounted = sandboxHost.mountTier2View(
      'tier2.asar.worker',
      { x: 0, y: 0, width: 300, height: 200 },
      'display-1',
      true
    )
    expect(mounted).toBe(true)
    expect(forkCalls).toHaveLength(1)
    expect(forkCalls[0].modulePath).toBe(unpackedWorker)
    expect(forkCalls[0].options?.execArgv).toEqual([
      '--permission',
      `--allow-fs-read=${path.dirname(unpackedWorker)}`,
    ])
    expect(forkCalls[0].options?.execArgv?.some((arg) => /([\\/])app\.asar(?:$|[\\/])/i.test(arg))).toBe(
      false
    )
  })

  it('P1-3: client index.html CSP allows sa-preview:, previewUrl busts cache on file edits, and sa-preview enforces security headers + header allowlist', async () => {
    const indexHtml = await fsp.readFile(
      path.resolve(__dirname, '../packages/client-shell/index.html'),
      'utf8'
    )
    expect(indexHtml).toMatch(/img-src\s+[^;]*\bsa-preview:/)
    expect(indexHtml).toMatch(/media-src\s+'self'\s+data:\s+blob:\s+sa-preview:;/)

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-preview-test-'))
    tempDirs.push(dir)
    const imgPath = path.join(dir, 'sample.png')
    await fsp.writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]))

    const registry = createExplorerPreviewRegistry(16)
    const ctx = new Context()
    activeContexts.push(ctx)
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      registerExplorerPreviewFile: (fp, mime) => registry.registerFile(fp, mime),
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new OSBridgeService(ctx)
    const explorer = new FileExplorerService(ctx)

    const previewV1 = await explorer.previewFile(imgPath)
    expect(previewV1.kind).toBe('image')
    expect(previewV1.previewUrl).toMatch(/^sa-preview:\/\/media\/[0-9a-f]+\?v=\d+-5$/)

    // 修改同一磁盘文件的内容（size 5 -> 9）后重新预览，版本号查询串必须变化以击穿 Blink MemoryCache
    await fsp.writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04, 0x05]))
    const previewV2 = await explorer.previewFile(imgPath)
    expect(previewV2.previewUrl).toMatch(/^sa-preview:\/\/media\/[0-9a-f]+\?v=\d+-9$/)
    expect(previewV2.previewUrl).not.toBe(previewV1.previewUrl)

    // 验证 sa-preview 协议处理器忽略 ?v=... 查询串正确解析 token，且仅透传白名单请求头、注入安全响应头
    const forwardedHeaderMap = new Map<string, string>()
    const req = new Request(previewV2.previewUrl!, {
      headers: {
        range: 'bytes=0-3',
        cookie: 'secret=123',
        authorization: 'Bearer hidden',
        'x-custom-leak': 'nope',
      },
    })
    const res = await registry.handleRequest(req, async (_url, init) => {
      new Headers(init?.headers).forEach((value, key) => {
        forwardedHeaderMap.set(key.toLowerCase(), value)
      })
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        statusText: 'Partial Content',
      })
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toBe(EXPLORER_PREVIEW_CSP)
    expect(forwardedHeaderMap.get('range')).toBe('bytes=0-3')
    expect(forwardedHeaderMap.has('cookie')).toBe(false)
    expect(forwardedHeaderMap.has('authorization')).toBe(false)
    expect(forwardedHeaderMap.has('x-custom-leak')).toBe(false)
  })

  it('P1-4 & P1-5: AgentPanel routes all draft resets through flushDraftImmediate and OverlayApp keys SuspenseMountProbe + wraps LazyChunkErrorBoundary', async () => {
    const agentPanelSrc = await fsp.readFile(
      path.resolve(__dirname, '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'),
      'utf8'
    )
    const setDraftLines = agentPanelSrc
      .split(/\r?\n/)
      .map((line, idx) => ({ line: line.trim(), lineNo: idx + 1 }))
      .filter(({ line }) => /\bsetDraft\s*\(/.test(line))
    // 仅允许 flushDraftImmediate、scheduleStreamingDraftCommit 及 active 恢复 useEffect 内部共 4 处受控调用
    expect(setDraftLines).toHaveLength(4)
    expect(setDraftLines.every(({ line }) => !line.includes('setDraft(null)') && !line.includes('setDraft({'))).toBe(
      true
    )

    const appSrc = await fsp.readFile(
      path.resolve(__dirname, '../packages/client-shell/src/App.tsx'),
      'utf8'
    )
    expect(appSrc).toContain(
      'const suspenseProbeKey = `${view ?? \'passive\'}:${snapPreview.active}:${focusBorder.active}`'
    )
    expect(appSrc).toContain('<SuspenseMountProbe key={suspenseProbeKey} onMounted={handleSuspenseMounted} />')
    expect(appSrc).toContain('<LazyChunkErrorBoundary resetKey={suspenseProbeKey}')
  })

  it('P2-7: HostRpcService flushes initial empty subscription set and re-syncs after host:rebooted (which IpcGatewayService always delivers)', async () => {
    // 模拟 Electron ipcMain <-> preload bridge 端到端订阅通道
    let currentSetSubsListener: ((ev: { sender?: IpcSenderLike }, rawEvents: unknown) => void) | null = null
    const makeIpcMain = (): IpcMainLike => ({
      handle: () => undefined,
      removeHandler: () => undefined,
      on: (channel, listener) => {
        if (channel === 'cordis:set-subs') {
          currentSetSubsListener = listener
        }
      },
      removeListener: (channel, listener) => {
        if (channel === 'cordis:set-subs' && currentSetSubsListener === listener) {
          currentSetSubsListener = null
        }
      },
    })

    const receivedFrames: RpcEventFrame[] = []
    let bridgeEventCallback: ((frame: RpcEventFrame) => void) | null = null
    const setSubsHistory: string[][] = []

    const sender: IpcSenderLike = {
      id: 77,
      isDestroyed: () => false,
    }

    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        id: 77,
        isDestroyed: () => false,
        send: (_channel: string, frame: RpcEventFrame) => {
          receivedFrames.push(frame)
          bridgeEventCallback?.(frame)
        },
      },
    } as unknown as Electron.BrowserWindow

    const hostCtx1 = new Context()
    activeContexts.push(hostCtx1)
    hostCtx1.provide('hostDeps', {
      userdataDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      sharedRuntimeDir: os.tmpdir(),
      getAllWindows: () => [fakeWin],
    } satisfies HostRuntimeDeps)
    const gw1 = new IpcGatewayService(hostCtx1, makeIpcMain())

    const bridge: DeskHostBridge = {
      invoke: async () => undefined as never,
      onEvent: (cb) => {
        bridgeEventCallback = cb
        return () => {
          bridgeEventCallback = null
        }
      },
      setSubscribedEvents: (events) => {
        setSubsHistory.push([...events])
        currentSetSubsListener?.({ sender }, events)
      },
      sendHeartbeat: () => undefined,
      getWindowRole: () => 'parked-window',
      setOverlayInteractive: async () => undefined,
    }

    const clientCtx = new Context()
    activeContexts.push(clientCtx)
    const rpc = new HostRpcService(clientCtx, bridge)

    // 1. 构造时即使无任何监听器，也必须首次上报空订阅集 `[]`
    expect(setSubsHistory).toEqual([[]])
    gw1.broadcast('agent:stream', { delta: 'ignored' })
    expect(receivedFrames).toHaveLength(0)

    // 2. 订阅 `wm:state`（注意故意不订阅 `host:rebooted`）
    const wmPayloads: unknown[] = []
    rpc.on('wm:state', (p) => wmPayloads.push(p))
    expect(setSubsHistory).toEqual([[], ['wm:state']])

    gw1.broadcast('wm:state', { mode: 'tiling' })
    gw1.broadcast('agent:stream', { delta: 'still-ignored' })
    expect(wmPayloads).toEqual([{ mode: 'tiling' }])
    expect(receivedFrames.map((f) => f.event)).toEqual(['wm:state'])

    // 3. 即使窗口未订阅 `host:rebooted`，主进程网关也始终放行 `host:rebooted`
    // 模拟进程内热重启：销毁旧 hostCtx1，创建全新 hostCtx2 + gw2 并广播 `host:rebooted`
    await hostCtx1.fiber.dispose()
    const hostCtx2 = new Context()
    activeContexts.push(hostCtx2)
    hostCtx2.provide('hostDeps', {
      userdataDir: os.tmpdir(),
      repoRoot: os.tmpdir(),
      sharedRuntimeDir: os.tmpdir(),
      getAllWindows: () => [fakeWin],
    } satisfies HostRuntimeDeps)
    const gw2 = new IpcGatewayService(hostCtx2, makeIpcMain())

    gw2.broadcast('host:rebooted', { ts: 123 })
    // 客户端收到 host:rebooted 后自动向新 gw2 重新上报 `['wm:state']`
    expect(setSubsHistory).toEqual([[], ['wm:state'], ['wm:state']])

    // 验证新 gw2 已恢复精确过滤：放行 `wm:state`，拦截未订阅的 `agent:stream`
    receivedFrames.length = 0
    gw2.broadcast('agent:stream', { delta: 'filtered-after-reboot' })
    gw2.broadcast('wm:state', { mode: 'agent-deck' })
    expect(receivedFrames.map((f) => f.event)).toEqual(['wm:state'])
  })

  it('P2-8: AgentSessionStore deduplicates ok tool results on disk while preserving non-ok (error/denied) tool results across reload', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-session-sym-'))
    tempDirs.push(dir)
    const store1 = new AgentSessionStore(dir)
    const session = await store1.createSession({ title: 'Tool symmetry test' })

    const okCall = {
      id: 'call-ok',
      name: 'os__list_windows',
      source: 'builtin' as const,
      risk: 'read' as const,
      args: '{}',
      status: 'ok' as const,
      result: 'window-list-output',
    }
    const errCall = {
      id: 'call-err',
      name: 'os__focus_window',
      source: 'builtin' as const,
      risk: 'read' as const,
      args: '{"hwnd":999}',
      status: 'error' as const,
      result: 'Error: Invalid window handle 999',
    }
    const deniedCall = {
      id: 'call-denied',
      name: 'widget__remove',
      source: 'builtin' as const,
      risk: 'read' as const,
      args: '{"id":"x"}',
      status: 'denied' as const,
      result: 'User denied tool execution',
    }

    await store1.appendMessage(session.id, {
      role: 'assistant',
      content: 'Running tools',
      toolCalls: [okCall, errCall, deniedCall],
      blocks: [
        { kind: 'tool-call', toolCall: { ...okCall } },
        { kind: 'tool-call', toolCall: { ...errCall } },
        { kind: 'tool-call', toolCall: { ...deniedCall } },
      ],
    })
    await store1.appendMessage(session.id, {
      role: 'tool',
      toolCallId: 'call-ok',
      toolName: 'os__list_windows',
      content: 'window-list-output',
    })
    await store1.appendMessage(session.id, {
      role: 'tool',
      toolCallId: 'call-err',
      toolName: 'os__focus_window',
      content: 'Error: Invalid window handle 999',
    })
    await store1.appendMessage(session.id, {
      role: 'tool',
      toolCallId: 'call-denied',
      toolName: 'widget__remove',
      content: 'User denied tool execution',
    })

    // 检查原始落盘 JSON：ok 状态已瘦身去重，而 error / denied 状态的 result 保留在磁盘上不丢失
    const rawDisk = JSON.parse(
      await fsp.readFile(path.join(dir, 'agent', 'sessions', `${session.id}.json`), 'utf8')
    )
    const diskAssistant = rawDisk.messages[0]
    expect(diskAssistant.blocks[0].toolCall.result).toBeUndefined()
    expect(diskAssistant.toolCalls[0].result).toBeUndefined()
    expect(diskAssistant.blocks[1].toolCall.result).toBe('Error: Invalid window handle 999')
    expect(diskAssistant.toolCalls[1].result).toBe('Error: Invalid window handle 999')
    expect(diskAssistant.blocks[2].toolCall.result).toBe('User denied tool execution')
    expect(diskAssistant.toolCalls[2].result).toBe('User denied tool execution')

    // 用全新的 AgentSessionStore 从磁盘重新加载还原，验证所有三种状态的 result 均完整无损
    const store2 = new AgentSessionStore(dir)
    const reloaded = await store2.getSession(session.id)
    const hydratedAssistant = reloaded?.messages[0]
    expect(hydratedAssistant?.toolCalls?.map((t) => t.result)).toEqual([
      'window-list-output',
      'Error: Invalid window handle 999',
      'User denied tool execution',
    ])
    expect(
      hydratedAssistant?.blocks?.map((b) => (b.kind === 'tool-call' ? b.toolCall.result : null))
    ).toEqual([
      'window-list-output',
      'Error: Invalid window handle 999',
      'User denied tool execution',
    ])
  })

  it('P2-9: ConfigPatchService isolates storageGet / storageSet memory cache from external object mutations', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-storage-clone-'))
    tempDirs.push(dir)
    const ctx = new Context()
    activeContexts.push(ctx)
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const cfg = new ConfigPatchService(ctx)

    const payload = { nested: { count: 1 }, tags: ['alpha'] }
    await cfg.storageSet('demo.widget', 'state', payload)

    // 外部修改写入前对象引用，不应污染缓存
    payload.nested.count = 999
    payload.tags.push('corrupted-input')

    const read1 = (await cfg.storageGet('demo.widget', 'state')) as typeof payload
    expect(read1).toEqual({ nested: { count: 1 }, tags: ['alpha'] })

    // 外部修改读取返回的对象引用，不应污染后续读取
    read1.nested.count = 888
    read1.tags.push('corrupted-output')

    const read2 = await cfg.storageGet('demo.widget', 'state')
    expect(read2).toEqual({ nested: { count: 1 }, tags: ['alpha'] })
  })
})
