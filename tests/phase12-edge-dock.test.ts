import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DeskPluginManifestSchema,
  EDGE_DOCK_CLOSE_ANIM_MS,
  EDGE_DOCK_MIN_PEEK_WIDTH,
  EdgeDockConfigSchema,
  THEME_PRESETS,
  computeTopEdgeDockLayout,
  normalizeEdgeDockConfig,
  type DeskPluginManifest,
} from '@superagent/shared'
import {
  ConfigPatchService,
  EdgeDockManagerService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  buildPluginIndexHtml,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'

const INLINE_DOCK_DRAWER_MANIFEST = {
  id: 'test.dock-drawer-fixture',
  name: 'Dock Drawer Fixture',
  version: '1.0.0',
  tier: 1 as const,
  mountMode: 'edge-dock' as const,
  edgeDock: {
    edge: 'top' as const,
    width: 360,
    height: 240,
    peekWidth: 112,
    peekHeight: 10,
    peekLabel: 'Fixture',
    order: 0,
    hoverDelayMs: 110,
    hideDelayMs: 280,
    pinnable: true,
  },
  defaultRect: { x: 0, y: 0, w: 360, h: 240 },
  permissions: [],
}

const INLINE_DOCK_DRAWER_TSX = `import React, { useEffect, useState } from 'react';
import { Pin } from 'lucide-react';
export default function DockDrawerFixture() {
  const [pinned, setPinned] = useState(false);
  useEffect(() => {
    const sdk = (window as unknown as { superagent?: { dock?: { onStateChange?: (cb: (s: { pinned?: boolean }) => void) => () => void } } }).superagent;
    return sdk?.dock?.onStateChange?.((s) => setPinned(Boolean(s?.pinned)));
  }, []);
  return <div><Pin size={12} />{pinned ? 'pinned' : 'unpinned'}</div>;
}`

const tempDirs: string[] = []

class MockWebContents extends EventEmitter {
  destroyed = false
  sent: Array<{ channel: string; payload: unknown }> = []
  isDestroyed() {
    return this.destroyed
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload })
  }
}

class MockBrowserWindow extends EventEmitter {
  static instances: MockBrowserWindow[] = []
  options: Record<string, unknown>
  bounds: { x: number; y: number; width: number; height: number }
  destroyed = false
  visible = false
  focused = false
  showCalls = 0
  showInactiveCalls = 0
  focusCalls = 0
  blurCalls = 0
  alwaysOnTopCalls: Array<[boolean, string | undefined]> = []
  ignoreMouseEventsCalls: Array<[boolean, { forward?: boolean } | undefined]> = []
  minSize: [number, number] | null = null
  webContents = new MockWebContents()

  constructor(options: Record<string, unknown>) {
    super()
    this.options = options
    this.bounds = {
      x: Number(options.x ?? 0),
      y: Number(options.y ?? 0),
      width: Number(options.width ?? 0),
      height: Number(options.height ?? 0),
    }
    MockBrowserWindow.instances.push(this)
  }
  setBounds(rect: { x: number; y: number; width: number; height: number }) {
    this.bounds = { ...rect }
  }
  getBounds() {
    return { ...this.bounds }
  }
  setMenu() {}
  setMenuBarVisibility() {}
  setMinimumSize(w: number, h: number) {
    this.minSize = [w, h]
  }
  setAlwaysOnTop(flag: boolean, level?: string) {
    this.alwaysOnTopCalls.push([flag, level])
  }
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }) {
    this.ignoreMouseEventsCalls.push([ignore, options])
  }
  show() {
    this.visible = true
    this.showCalls += 1
  }
  showInactive() {
    this.visible = true
    this.showInactiveCalls += 1
  }
  hide() {
    this.visible = false
  }
  focus() {
    this.focused = true
    this.focusCalls += 1
  }
  blur() {
    this.focused = false
    this.blurCalls += 1
    this.emit('blur')
  }
  isFocused() {
    return this.focused
  }
  isDestroyed() {
    return this.destroyed
  }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.visible = false
    this.webContents.destroyed = true
    this.emit('closed')
  }
}

async function createEdgeDockEnv(opts?: {
  hasTopbar?: boolean
  fullscreen?: boolean
  activeOverlayView?: 'launcher' | null
  shellReady?: boolean
  registerGetAllWindows?: boolean
  scaleFactor?: number
}) {
  MockBrowserWindow.instances = []
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p12-dock-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  let cursor = { x: 0, y: 500 }
  let fullscreen = Boolean(opts?.fullscreen)
  let activeOverlayView: 'launcher' | null = opts?.activeOverlayView ?? null
  let shellReady = opts?.shellReady ?? true
  let clickCatcher: { hwnd: string | null; keep: string[] } = { hwnd: null, keep: [] }
  const raisedTopmost: unknown[] = []
  const raisedTopmostRects: Array<{
    win: unknown
    rectPx?: { x: number; y: number; w: number; h: number }
  }> = []
  const hwndMap = new WeakMap<object, string>()
  let hwndSeq = 100

  const mockOsBridge = {
    raiseWindowTopmost: (
      win: object,
      rectPx?: { x: number; y: number; w: number; h: number }
    ) => {
      raisedTopmost.push(win)
      raisedTopmostRects.push({ win, rectPx })
      return true
    },
    isDisplayCoveredByFullscreenWindow: () => fullscreen,
    getWindowHandleString: (win: object) => {
      let id = hwndMap.get(win)
      if (!id) {
        id = String(++hwndSeq)
        hwndMap.set(win, id)
      }
      return id
    },
    setOverlayClickCatcher: (hwnd: string | null, keep: string[] = []) => {
      clickCatcher = { hwnd, keep: [...keep] }
    },
  }

  const ctx = new Context()
  let edgeDockRef: EdgeDockManagerService | null = null
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: true,
    isTopbarVisibleOnDisplay: () => opts?.hasTopbar !== false,
    getActiveOverlayView: () => activeOverlayView,
    isDisplayShellReady: () => shellReady,
    ...(opts?.registerGetAllWindows
      ? { getAllWindows: () => edgeDockRef?.getWindows() ?? [] }
      : {}),
    listDisplays: () => [
      {
        id: 'primary',
        displayKey: 'd-primary',
        isPrimary: true,
        boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
        boundsPx: {
          x: 0,
          y: 0,
          w: Math.round(1920 * (opts?.scaleFactor ?? 1)),
          h: Math.round(1080 * (opts?.scaleFactor ?? 1)),
        },
        workAreaPx: {
          x: 0,
          y: Math.round(40 * (opts?.scaleFactor ?? 1)),
          w: Math.round(1920 * (opts?.scaleFactor ?? 1)),
          h: Math.round(1040 * (opts?.scaleFactor ?? 1)),
        },
        scaleFactor: opts?.scaleFactor ?? 1,
      },
    ],
  }
  ctx.provide('hostDeps', deps)
  ctx.provide('osBridge', mockOsBridge as never)
  new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  const edgeDock = new EdgeDockManagerService(ctx, {
    BrowserWindow: MockBrowserWindow as never,
    screen: { getCursorScreenPoint: () => cursor },
    loadWindowUrl: (win) => {
      win.emit('ready-to-show')
      win.webContents.emit('did-finish-load')
    },
    shellPreloadPath: path.join(dir, 'shell-preload.cjs'),
  })
  edgeDockRef = edgeDock

  return {
    ctx,
    edgeDock,
    setCursor: (pt: { x: number; y: number }) => {
      cursor = pt
    },
    setFullscreen: (val: boolean) => {
      fullscreen = val
    },
    setActiveOverlayView: (val: 'launcher' | null) => {
      activeOverlayView = val
    },
    setShellReady: (val: boolean) => {
      shellReady = val
    },
    getClickCatcher: () => clickCatcher,
    raisedTopmost,
    raisedTopmostRects,
  }
}

function makeDockManifest(
  id: string,
  overrides: Partial<DeskPluginManifest> = {}
): DeskPluginManifest {
  return {
    id,
    name: id,
    version: '1.0.0',
    tier: 1,
    mountMode: 'edge-dock',
    edgeDock: {
      edge: 'top',
      width: 400,
      height: 280,
      peekWidth: 112,
      peekHeight: 10,
      peekLabel: id,
      order: 0,
      hoverDelayMs: 110,
      hideDelayMs: 280,
      pinnable: true,
    },
    defaultRect: { x: 0, y: 0, w: 400, h: 280 },
    permissions: [],
    ...overrides,
  }
}

const SIMPLE_WIDGET_TSX = `import React from 'react'; export default function W() { return <div>ok</div>; }`

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 12: edge-dock shared schema & layout engine', () => {
  it('validates EdgeDockConfigSchema and DeskPluginManifestSchema boundaries', () => {
    expect(EdgeDockConfigSchema.safeParse({ edge: 'top', width: 400, height: 280 }).success).toBe(true)
    expect(EdgeDockConfigSchema.safeParse({ edge: 'bottom' }).success).toBe(false)
    expect(EdgeDockConfigSchema.safeParse({ edge: 'top', width: 100 }).success).toBe(false)
    expect(EdgeDockConfigSchema.safeParse({ edge: 'top', peekHeight: 40 }).success).toBe(false)
    expect(EdgeDockConfigSchema.safeParse({ edge: 'top', peekWidth: 20 }).success).toBe(false)

    expect(DeskPluginManifestSchema.safeParse(INLINE_DOCK_DRAWER_MANIFEST).success).toBe(true)
    expect(
      DeskPluginManifestSchema.safeParse(makeDockManifest('test.dock-ok')).success
    ).toBe(true)
  })

  it('lays out single and multiple top edge-dock slots cleanly without overlap', () => {
    const single = computeTopEdgeDockLayout(
      { x: 0, y: 0, w: 1920, h: 1080 },
      [
        {
          pluginId: 'demo',
          displayId: 'primary',
          config: normalizeEdgeDockConfig({ name: 'Demo' }),
        },
      ],
      { hasTopbar: true }
    )
    expect(single).toHaveLength(1)
    expect(single[0].peekWindowRectDip).toEqual({
      x: Math.round((1920 - 112) / 2),
      y: 0,
      w: 112,
      h: 14,
    })
    expect(single[0].expandedPanelRectDip.y).toBe(0)
    expect(
      single[0].expandedWindowRectDip.x + single[0].peekOffsetX
    ).toBe(single[0].peekWindowRectDip.x)

    const multi = computeTopEdgeDockLayout(
      { x: 0, y: 0, w: 1920, h: 1080 },
      [
        {
          pluginId: 'z-last',
          displayId: 'primary',
          config: normalizeEdgeDockConfig({
            name: 'Z',
            edgeDock: { edge: 'top', order: 2, peekWidth: 100 },
          }),
        },
        {
          pluginId: 'b-first',
          displayId: 'primary',
          config: normalizeEdgeDockConfig({
            name: 'B',
            edgeDock: { edge: 'top', order: 1, peekWidth: 120 },
          }),
        },
        {
          pluginId: 'a-first',
          displayId: 'primary',
          config: normalizeEdgeDockConfig({
            name: 'A',
            edgeDock: { edge: 'top', order: 1, peekWidth: 120 },
          }),
        },
      ],
      { hasTopbar: true }
    )
    expect(multi.map((m) => m.pluginId)).toEqual(['a-first', 'b-first', 'z-last'])
    for (let i = 1; i < multi.length; i++) {
      expect(multi[i].peekWindowRectDip.x).toBeGreaterThanOrEqual(
        multi[i - 1].peekWindowRectDip.x + multi[i - 1].peekWindowRectDip.w + 8
      )
    }
  })

  it('compresses peek widths on narrow screens and clamps expanded panel inside display', () => {
    const slots = computeTopEdgeDockLayout(
      { x: 0, y: 0, w: 800, h: 600 },
      [
        {
          pluginId: 'p1',
          displayId: 'primary',
          config: normalizeEdgeDockConfig({
            name: 'P1',
            edgeDock: { edge: 'top', peekWidth: 200, width: 790, height: 300 },
          }),
        },
        {
          pluginId: 'p2',
          displayId: 'primary',
          config: normalizeEdgeDockConfig({
            name: 'P2',
            edgeDock: { edge: 'top', peekWidth: 200, width: 600, height: 300 },
          }),
        },
        {
          pluginId: 'p3',
          displayId: 'primary',
          config: normalizeEdgeDockConfig({
            name: 'P3',
            edgeDock: { edge: 'top', peekWidth: 200, width: 500, height: 300 },
          }),
        },
      ],
      { hasTopbar: true }
    )
    for (const s of slots) {
      expect(s.peekWidth).toBeLessThan(200)
      expect(s.peekWidth).toBeGreaterThanOrEqual(EDGE_DOCK_MIN_PEEK_WIDTH)
      expect(s.expandedPanelRectDip.x).toBeGreaterThanOrEqual(8)
      expect(s.expandedPanelRectDip.x + s.expandedPanelRectDip.w).toBeLessThanOrEqual(792)
      expect(s.expandedWindowRectDip.x + s.peekOffsetX).toBe(s.peekWindowRectDip.x)
    }
  })
})

describe('Phase 12: EdgeDockManagerService lifecycle & state machine', () => {
  it('manages only enabled edge-dock plugins and handles hover debounce, close anim, and re-enter', async () => {
    vi.useFakeTimers()
    const { ctx, edgeDock, setCursor } = await createEdgeDockEnv()

    await ctx.sandboxHost.registerPlugin({
      manifest: {
        ...makeDockManifest('canvas.ignored'),
        mountMode: 'canvas-widget',
      },
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: true,
    })
    await ctx.sandboxHost.registerPlugin({
      manifest: makeDockManifest('dock.disabled'),
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: false,
    })
    await ctx.sandboxHost.registerPlugin({
      manifest: makeDockManifest('dock.a'),
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: true,
    })

    expect(edgeDock.list().map((s) => s.pluginId)).toEqual(['dock.a'])
    const win = edgeDock.getWindow('dock.a') as unknown as MockBrowserWindow
    expect(win).toBeTruthy()
    expect(win.minSize).toEqual([1, 1])
    expect(win.visible).toBe(true)
    expect(win.bounds.height).toBe(14)

    // 悬停未满 hoverDelayMs 离开，应取消展开
    edgeDock.pointerEnter('dock.a')
    vi.advanceTimersByTime(60)
    edgeDock.pointerLeave('dock.a')
    vi.advanceTimersByTime(200)
    expect(edgeDock.getState('dock.a')?.phase).toBe('peek')

    // 悬停满 hoverDelayMs 展开，不抢焦点
    const prevShowInactive = win.showInactiveCalls
    edgeDock.pointerEnter('dock.a')
    vi.advanceTimersByTime(110)
    expect(edgeDock.getState('dock.a')?.phase).toBe('open')
    expect(win.showInactiveCalls).toBe(prevShowInactive + 1)
    expect(win.focusCalls).toBe(0)
    expect(win.bounds).toEqual({
      x: edgeDock.getState('dock.a')!.layout.expandedWindowRectDip.x,
      y: edgeDock.getState('dock.a')!.layout.expandedWindowRectDip.y,
      width: edgeDock.getState('dock.a')!.layout.expandedWindowRectDip.w,
      height: edgeDock.getState('dock.a')!.layout.expandedWindowRectDip.h,
    })

    // 光标移出满 hideDelayMs 进入 closing，动画途中重新进入可取消收起
    setCursor({ x: 50, y: 900 })
    // 120ms 轮询：t=120 首次记录 outsideSince，t=480 达到 >= 280ms
    vi.advanceTimersByTime(120 * 4)
    expect(edgeDock.getState('dock.a')?.phase).toBe('closing')
    vi.advanceTimersByTime(80)
    edgeDock.pointerEnter('dock.a')
    expect(edgeDock.getState('dock.a')?.phase).toBe('open')

    // 再次移出等待完整收起并缩回 peek 窗口
    edgeDock.pointerLeave('dock.a')
    vi.advanceTimersByTime(280)
    expect(edgeDock.getState('dock.a')?.phase).toBe('closing')
    vi.advanceTimersByTime(EDGE_DOCK_CLOSE_ANIM_MS)
    expect(edgeDock.getState('dock.a')?.phase).toBe('peek')
    expect(win.bounds.height).toBe(14)

    edgeDock.dispose()
    expect(win.destroyed).toBe(true)
    expect(edgeDock.list()).toEqual([])
  })

  it('supports pin lock, input focus lock, outside click, mutual exclusion, fullscreen suppression, and panic', async () => {
    vi.useFakeTimers()
    const { ctx, edgeDock, setCursor, setFullscreen, getClickCatcher } = await createEdgeDockEnv()

    await ctx.sandboxHost.registerPlugin({
      manifest: makeDockManifest('dock.a', {
        edgeDock: { edge: 'top', order: 1, hoverDelayMs: 50, hideDelayMs: 200, pinnable: true },
      }),
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: true,
    })
    await ctx.sandboxHost.registerPlugin({
      manifest: makeDockManifest('dock.b', {
        edgeDock: { edge: 'top', order: 2, hoverDelayMs: 50, hideDelayMs: 200, pinnable: true },
      }),
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: true,
    })

    // 打开 A 并验证 click catcher 已布防
    edgeDock.open('dock.a', { focus: false })
    expect(getClickCatcher().hwnd).not.toBeNull()

    // 打开 B 时自动收起未钉住的 A
    edgeDock.open('dock.b', { focus: false })
    expect(edgeDock.getState('dock.a')?.phase).toBe('peek')
    expect(edgeDock.getState('dock.b')?.phase).toBe('open')

    // 输入聚焦锁阻止光标移出自动收起，但外部点击可立即解除并收起
    edgeDock.setInputFocused('dock.b', true)
    setCursor({ x: 10, y: 900 })
    vi.advanceTimersByTime(600)
    expect(edgeDock.getState('dock.b')?.phase).toBe('open')
    expect(edgeDock.handleOutsideClick()).toBe(true)
    expect(edgeDock.getState('dock.b')?.phase).toBe('closing')
    vi.advanceTimersByTime(EDGE_DOCK_CLOSE_ANIM_MS)
    expect(edgeDock.getState('dock.b')?.phase).toBe('peek')

    // 图钉锁定阻止外部点击与光标移出收起
    edgeDock.setPinned('dock.a', true)
    expect(edgeDock.getState('dock.a')?.phase).toBe('pinned')
    expect(edgeDock.handleOutsideClick()).toBe(false)
    vi.advanceTimersByTime(600)
    expect(edgeDock.getState('dock.a')?.phase).toBe('pinned')

    // 窗口 blur 在未钉住且 open 时立即收起
    edgeDock.setPinned('dock.a', false)
    expect(edgeDock.getState('dock.a')?.phase).toBe('open')
    const winA = edgeDock.getWindow('dock.a') as unknown as MockBrowserWindow
    winA.emit('blur')
    expect(edgeDock.getState('dock.a')?.phase).toBe('closing')
    vi.advanceTimersByTime(EDGE_DOCK_CLOSE_ANIM_MS)
    expect(edgeDock.getState('dock.a')?.phase).toBe('peek')

    // 全屏抑制隐藏与恢复
    setFullscreen(true)
    edgeDock.syncFullscreenSuppression()
    expect(winA.visible).toBe(false)
    expect(edgeDock.open('dock.a')).toBe(false)
    setFullscreen(false)
    edgeDock.syncFullscreenSuppression()
    expect(winA.visible).toBe(true)

    // 逃生舱挂起与恢复
    edgeDock.suspendForPanic()
    expect(winA.visible).toBe(false)
    edgeDock.resumeFromPanic()
    expect(winA.visible).toBe(true)

    edgeDock.dispose()
  })

  it('handles mouse passthrough, cursor-inside leave guard, Escape input interception, fullscreen polling & reconcile recovery, deduped broadcast, restartPlugin, click catcher resync, and shell readiness', async () => {
    vi.useFakeTimers()
    const {
      ctx,
      edgeDock,
      setCursor,
      setFullscreen,
      setActiveOverlayView,
      setShellReady,
      getClickCatcher,
    } = await createEdgeDockEnv({
      shellReady: false,
      registerGetAllWindows: true,
    })

    // 1) isDisplayShellReady 为 false 时延迟建窗直至就绪
    await ctx.sandboxHost.registerPlugin({
      manifest: makeDockManifest('dock.reg', {
        edgeDock: { edge: 'top', width: 400, height: 280, hoverDelayMs: 0, hideDelayMs: 120, pinnable: true },
      }),
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: true,
    })
    expect(edgeDock.list()).toEqual([])
    setShellReady(true)
    edgeDock.reconcile()
    const win = edgeDock.getWindow('dock.reg') as unknown as MockBrowserWindow
    expect(win).toBeTruthy()

    // 2) getAllWindows 已包含目标窗口时，broadcastState 不重复推送 edgeDock:state
    win.webContents.sent = []
    edgeDock.open('dock.reg', { focus: false })
    const dockStateEvents = win.webContents.sent.filter(
      (m) => m.channel === 'cordis:event' && (m.payload as { event?: string })?.event === 'edgeDock:state'
    )
    expect(dockStateEvents).toHaveLength(1)

    // 3) setMousePassthrough：面板内拒绝穿透，透明边距启用 forward: true，closing 启用透传，peek 关闭透传
    const panel = edgeDock.getState('dock.reg')!.layout.expandedPanelRectDip
    setCursor({ x: panel.x + 20, y: panel.y + 20 })
    expect(edgeDock.setMousePassthrough('dock.reg', true)).toBe(false)
    setCursor({ x: panel.x - 12, y: panel.y + 20 })
    expect(edgeDock.setMousePassthrough('dock.reg', true)).toBe(true)
    expect(win.ignoreMouseEventsCalls.at(-1)).toEqual([true, { forward: true }])
    expect(edgeDock.setMousePassthrough('dock.reg', false)).toBe(true)
    expect(win.ignoreMouseEventsCalls.at(-1)).toEqual([false, undefined])

    // 4) 光标仍在 expandedPanelRectDip 内时触发 pointerLeave（如移入 Tier 2 WebContentsView），不应误收
    setCursor({ x: panel.x + 40, y: panel.y + 80 })
    edgeDock.pointerLeave('dock.reg')
    vi.advanceTimersByTime(400)
    expect(edgeDock.getState('dock.reg')?.phase).toBe('open')

    // 5) webContents before-input-event Escape 可解除钉住并进入 closing -> peek
    edgeDock.setPinned('dock.reg', true)
    expect(edgeDock.getState('dock.reg')?.phase).toBe('pinned')
    win.webContents.emit('before-input-event', { preventDefault() {} }, {
      type: 'keyDown',
      key: 'Escape',
      control: false,
      alt: false,
      meta: false,
    })
    expect(edgeDock.getState('dock.reg')?.phase).toBe('closing')
    expect(win.ignoreMouseEventsCalls.at(-1)).toEqual([true, { forward: true }])
    vi.advanceTimersByTime(EDGE_DOCK_CLOSE_ANIM_MS)
    expect(edgeDock.getState('dock.reg')?.phase).toBe('peek')
    expect(win.ignoreMouseEventsCalls.at(-1)).toEqual([false, undefined])

    // 6) 同窗全屏经 1000ms 轮询自动隐藏，退出全屏后经 reconcile() 可恢复显示
    setFullscreen(true)
    vi.advanceTimersByTime(1000)
    expect(edgeDock.getState('dock.reg')?.suppressedByFullscreen).toBe(true)
    expect(win.visible).toBe(false)
    setFullscreen(false)
    edgeDock.reconcile()
    expect(edgeDock.getState('dock.reg')?.suppressedByFullscreen).toBe(false)
    expect(win.visible).toBe(true)

    // 7) 浮层关闭后 resyncClickCatcher() 为仍打开的未钉住抽屉重新布防 click catcher
    setActiveOverlayView('launcher')
    edgeDock.open('dock.reg', { focus: false })
    expect(getClickCatcher().hwnd).toBeNull()
    setActiveOverlayView(null)
    edgeDock.resyncClickCatcher()
    expect(getClickCatcher().hwnd).not.toBeNull()

    // 8) restartPlugin 重置瞬态锁并在重新启用已禁用插件时重建窗口
    edgeDock.setAutoHidePaused('dock.reg', true)
    edgeDock.setInputFocused('dock.reg', true)
    expect(edgeDock.getState('dock.reg')?.autoHidePaused).toBe(true)
    expect(edgeDock.getState('dock.reg')?.inputFocused).toBe(true)
    await ctx.sandboxHost.restartPlugin('dock.reg')
    expect(edgeDock.getState('dock.reg')?.autoHidePaused).toBe(false)
    expect(edgeDock.getState('dock.reg')?.inputFocused).toBe(false)

    await ctx.sandboxHost.registerPlugin({
      manifest: makeDockManifest('dock.disabled-restart'),
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: false,
    })
    expect(edgeDock.getWindow('dock.disabled-restart')).toBeNull()
    await ctx.sandboxHost.restartPlugin('dock.disabled-restart')
    expect(edgeDock.getWindow('dock.disabled-restart')).toBeTruthy()

    edgeDock.dispose()
  })
})

describe('Phase 12: inline edge-dock fixture & protocol dock bridge', () => {
  it('compiles inline edge-dock Tier 1 fixture cleanly via JitCompilerService and injects dock bridge', async () => {
    const { ctx } = await createEdgeDockEnv()
    const res = await ctx.jitCompiler.compilePlugin(
      INLINE_DOCK_DRAWER_MANIFEST.id,
      INLINE_DOCK_DRAWER_TSX
    )
    expect(res.ok).toBe(true)
    expect(res.code).toContain('plugin://shared-runtime/react.js')
    expect(res.code).toContain('plugin://shared-runtime/lucide-react.js')
    expect(INLINE_DOCK_DRAWER_TSX).toContain('onStateChange')

    const html = buildPluginIndexHtml(INLINE_DOCK_DRAWER_MANIFEST.id)
    expect(html).toContain("dock: {")
    expect(html).toContain("rpcCall('dock.getState')")
    expect(html).toContain("rpcCall('dock.setPinned', pinned)")
    expect(html).toContain('onStateChange:')
    expect(html).toContain("data.type === 'dock:state'")
    expect(html).toContain("dock.setInputFocused")
    expect(html).toContain('document.hasFocus()')
    expect(html).toContain("window.addEventListener('blur'")
    expect(html).toContain("focusin")
    expect(html).toContain("focusout")
  })

  it('sends glass chrome theme to edge-dock Tier 2 views while keeping desktop canvas Tier 2 theme', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p12-t2-theme-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')
    const sharedRuntimeDir = path.join(dir, 'shared-runtime')
    await fsp.mkdir(sharedRuntimeDir, { recursive: true })

    class MockTier2WebContents extends EventEmitter {
      destroyed = false
      sent: Array<{ channel: string; payload: unknown }> = []
      isDestroyed() {
        return this.destroyed
      }
      getOSProcessId() {
        return 4242
      }
      send(channel: string, payload: unknown) {
        this.sent.push({ channel, payload })
      }
      loadURL() {
        return Promise.resolve()
      }
      close() {
        this.destroyed = true
      }
      forcefullyCrashRenderer() {}
    }

    const createdViews: MockTier2WebContents[] = []
    class MockWebContentsView {
      webContents = new MockTier2WebContents()
      constructor() {
        createdViews.push(this.webContents)
      }
      setBackgroundColor() {}
      setVisible() {}
      setBounds() {}
    }

    const makeHostWin = () => ({
      isDestroyed: () => false,
      contentView: {
        addChildView: () => {},
        removeChildView: () => {},
      },
    })
    const desktopWin = makeHostWin()
    const dockWin = makeHostWin()

    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir,
      repoRoot: dir,
      sharedRuntimeDir,
      autoGrantPermissions: true,
      getCurrentTheme: () => THEME_PRESETS['neumorph-light'],
      getDesktopWindow: () => desktopWin as never,
      getEdgeDockWindow: () => dockWin as never,
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    const sandbox = new SandboxHostService(ctx, {
      WebContentsView: MockWebContentsView as never,
    })

    await sandbox.registerPlugin({
      manifest: makeDockManifest('dock.t2-theme', { tier: 2 }),
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: true,
    })
    await sandbox.registerPlugin({
      manifest: {
        id: 'desk.t2-theme',
        name: 'desk.t2-theme',
        version: '1.0.0',
        tier: 2,
        mountMode: 'canvas-widget',
        defaultRect: { x: 20, y: 60, w: 300, h: 200 },
        permissions: [],
      },
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: true,
    })

    const rect = { x: 0, y: 0, width: 300, height: 200 }
    expect(sandbox.mountTier2View('dock.t2-theme', rect, 'primary', true)).toBe(true)
    expect(sandbox.mountTier2View('desk.t2-theme', rect, 'primary', true)).toBe(true)

    const [dockWc, deskWc] = createdViews
    dockWc.emit('did-finish-load')
    deskWc.emit('did-finish-load')
    expect(dockWc.sent.find((m) => m.channel === 'sandbox:theme')?.payload).toEqual(
      THEME_PRESETS['glass-light']
    )
    expect(deskWc.sent.find((m) => m.channel === 'sandbox:theme')?.payload).toEqual(
      THEME_PRESETS['neumorph-light']
    )

    dockWc.sent = []
    deskWc.sent = []
    sandbox.broadcastThemeToTier2(THEME_PRESETS['neumorph-dark'])
    expect(dockWc.sent).toEqual([
      { channel: 'sandbox:theme', payload: THEME_PRESETS['glass-dark'] },
    ])
    expect(deskWc.sent).toEqual([
      { channel: 'sandbox:theme', payload: THEME_PRESETS['neumorph-dark'] },
    ])
  })

  it('pins EdgeDock windows to physical y=0 via raiseWindowTopmost on show, open, collapse, and move drift', async () => {
    const { ctx, edgeDock, raisedTopmostRects } = await createEdgeDockEnv({
      scaleFactor: 1.5,
    })
    await ctx.sandboxHost.registerPlugin({
      manifest: makeDockManifest('dock.pin-y0'),
      sourceTsx: SIMPLE_WIDGET_TSX,
      source: 'builtin',
      enabled: true,
    })
    edgeDock.reconcile()
    await new Promise((r) => setTimeout(r, 40))
    const win = edgeDock.getWindow('dock.pin-y0') as unknown as MockBrowserWindow
    expect(win).toBeTruthy()

    const initialLayout = edgeDock.getState('dock.pin-y0')!.layout
    const expectedPeekPx = {
      x: Math.round(initialLayout.peekWindowRectDip.x * 1.5),
      y: 0,
      w: Math.round(initialLayout.peekWindowRectDip.w * 1.5),
      h: Math.round(initialLayout.peekWindowRectDip.h * 1.5),
    }
    const expectedExpandedPx = {
      x: Math.round(initialLayout.expandedWindowRectDip.x * 1.5),
      y: 0,
      w: Math.round(initialLayout.expandedWindowRectDip.w * 1.5),
      h: Math.round(initialLayout.expandedWindowRectDip.h * 1.5),
    }

    // 1) ready-to-show 初始定位钉死物理 y=0
    expect(raisedTopmostRects.at(-1)?.rectPx).toEqual(expectedPeekPx)

    // 2) open() 展开后钉死物理 y=0
    raisedTopmostRects.length = 0
    edgeDock.open('dock.pin-y0', { focus: false })
    expect(raisedTopmostRects.length).toBeGreaterThanOrEqual(1)
    expect(raisedTopmostRects.at(-1)?.rectPx).toEqual(expectedExpandedPx)

    // 3) 模拟 Chromium 按顶部 AppBar workArea 将窗口向下挤到 y=40 并触发 move，应立即拉回物理 y=0
    raisedTopmostRects.length = 0
    win.bounds.y = 40
    win.emit('move')
    await new Promise((r) => setTimeout(r, 40))
    expect(raisedTopmostRects.length).toBe(1)
    expect(raisedTopmostRects[0].rectPx).toEqual(expectedExpandedPx)

    // 4) raiseAboveTopbar 携带精确物理 rectPx
    raisedTopmostRects.length = 0
    edgeDock.raiseAboveTopbar('primary')
    expect(raisedTopmostRects.at(-1)?.rectPx).toEqual(expectedExpandedPx)

    // 5) collapse(immediate: true) 收回露边态后重新钉死物理 y=0
    raisedTopmostRects.length = 0
    edgeDock.collapse('dock.pin-y0', { immediate: true, forceUnpin: true })
    expect(raisedTopmostRects.length).toBeGreaterThanOrEqual(1)
    expect(raisedTopmostRects.at(-1)?.rectPx).toEqual(expectedPeekPx)

    edgeDock.dispose()
  })
})
