import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  EXPLORER_PREVIEW_CSP,
  EdgeDockManagerService,
  IpcGatewayService,
  JitCompilerService,
  NotificationCenterService,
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
import { AgentService, FileExplorerService, LlmRouterService } from '@superagent/builtin-plugins/host'
import { AgentSessionStore } from '../packages/builtin-plugins/src/plugin-agent/session-store'
import {
  buildConversationTurns,
  stabilizeConversationEntries,
} from '../packages/builtin-plugins/src/plugin-agent/conversation-model'
import { HostRpcService } from '../packages/client-shell/src/client-kernel'
import {
  DEFAULT_SEARCH_ROUTER_ID,
  NOTIFICATION_SLOT_ID,
  type AgentSessionMessage,
  type DeskHostBridge,
  type RpcEventFrame,
} from '@superagent/shared'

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
      'const suspenseProbeKey = `${view ?? \'passive\'}:${hasSystemModal}:${snapPreview.active}:${focusBorder.active}`'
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

  it('Completion-lag fix 1: EdgeDock prewarmSlot reuses hidden window, broadcasts notification state before syncEdgeDock, skips duplicate raiseWindowTopmost, and waits for ready-to-show on cold open', async () => {
    class MockWebContents extends EventEmitter {
      destroyed = false
      isDestroyed() {
        return this.destroyed
      }
      send() {}
    }
    class MockBrowserWindow extends EventEmitter {
      static instances: MockBrowserWindow[] = []
      bounds = { x: 0, y: 0, width: 100, height: 100 }
      destroyed = false
      visible = false
      showInactiveCalls = 0
      focusCalls = 0
      webContents = new MockWebContents()
      constructor(opts: Record<string, unknown>) {
        super()
        this.bounds = {
          x: Number(opts.x ?? 0),
          y: Number(opts.y ?? 0),
          width: Number(opts.width ?? 100),
          height: Number(opts.height ?? 100),
        }
        MockBrowserWindow.instances.push(this)
      }
      setBounds(r: { x: number; y: number; width: number; height: number }) {
        this.bounds = { ...r }
      }
      getBounds() {
        return { ...this.bounds }
      }
      setMenu() {}
      setMenuBarVisibility() {}
      setMinimumSize() {}
      setAlwaysOnTop() {}
      setIgnoreMouseEvents() {}
      show() {
        this.visible = true
      }
      showInactive() {
        this.visible = true
        this.showInactiveCalls += 1
      }
      hide() {
        this.visible = false
      }
      focus() {
        this.focusCalls += 1
      }
      blur() {
        this.emit('blur')
      }
      isFocused() {
        return false
      }
      isDestroyed() {
        return this.destroyed
      }
      destroy() {
        this.destroyed = true
        this.visible = false
        this.webContents.destroyed = true
        this.emit('closed')
      }
    }

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-notif-prewarm-'))
    tempDirs.push(dir)
    const raiseCalls: unknown[] = []
    const eventOrder: string[] = []
    let deferReady = false
    let pendingReadyWin: MockBrowserWindow | null = null

    const ctx = new Context()
    activeContexts.push(ctx)
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      autoGrantPermissions: true,
      disableWin32Mutations: true,
      isTopbarVisibleOnDisplay: () => true,
      isDisplayShellReady: () => true,
      listDisplays: () => [
        {
          id: 'primary',
          displayKey: 'd-primary',
          isPrimary: true,
          boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
          workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
          boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
          workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
          scaleFactor: 1,
        },
      ],
    } satisfies HostRuntimeDeps)
    ctx.provide('osBridge', {
      raiseWindowTopmost: (win: object) => {
        raiseCalls.push(win)
        return true
      },
      isDisplayCoveredByFullscreenWindow: () => false,
      getWindowHandleString: () => '101',
      setOverlayClickCatcher: () => {},
    } as never)

    const gw = new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    const edgeDock = new EdgeDockManagerService(ctx, {
      BrowserWindow: MockBrowserWindow as never,
      screen: { getCursorScreenPoint: () => ({ x: 0, y: 800 }) },
      loadWindowUrl: (win) => {
        if (deferReady) {
          pendingReadyWin = win as unknown as MockBrowserWindow
        } else {
          win.emit('ready-to-show')
          win.webContents.emit('did-finish-load')
        }
      },
    })
    const notifications = new NotificationCenterService(ctx)

    // Initial state remains lazy/uncreated (preserves phase30 startup invariant)
    expect(edgeDock.getWindow(NOTIFICATION_SLOT_ID)).toBeNull()

    // Explicit idle prewarm creates a hidden window with 0 showInactive calls
    expect(edgeDock.prewarmSlot(NOTIFICATION_SLOT_ID)).toBe(true)
    const prewarmedWin = edgeDock.getWindow(NOTIFICATION_SLOT_ID) as unknown as MockBrowserWindow
    expect(prewarmedWin).toBeTruthy()
    expect(prewarmedWin.visible).toBe(false)
    expect(prewarmedWin.showInactiveCalls).toBe(0)
    expect(edgeDock.getState(NOTIFICATION_SLOT_ID)?.phase).toBe('peek')
    expect(edgeDock.getState(NOTIFICATION_SLOT_ID)?.idleVisibility).toBe('hidden')

    const origBroadcast = gw.broadcast.bind(gw)
    const origPresent = edgeDock.presentSlot.bind(edgeDock)
    vi.spyOn(gw, 'broadcast').mockImplementation(((ev: string, payload: unknown) => {
      if (ev === 'notifications:state') eventOrder.push('notifications:state')
      return origBroadcast(ev, payload)
    }) as typeof gw.broadcast)
    vi.spyOn(edgeDock, 'presentSlot').mockImplementation((slotId, opts) => {
      if (slotId === NOTIFICATION_SLOT_ID) eventOrder.push('presentSlot')
      return origPresent(slotId, opts)
    })

    // First notify reuses prewarmed window, broadcasts state first, calls showInactive & raiseWindowTopmost once
    raiseCalls.length = 0
    notifications.notify({
      routerId: DEFAULT_SEARCH_ROUTER_ID,
      title: '完成通知',
      message: '已复用预热窗口',
      displayMode: 'transient',
      durationMs: 3000,
    })
    expect(MockBrowserWindow.instances).toHaveLength(1)
    expect(eventOrder).toEqual(['notifications:state', 'presentSlot'])
    expect(prewarmedWin.visible).toBe(true)
    expect(prewarmedWin.showInactiveCalls).toBe(1)
    expect(prewarmedWin.focusCalls).toBe(0)
    expect(raiseCalls).toHaveLength(1)

    // Cold open with async ready-to-show waits before calling showInactive
    deferReady = true
    edgeDock.unregisterBuiltinSlot(NOTIFICATION_SLOT_ID)
    edgeDock.registerBuiltinSlot({
      slotId: 'test.cold-async',
      slotKind: 'plugin',
      config: {
        edge: 'top',
        width: 320,
        height: 180,
        peekWidth: 96,
        peekHeight: 10,
        peekLabel: 'Cold',
        order: 0,
        hoverDelayMs: 0,
        hideDelayMs: 200,
        pinnable: false,
      },
      idleVisibility: 'hidden',
      presentMode: 'transient',
    })
    expect(
      edgeDock.presentSlot('test.cold-async', {
        presentMode: 'transient',
        idleVisibility: 'hidden',
        open: true,
        focus: false,
      })
    ).toBe(true)
    const coldWin = edgeDock.getWindow('test.cold-async') as unknown as MockBrowserWindow
    expect(coldWin).toBe(pendingReadyWin)
    expect(coldWin.showInactiveCalls).toBe(0)
    expect(coldWin.visible).toBe(false)
    coldWin.emit('ready-to-show')
    expect(coldWin.showInactiveCalls).toBe(1)
    expect(coldWin.visible).toBe(true)
    await notifications.flushPersist()
  })

  it('Completion-lag fix 2: combines assistant persist + unread mark into one session file write and skips no-op markSessionUnread', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-single-write-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')
    await fsp.mkdir(userdataDir, { recursive: true })

    const ctx = new Context()
    activeContexts.push(ctx)
    ctx.provide('hostDeps', {
      userdataDir,
      repoRoot: dir,
      sharedRuntimeDir: dir,
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    new LlmRouterService(ctx)
    const agent = new AgentService(ctx)

    agent.registerRuntime({
      id: 'fast-ext',
      label: 'FastExt',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit) => {
        emit({
          type: 'text-delta',
          sessionId: req.sessionId,
          runId: req.runId,
          delta: 'final reply',
          ts: Date.now(),
        })
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'fast-ext',
          finalText: 'final reply',
          steps: 1,
          ts: Date.now(),
        })
      },
    })

    const ses = await agent.createSession({
      title: 'SingleWrite',
      runtimeId: 'fast-ext',
      providerKind: 'acp',
      providerId: 'fast-ext',
    })
    const sessionJsonPath = path.join(userdataDir, 'agent', 'sessions', `${ses.id}.json`)

    let sessionWrites = 0
    let writesAfterUser = 0
    let userMsgSeen = false
    const origRename = fsp.rename.bind(fsp)
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation(async (oldP, newP) => {
      if (String(newP) === sessionJsonPath) {
        sessionWrites += 1
        if (userMsgSeen) writesAfterUser += 1
      }
      return origRename(oldP, newP)
    })
    const markUnreadSpy = vi.spyOn(agent.sessionStore, 'markSessionUnread')
    const unreadEvents: string[] = []
    ctx.on('agent:sessions-updated', (ev) => {
      if (ev.reason === 'unread-changed' && ev.sessionId === ses.id) {
        unreadEvents.push(ev.sessionId)
      }
    })

    const runDonePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('run-done timeout')), 4000)
      const off = ctx.on('agent:event', (ev) => {
        if (ev.sessionId === ses.id && ev.type === 'run-start') {
          userMsgSeen = true
        }
        if (ev.sessionId === ses.id && ev.type === 'run-done') {
          clearTimeout(timer)
          off()
          resolve()
        }
      })
    })

    await agent.sendMessage({ sessionId: ses.id, prompt: 'hello', runtimeId: 'fast-ext' })
    await runDonePromise
    renameSpy.mockRestore()

    // Completion writes assistant message + unread=true in ONE single atomic rename
    expect(writesAfterUser).toBe(1)
    expect(sessionWrites).toBe(2)
    expect(markUnreadSpy).not.toHaveBeenCalled()
    expect(unreadEvents).toEqual([ses.id])
    expect((await agent.sessionStore.getSessionMeta(ses.id))?.unread).toBe(true)

    // No-op markSessionUnread(id, true) performs zero disk writes
    let noopWrites = 0
    const renameSpy2 = vi.spyOn(fsp, 'rename').mockImplementation(async (oldP, newP) => {
      if (String(newP) === sessionJsonPath) noopWrites += 1
      return origRename(oldP, newP)
    })
    const meta = await agent.sessionStore.markSessionUnread(ses.id, true)
    renameSpy2.mockRestore()
    expect(meta?.unread).toBe(true)
    expect(noopWrites).toBe(0)
  })

  it('Completion-lag fix 3: stabilizeConversationEntries preserves references for unchanged turns and replaces mutated turns', () => {
    const baseMessages: AgentSessionMessage[] = [
      { id: 'u1', role: 'user', content: 'first', createdAt: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'answer 1',
        createdAt: 2,
        blocks: [
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc1',
              name: 'read_file',
              source: 'builtin',
              risk: 'read',
              args: {},
              status: 'running',
            },
          },
          { kind: 'text', id: 'tx1', text: 'answer 1' },
        ],
      },
      { id: 'u2', role: 'user', content: 'second', createdAt: 3 },
      { id: 'a2', role: 'assistant', content: 'answer 2', createdAt: 4 },
    ]

    const prev = buildConversationTurns(baseMessages)
    // Identical list returns exact same array reference
    const same = stabilizeConversationEntries(prev, buildConversationTurns([...baseMessages]))
    expect(same).toBe(prev)

    // Appending Turn 3 keeps exact object identity for Turns 1 & 2
    const appended = stabilizeConversationEntries(
      prev,
      buildConversationTurns([
        ...baseMessages,
        { id: 'u3', role: 'user', content: 'third', createdAt: 5 },
        { id: 'a3', role: 'assistant', content: 'answer 3', createdAt: 6 },
      ])
    )
    expect(appended).toHaveLength(3)
    expect(appended[0]).toBe(prev[0])
    expect(appended[1]).toBe(prev[1])

    // Mutating tool-call status in Turn 1 replaces Turn 1 while keeping Turn 2 identical
    const mutatedMessages: AgentSessionMessage[] = baseMessages.map((m) =>
      m.id === 'a1'
        ? {
            ...m,
            blocks: [
              {
                kind: 'tool-call',
                toolCall: {
                  id: 'tc1',
                  name: 'read_file',
                  source: 'builtin',
                  risk: 'read',
                  args: {},
                  status: 'ok',
                },
              },
              { kind: 'text', id: 'tx1', text: 'answer 1' },
            ],
          }
        : m
    )
    const afterMutate = stabilizeConversationEntries(prev, buildConversationTurns(mutatedMessages))
    expect(afterMutate[0]).not.toBe(prev[0])
    expect(afterMutate[1]).toBe(prev[1])
  })

  it('Completion-lag fix 4: EdgeDockApp skips sandbox.listPlugins for notifications slot and NotificationEdgeDrawer waits for state before reporting height', async () => {
    const [edgeDockAppSrc, notifDrawerSrc] = await Promise.all([
      fsp.readFile(
        path.resolve(__dirname, '../packages/client-shell/src/compositor/edge-dock-app.tsx'),
        'utf8'
      ),
      fsp.readFile(
        path.resolve(__dirname, '../packages/client-shell/src/compositor/notification-edge-drawer.tsx'),
        'utf8'
      ),
    ])
    expect(edgeDockAppSrc).toContain('const isBuiltinNotificationsSlot = pluginId === NOTIFICATION_SLOT_ID')
    expect(edgeDockAppSrc).toContain('if (!isBuiltinNotificationsSlot)')
    expect(notifDrawerSrc).toContain('if (!isDrawerVisible || !hasState)')
  })

  it('Audit fix P2-4: stabilizeConversationEntries compares toolCall detail/args/progressMessages and appendMessage checks unread transition inside serialized lock', async () => {
    const base: AgentSessionMessage[] = [
      { id: 'u1', role: 'user', content: 'run todo', createdAt: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        createdAt: 2,
        blocks: [
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc-todo',
              name: 'update_steps',
              source: 'builtin',
              risk: 'read',
              args: { steps: [{ title: 'A', status: 'in_progress' }] },
              detail: { type: 'plan', items: [{ text: 'A', status: 'in_progress' }] } as never,
              progressMessages: ['step 1'],
              status: 'running',
            },
          },
        ],
      },
    ]
    const prev = buildConversationTurns(base)
    const mutated = buildConversationTurns([
      base[0],
      {
        ...base[1],
        blocks: [
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc-todo',
              name: 'update_steps',
              source: 'builtin',
              risk: 'read',
              args: { steps: [{ title: 'A', status: 'done' }] },
              detail: { type: 'plan', items: [{ text: 'A', status: 'done' }] } as never,
              progressMessages: ['step 2'],
              status: 'running',
            },
          },
        ],
      },
    ])
    const stabilized = stabilizeConversationEntries(prev, mutated)
    expect(stabilized[0]).not.toBe(prev[0])

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-unread-lock-'))
    tempDirs.push(dir)
    const store = new AgentSessionStore(dir)
    const ses = await store.createSession({ title: 'ColdLock' })

    // 模拟排队期间用户刚聚焦该会话 -> 锁内求值返回 false，不应写入 unread: true
    let focusedNow = false
    const cbResults: Array<{ unreadChanged: boolean; unread: boolean }> = []
    const lockBlocker = store.markSessionUnread(ses.id, false)
    const pendingAppend = store.appendMessage(
      ses.id,
      { role: 'assistant', content: 'done' },
      {
        markUnreadIfActive: () => !focusedNow,
        onWritten: (info) => cbResults.push(info),
      }
    )
    focusedNow = true
    await Promise.all([lockBlocker, pendingAppend])
    expect(cbResults).toEqual([{ unreadChanged: false, unread: false }])
    expect((await store.getSessionMeta(ses.id))?.unread).toBeUndefined()

    // 模拟冷会话不在 index.json 中时仍能准确回报 unreadChanged: true
    await fsp.writeFile(store.indexPath, '[]', 'utf8')
    const storeCold = new AgentSessionStore(dir)
    const coldEvents: Array<{ unreadChanged: boolean; unread: boolean }> = []
    await storeCold.appendMessage(
      ses.id,
      { role: 'assistant', content: 'cold reply' },
      {
        markUnreadIfActive: () => true,
        onWritten: (info) => coldEvents.push(info),
      }
    )
    expect(coldEvents).toEqual([{ unreadChanged: true, unread: true }])
    expect((await storeCold.getSessionMeta(ses.id))?.unread).toBe(true)
  })

  it('Audit fix P2: resolveAgentStatusDraftSyncAction prevents hidden agent:status from bypassing deferred loadSession', async () => {
    const panelModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const { resolveAgentStatusDraftSyncAction } = (await import(panelModPath)) as {
      resolveAgentStatusDraftSyncAction: (params: {
        active: boolean
        activeSessionId: string | null
        draft: { sessionId: string; runId: string; startedAt: number } | null
        activeRuns: readonly { runId: string }[]
        pendingFinishedRunId: string | null
        now?: number
      }) => 'none' | 'load' | 'defer'
    }
    const draft = { sessionId: 'ses-1', runId: 'run-1', startedAt: 1000 }
    const now = 3000 // elapsed 2000ms > 1500ms

    // Active panel -> load
    expect(
      resolveAgentStatusDraftSyncAction({
        active: true,
        activeSessionId: 'ses-1',
        draft,
        activeRuns: [],
        pendingFinishedRunId: null,
        now,
      })
    ).toBe('load')

    // Hidden panel after run-done already recorded pendingFinishedRunId -> none (skip loadSession)
    expect(
      resolveAgentStatusDraftSyncAction({
        active: false,
        activeSessionId: 'ses-1',
        draft,
        activeRuns: [],
        pendingFinishedRunId: 'run-1',
        now,
      })
    ).toBe('none')

    // Hidden panel when run-done was missed -> defer instead of loading in background
    expect(
      resolveAgentStatusDraftSyncAction({
        active: false,
        activeSessionId: 'ses-1',
        draft,
        activeRuns: [],
        pendingFinishedRunId: null,
        now,
      })
    ).toBe('defer')

    // Edge cases: <= 1500ms / still in activeRuns / other session / null draft
    expect(
      resolveAgentStatusDraftSyncAction({
        active: true,
        activeSessionId: 'ses-1',
        draft,
        activeRuns: [],
        pendingFinishedRunId: null,
        now: 2500,
      })
    ).toBe('none')
    expect(
      resolveAgentStatusDraftSyncAction({
        active: true,
        activeSessionId: 'ses-1',
        draft,
        activeRuns: [{ runId: 'run-1' }],
        pendingFinishedRunId: null,
        now,
      })
    ).toBe('none')
    expect(
      resolveAgentStatusDraftSyncAction({
        active: true,
        activeSessionId: 'ses-2',
        draft,
        activeRuns: [],
        pendingFinishedRunId: null,
        now,
      })
    ).toBe('none')
    expect(
      resolveAgentStatusDraftSyncAction({
        active: false,
        activeSessionId: 'ses-1',
        draft: null,
        activeRuns: [],
        pendingFinishedRunId: null,
        now,
      })
    ).toBe('none')

    // Static guard: AgentPanel agent:status listener routes through resolveAgentStatusDraftSyncAction
    const agentPanelSrc = await fsp.readFile(
      path.resolve(__dirname, '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'),
      'utf8'
    )
    const statusIdx = agentPanelSrc.indexOf("rpc.on<AgentStatusSummary>('agent:status'")
    expect(statusIdx).toBeGreaterThan(-1)
    const statusBlock = agentPanelSrc.slice(statusIdx, statusIdx + 850)
    expect(statusBlock).toContain('resolveAgentStatusDraftSyncAction(')
    expect(statusBlock).toContain("action === 'load'")
    expect(statusBlock).toContain("action === 'defer'")
    expect(statusBlock).toContain('deferred.pendingFinishedRunId = curDraft.runId')
  })

  it('Session-end lag fix 1: compacts large edit snapshots (>16KB) into multi-hunk unifiedDiff and dedupes/self-heals ACP sessions on disk', async () => {
    const parserModPath: string = '../packages/builtin-plugins/src/plugin-agent/tool-detail-parser'
    const {
      LARGE_EDIT_SNAPSHOT_THRESHOLD_CHARS,
      buildToolCallDetail,
      parseUnifiedDiff,
    } = (await import(parserModPath)) as {
      LARGE_EDIT_SNAPSHOT_THRESHOLD_CHARS: number
      buildToolCallDetail: (input: {
        name: string
        kind?: string
        args: unknown
        result?: unknown
        content?: unknown
      }) =>
        | { type: 'edit'; filePath?: string; oldString?: string; newString?: string; unifiedDiff?: string }
        | { type: 'read'; filePath?: string; content?: string; offset?: number; limit?: number }
        | undefined
      parseUnifiedDiff: (diffText?: string) => Array<{ type: string; content: string }>
    }

    // 1. Small edit (< 16KB) preserves oldString / newString verbatim
    const smallDetail = buildToolCallDetail({
      name: 'edit_file',
      kind: 'edit',
      args: { filePath: 'src/small.ts' },
      content: [{ type: 'diff', path: 'src/small.ts', oldText: 'const a = 1\n', newText: 'const a = 2\n' }],
    })
    expect(smallDetail?.type).toBe('edit')
    if (smallDetail?.type === 'edit') {
      expect(smallDetail.unifiedDiff).toBeUndefined()
      expect(smallDetail.oldString).toBe('const a = 1\n')
      expect(smallDetail.newString).toBe('const a = 2\n')
    }

    // 2. Large edit (2000 lines, edits near top and bottom) compresses into compact multi-hunk unifiedDiff
    const linesBefore = Array.from({ length: 2000 }, (_, i) => `export const line_${i + 1} = ${i + 1};`)
    const linesAfter = [...linesBefore]
    linesAfter[10] = 'export const line_11 = 1100; // changed top'
    linesAfter[1980] = 'export const line_1981 = 198100; // changed bottom'
    const oldText = linesBefore.join('\n')
    const newText = linesAfter.join('\n')
    expect(oldText.length + newText.length).toBeGreaterThan(LARGE_EDIT_SNAPSHOT_THRESHOLD_CHARS)

    const largeDetail = buildToolCallDetail({
      name: 'edit_file',
      kind: 'edit',
      args: { filePath: 'src/large.ts' },
      content: [{ type: 'diff', path: 'src/large.ts', oldText, newText }],
    })
    expect(largeDetail?.type).toBe('edit')
    if (largeDetail?.type === 'edit') {
      expect(largeDetail.oldString).toBeUndefined()
      expect(largeDetail.newString).toBeUndefined()
      expect(largeDetail.unifiedDiff).toBeDefined()
      const diffText = largeDetail.unifiedDiff!
      expect(diffText.length).toBeLessThan((oldText.length + newText.length) * 0.1)
      expect(diffText).toContain('--- a/src/large.ts')
      expect(diffText).toContain('+++ b/src/large.ts')
      expect(diffText).toContain('@@ -8,7 +8,7 @@')
      expect(diffText).toContain('@@ -1978,7 +1978,7 @@')
      const parsed = parseUnifiedDiff(diffText)
      expect(parsed.some((l) => l.type === 'remove' && l.content.includes('line_11 = 11;'))).toBe(true)
      expect(parsed.some((l) => l.type === 'add' && l.content.includes('changed top'))).toBe(true)
      expect(parsed.some((l) => l.type === 'add' && l.content.includes('changed bottom'))).toBe(true)
    }

    // 3. AgentSessionStore dedupes ACP read detail + duplicated msg.toolCalls args on disk and restores on reload
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-acp-dedupe-'))
    tempDirs.push(dir)
    const store1 = new AgentSessionStore(dir)
    const ses = await store1.createSession({ title: 'ACP Dedupe' })
    const readContent = 'line\n'.repeat(2000)
    const bigArgs = { filePath: 'src/big.ts', payload: 'x'.repeat(2000) }
    const readCall = {
      id: 'acp-read-1',
      name: 'read_file',
      source: 'acp' as const,
      risk: 'read' as const,
      kind: 'read' as const,
      args: bigArgs,
      status: 'ok' as const,
      result: readContent,
      detail: { type: 'read' as const, filePath: 'src/big.ts', content: readContent },
    }
    const editCall = {
      id: 'acp-edit-1',
      name: 'edit_file',
      source: 'acp' as const,
      risk: 'mutate' as const,
      kind: 'edit' as const,
      args: { filePath: 'src/large.ts' },
      status: 'ok' as const,
      detail: { type: 'edit' as const, filePath: 'src/large.ts', oldString: oldText, newString: newText },
    }
    await store1.appendMessage(ses.id, {
      role: 'assistant',
      content: 'Done',
      toolCalls: [{ ...readCall }, { ...editCall }],
      blocks: [
        { kind: 'tool-call', toolCall: { ...readCall } },
        { kind: 'tool-call', toolCall: { ...editCall } },
      ],
    })

    const sessionPath = path.join(dir, 'agent', 'sessions', `${ses.id}.json`)
    const rawDisk = JSON.parse(await fsp.readFile(sessionPath, 'utf8'))
    const diskMsg = rawDisk.messages[0]
    expect(diskMsg.blocks[0].toolCall.detail).toBeUndefined()
    expect(diskMsg.blocks[1].toolCall.detail.oldString).toBeUndefined()
    expect(diskMsg.blocks[1].toolCall.detail.newString).toBeUndefined()
    expect(diskMsg.blocks[1].toolCall.detail.unifiedDiff).toContain('@@ -8,7 +8,7 @@')
    expect(diskMsg.toolCalls[0].args).toEqual({})
    expect(diskMsg.toolCalls[0].detail).toBeUndefined()
    expect(diskMsg.toolCalls[0].result).toBeUndefined()

    const store2 = new AgentSessionStore(dir)
    const reloaded = await store2.getSession(ses.id)
    const reloadedMsg = reloaded!.messages[0]
    expect(reloadedMsg.blocks?.[0].kind === 'tool-call' && reloadedMsg.blocks[0].toolCall.detail).toEqual({
      type: 'read',
      filePath: 'src/big.ts',
      content: readContent,
    })
    expect(reloadedMsg.toolCalls?.[0].args).toEqual(bigArgs)
    expect(reloadedMsg.toolCalls?.[0].result).toBe(readContent)
    expect(reloadedMsg.toolCalls?.[0].detail).toEqual({
      type: 'read',
      filePath: 'src/big.ts',
      content: readContent,
    })

    // 4. Legacy on-disk session with giant oldString/newString auto-compacts on load + next write
    const legacyRaw = JSON.parse(await fsp.readFile(sessionPath, 'utf8'))
    legacyRaw.messages[0].blocks[1].toolCall.detail = {
      type: 'edit',
      filePath: 'src/large.ts',
      oldString: oldText,
      newString: newText,
    }
    await fsp.writeFile(sessionPath, JSON.stringify(legacyRaw), 'utf8')
    const store3 = new AgentSessionStore(dir)
    const healed = await store3.getSession(ses.id)
    const healedBlock = healed!.messages[0].blocks![1]
    expect(healedBlock.kind === 'tool-call' && healedBlock.toolCall.detail?.type === 'edit' && healedBlock.toolCall.detail.oldString).toBeUndefined()
    await store3.appendMessage(ses.id, { role: 'user', content: 'follow up' })
    const rawHealedDisk = JSON.parse(await fsp.readFile(sessionPath, 'utf8'))
    expect(rawHealedDisk.messages[0].blocks[1].toolCall.detail.oldString).toBeUndefined()
    expect(rawHealedDisk.messages[0].blocks[1].toolCall.detail.unifiedDiff).toContain('@@ -1978,7 +1978,7 @@')
  })

  it('Session-end lag fix 2: blocks duplicate active loadSession on agent:status and stabilizes sessionActionsState turn refs', async () => {
    const panelModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const { resolveAgentStatusDraftSyncAction, stabilizeSessionActionsState } = (await import(
      panelModPath
    )) as {
      resolveAgentStatusDraftSyncAction: (params: {
        active: boolean
        activeSessionId: string | null
        draft: { sessionId: string; runId: string; startedAt: number } | null
        activeRuns: readonly { runId: string }[]
        pendingFinishedRunId: string | null
        now?: number
      }) => 'none' | 'load' | 'defer'
      stabilizeSessionActionsState: (
        prev: {
          sessionId: string
          runtimeId: string
          supportsFork: boolean
          supportsRewind: boolean
          turns: Record<
            string,
            { canFork: boolean; canRewind: boolean; forkCursorId?: string; rewindCursorId?: string }
          >
        } | null,
        next: {
          sessionId: string
          runtimeId: string
          supportsFork: boolean
          supportsRewind: boolean
          turns: Record<
            string,
            { canFork: boolean; canRewind: boolean; forkCursorId?: string; rewindCursorId?: string }
          >
        } | null
      ) => {
        sessionId: string
        runtimeId: string
        supportsFork: boolean
        supportsRewind: boolean
        turns: Record<
          string,
          { canFork: boolean; canRewind: boolean; forkCursorId?: string; rewindCursorId?: string }
        >
      } | null
    }

    // Active panel where run-done already set pendingFinishedRunId must skip duplicate loadSession
    expect(
      resolveAgentStatusDraftSyncAction({
        active: true,
        activeSessionId: 'ses-1',
        draft: { sessionId: 'ses-1', runId: 'run-1', startedAt: 1000 },
        activeRuns: [],
        pendingFinishedRunId: 'run-1',
        now: 3000,
      })
    ).toBe('none')

    const prevActions = {
      sessionId: 'ses-1',
      runtimeId: 'opencode',
      supportsFork: true,
      supportsRewind: true,
      turns: {
        u1: { canFork: true, canRewind: true, forkCursorId: 'c1', rewindCursorId: 'r1' },
      },
    }
    // Identical state returns exact same object reference
    expect(
      stabilizeSessionActionsState(prevActions, {
        ...prevActions,
        turns: { u1: { ...prevActions.turns.u1 } },
      })
    ).toBe(prevActions)

    // Appending u2 keeps u1 reference identical
    const appended = stabilizeSessionActionsState(prevActions, {
      ...prevActions,
      turns: {
        u1: { canFork: true, canRewind: true, forkCursorId: 'c1', rewindCursorId: 'r1' },
        u2: { canFork: true, canRewind: false, forkCursorId: 'c2' },
      },
    })
    expect(appended).not.toBe(prevActions)
    expect(appended?.turns.u1).toBe(prevActions.turns.u1)

    // Changing forkCursorId replaces entry instead of falsely treating equal
    const updatedCursor = stabilizeSessionActionsState(prevActions, {
      ...prevActions,
      turns: {
        u1: { canFork: true, canRewind: true, forkCursorId: 'c1-new', rewindCursorId: 'r1' },
      },
    })
    expect(updatedCursor).not.toBe(prevActions)
    expect(updatedCursor?.turns.u1.forkCursorId).toBe('c1-new')
  })

  it('Session-end lag fix 3: isTurnExpansionEquivalent isolates historical turns from unrelated disclosure toggles', async () => {
    const streamModPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream'
    const foldModPath: string = '../packages/builtin-plugins/src/plugin-agent/conversation-folding'
    const { isTurnExpansionEquivalent } = (await import(streamModPath)) as {
      isTurnExpansionEquivalent: (prev: unknown, next: unknown, turn: unknown) => boolean
    }
    const { createExpansionState, toggleItemExpanded, toggleTurnExpanded } = (await import(
      foldModPath
    )) as {
      createExpansionState: () => unknown
      toggleItemExpanded: (state: unknown, input: { itemId: string; standalone: boolean }) => unknown
      toggleTurnExpanded: (state: unknown, turnId: string) => unknown
    }

    const turns = buildConversationTurns([
      { id: 'u1', role: 'user', content: 'first', createdAt: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'final',
        createdAt: 2,
        blocks: [
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc1',
              name: 'read_file',
              source: 'builtin',
              risk: 'read',
              args: {},
              status: 'ok',
            },
          },
          { kind: 'text', id: 'tx1', text: 'final' },
        ],
      },
    ])
    const turn = turns[0]
    const base = createExpansionState()
    const toggledOtherItem = toggleItemExpanded(base, { itemId: 'tc-other', standalone: false })
    expect(isTurnExpansionEquivalent(base, toggledOtherItem, turn)).toBe(true)

    // Folded historical turn ignores internal item toggle while collapsed, reacts when expanded
    const toggledHiddenChild = toggleItemExpanded(base, { itemId: 'tc1', standalone: false })
    expect(isTurnExpansionEquivalent(base, toggledHiddenChild, turn)).toBe(true)
    const expandedTurn = toggleTurnExpanded(base, turn.id)
    expect(isTurnExpansionEquivalent(base, expandedTurn, turn)).toBe(false)
    const expandedWithChild = toggleItemExpanded(expandedTurn, { itemId: 'tc1', standalone: false })
    expect(isTurnExpansionEquivalent(expandedTurn, expandedWithChild, turn)).toBe(false)
  })

  it('Session-end lag fix 4: MarkdownMessage reuses HAST LRU cache cleanly across streaming/final/urlTransform modes and guards splitMarkdownChunks', async () => {
    const mdModPath: string = '../packages/builtin-plugins/src/plugin-agent/MarkdownMessage'
    const pluginsModPath: string = '../packages/builtin-plugins/src/plugin-agent/markdown-plugins'
    const { MarkdownMessage, splitMarkdownChunks } = (await import(mdModPath)) as {
      MarkdownMessage: React.FC<{
        content: string
        streaming?: boolean
        urlTransform?: (url: string, key: string) => string
        onOpenFile?: (target: { filePath: string }) => void
      }>
      splitMarkdownChunks: (raw: string) => string[] | null
    }
    const { clearMarkdownHastCache, getMarkdownHastCacheStats } = (await import(
      pluginsModPath
    )) as {
      clearMarkdownHastCache: () => void
      getMarkdownHastCacheStats: () => {
        entries: number
        totalChars: number
        hits: number
        misses: number
      }
    }

    // 1. splitMarkdownChunks guards footnotes, ref links, anchors, \[...\], blockquote fences & indented code
    const pad = 'This is a long explanatory paragraph designed to exceed the minimum chunking threshold cleanly. '.repeat(5)
    expect(splitMarkdownChunks(`${pad}\n\n${pad}[^1]\n\n[^1]: note`)).toBeNull()
    expect(splitMarkdownChunks(`${pad}\n\nSee [docs][d].\n\n[d]: https://example.com`)).toBeNull()
    expect(splitMarkdownChunks(`${pad}\n\nJump [here](#section).\n\n${pad}`)).toBeNull()
    expect(splitMarkdownChunks(`${pad}\n\n\\[\nx = 1\n\\]\n\n${pad}`)).toBeNull()
    const bqChunks = splitMarkdownChunks(
      `${pad}\n\n> \`\`\`ts\n> const a = 1;\n\n> const b = 2;\n> \`\`\`\n\nClosing paragraph.\n\n${pad}`
    )
    expect(
      bqChunks === null || bqChunks.every((c) => !c.includes('const b = 2;') || c.includes('```ts'))
    ).toBe(true)
    const indentedDoc = `${pad}\n\n    const line1 = 1;\n\n    const line2 = 2;\n\n${pad}`
    const indentedChunks = splitMarkdownChunks(indentedDoc)
    expect(indentedChunks === null || indentedChunks.every((c) => !c.startsWith('    const line2'))).toBe(
      true
    )

    // 2. Identical chunking across streaming=true and streaming=false
    const multiSection = `${pad}\n\n\`\`\`ts\nexport const answer = 42;\n\`\`\`\n\nCheck [guide](https://example.com) and \`src/app.ts:10\` plus ![img](https://example.com/a.png).\n\n${pad}`
    const chunks = splitMarkdownChunks(multiSection)
    expect(chunks && chunks.length).toBeGreaterThan(1)

    // 3. HAST LRU cache hits across streaming -> final and isolates urlTransform mutations
    clearMarkdownHastCache()
    const htmlStreaming = renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        content: multiSection,
        streaming: true,
        onOpenFile: () => undefined,
      })
    )
    const afterCold = getMarkdownHastCacheStats()
    expect(afterCold.misses).toBeGreaterThan(0)
    expect(afterCold.entries).toBeGreaterThan(0)

    const htmlFinal = renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        content: multiSection,
        streaming: false,
        onOpenFile: () => undefined,
      })
    )
    const afterWarm = getMarkdownHastCacheStats()
    expect(htmlFinal).toBe(htmlStreaming)
    expect(afterWarm.hits).toBeGreaterThan(afterCold.hits)

    // Untrusted urlTransform blocking images must NOT poison subsequent trusted renders
    const htmlBlocked = renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        content: multiSection,
        urlTransform: (url, key) => (key === 'src' ? '' : url),
        onOpenFile: () => undefined,
      })
    )
    expect(htmlBlocked).not.toContain('src="https://example.com/a.png"')

    const htmlTrustedAgain = renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        content: multiSection,
        onOpenFile: () => undefined,
      })
    )
    expect(htmlTrustedAgain).toContain('src="https://example.com/a.png"')
    expect(htmlTrustedAgain).toBe(htmlStreaming)
  })
})
