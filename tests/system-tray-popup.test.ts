import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  IpcGatewayService,
  MockNativeTransport,
  OSBridgeService,
  computeTrayPopupDimensions,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import type { SystemTrayItem } from '@superagent/shared'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createTempHost(extraDeps: Partial<HostRuntimeDeps> = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-tray-popup-'))
  tempDirs.push(dir)
  const ctx = new Context()
  ctx.provide('hostDeps', {
    userdataDir: path.join(dir, 'userdata'),
    repoRoot: dir,
    sharedRuntimeDir: path.join(dir, 'shared-runtime'),
    isSmokeTest: true,
    ...extraDeps,
  } satisfies HostRuntimeDeps)
  new IpcGatewayService(ctx)
  const osBridge = new OSBridgeService(ctx)
  return { ctx, osBridge }
}

describe('computeTrayPopupDimensions', () => {
  it('computes single-row compact horizontal popup dimensions and clamps width on narrow displays', () => {
    const emptyDims = computeTrayPopupDimensions([], 1920)
    expect(emptyDims.h).toBe(54)
    expect(emptyDims.w).toBeGreaterThanOrEqual(180)
    expect(emptyDims.w).toBeLessThanOrEqual(1920 - 24)

    const makeApp = (source: 'pinned' | 'overflow', idx: number): SystemTrayItem => ({
      id: `${source}:${idx}`,
      source,
      index: idx,
      kind: 'app',
      name: `App ${idx}`,
      shortLabel: `App ${idx}`,
    })
    const items: SystemTrayItem[] = [
      ...Array.from({ length: 4 }, (_, i) => makeApp('pinned', i)),
      ...Array.from({ length: 12 }, (_, i) => makeApp('overflow', i)),
      { id: 'sys:0', source: 'system', index: 0, kind: 'system', systemKind: 'ime-mode', name: '中文模式', shortLabel: '中' },
      { id: 'sys:1', source: 'system', index: 1, kind: 'system', systemKind: 'ime-layout', name: '微软拼音', shortLabel: '拼' },
      { id: 'sys:2', source: 'system', index: 2, kind: 'system', systemKind: 'network', name: '网络 ChinaNet', shortLabel: 'ChinaNet' },
      { id: 'sys:3', source: 'system', index: 3, kind: 'system', systemKind: 'volume', name: '音量 50%', shortLabel: '50%' },
      { id: 'sys:4', source: 'system', index: 4, kind: 'system', systemKind: 'notifications', name: '通知 4 个新通知', shortLabel: '4' },
    ]
    const wideDims = computeTrayPopupDimensions(items, 1920)
    expect(wideDims.h).toBe(54)
    expect(wideDims.w).toBeGreaterThan(560)
    expect(wideDims.w).toBeLessThanOrEqual(1920 - 24)

    const smallDims = computeTrayPopupDimensions(items.slice(0, 4), 1920)
    expect(smallDims.h).toBe(54)
    expect(smallDims.w).toBeLessThan(wideDims.w)

    const narrowDims = computeTrayPopupDimensions(items, 420)
    expect(narrowDims.w).toBe(420 - 24)
    expect(narrowDims.h).toBe(54)
  })
})

describe('TrayPopupView SSR & OSBridgeService self-routing', () => {
  it('renders compact horizontal strip with small app icons, inline system items, notifications count, refresh, and empty state', async () => {
    const viewModPath: string = '../packages/client-shell/src/compositor/tray-popup-app'
    const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
    const [{ TrayPopupView }, { I18nProvider }] = await Promise.all([
      import(viewModPath) as Promise<{ TrayPopupView: React.FC<Record<string, unknown>> }>,
      import(i18nModPath) as Promise<{
        I18nProvider: React.FC<{ locale: 'zh-CN' | 'en-US'; children?: React.ReactNode }>
      }>,
    ])
    const noop = () => undefined
    const items: SystemTrayItem[] = [
      {
        id: 'pinned:0:QQ',
        source: 'pinned',
        index: 0,
        kind: 'app',
        name: 'QQ',
        shortLabel: 'QQ',
        iconDataUrl: 'data:image/png;base64,AAA',
      },
      {
        id: 'overflow:0:Steam',
        source: 'overflow',
        index: 0,
        kind: 'app',
        name: 'Steam',
        shortLabel: 'Steam',
      },
      {
        id: 'system:0:中',
        source: 'system',
        index: 0,
        kind: 'system',
        systemKind: 'ime-mode',
        name: '中文模式',
        shortLabel: '中',
      },
      {
        id: 'system:1:50%',
        source: 'system',
        index: 1,
        kind: 'system',
        systemKind: 'volume',
        name: '音量 50%',
        shortLabel: '50%',
      },
      {
        id: 'system:2:notif',
        source: 'system',
        index: 2,
        kind: 'system',
        systemKind: 'notifications',
        name: '通知 4 个新通知 (请勿打扰)',
        shortLabel: '4',
      },
    ]

    const zhHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(TrayPopupView, {
          items,
          onRefresh: noop,
          onInvoke: noop,
          onContextMenu: noop,
        })
      )
    )
    expect(zhHtml).toContain('data-tray-horizontal-strip="true"')
    expect(zhHtml).toContain('flex-nowrap')
    expect(zhHtml).not.toContain('flex-wrap')
    expect(zhHtml).toContain('data-tray-section="pinned"')
    expect(zhHtml).toContain('data-tray-section="overflow"')
    expect(zhHtml).toContain('data-tray-section="system"')
    expect(zhHtml).toContain('data-tray-popup-refresh="true"')
    expect(zhHtml).toContain('w-6 h-6')
    expect(zhHtml).toContain('w-3.5 h-3.5')
    expect(zhHtml).toContain('data-tray-system-kind="notifications"')
    expect(zhHtml).toContain('>4<')
    expect(zhHtml).toContain('title="音量 50%"')
    expect(zhHtml).not.toContain('data-tray-popup-count="true"')
    expect(zhHtml).not.toContain('data-tray-popup-caption="true"')

    const enEmptyHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'en-US' },
        React.createElement(TrayPopupView, {
          items: [],
          onRefresh: noop,
          onInvoke: noop,
          onContextMenu: noop,
        })
      )
    )
    expect(enEmptyHtml).toContain('data-tray-horizontal-strip="true"')
    expect(enEmptyHtml).toContain('No system tray icons detected')
    expect(enEmptyHtml).toContain('data-tray-popup-refresh="true"')
  })

  it('routes self tray actions directly to popUpOwnTrayMenu and handles retired legacy bridge safely', async () => {
    const popUpSpy = vi.fn(() => true)
    const { ctx, osBridge } = await createTempHost({
      popUpOwnTrayMenu: popUpSpy,
    })

    expect(
      await osBridge.invokeSystemTrayItem({
        source: 'overflow',
        index: 0,
        name: 'superagent 桌面壳',
        isSelf: true,
      })
    ).toEqual({ ok: true })
    expect(
      await osBridge.openSystemTrayContextMenu({
        source: 'overflow',
        index: 0,
        name: 'superagent 桌面壳',
        isSelf: true,
      })
    ).toEqual({ ok: true })
    expect(popUpSpy).toHaveBeenCalledTimes(2)

    const extRes = await osBridge.openSystemTrayContextMenu({
      source: 'pinned',
      index: 0,
      name: 'QQ',
    })
    expect(extRes.ok).toBe(false)
    expect(extRes.error).toBe(
      process.platform === 'win32' ? 'tray_proxy_unavailable' : 'unsupported_platform'
    )

    await ctx.fiber.dispose()
  })

  it('routes proxy third-party icons, anti-self-loop guards, and rect reporting via NativeCoreTransport', async () => {
    const transport = new MockNativeTransport()
    await transport.connect()
    const popUpSpy = vi.fn(() => true)
    transport.mockHandler = (method) => {
      if (method === 'tray.list') {
        return {
          ok: true,
          proxyActive: true,
          items: [
            {
              id: 'tray-1',
              pinKey: 'guid:{11111111-2222-3333-4444-555555555555}',
              tip: 'WeChat\n3 new messages',
              hidden: false,
              isSelf: false,
              flashing: true,
              exePath: 'C:\\WeChat\\WeChat.exe',
              iconPngBase64: 'AAAA',
            },
            {
              id: 'tray-2',
              pinKey: 'hwnd:999:1',
              tip: 'superagent',
              hidden: false,
              isSelf: true,
              flashing: false,
            },
            {
              id: 'tray-hidden',
              tip: 'Hidden',
              hidden: true,
              isSelf: false,
            },
          ],
        }
      }
      return { ok: true }
    }

    const { ctx, osBridge } = await createTempHost({
      nativeTransport: transport,
      popUpOwnTrayMenu: popUpSpy,
    })

    const listed = await osBridge.listSystemTrayItems({
      trayBackend: 'proxy',
      ownTrayIconDataUrl: 'data:image/png;base64,SELF',
    })
    expect(listed.ok).toBe(true)
    const proxyItems = listed.items.filter((i) => i.origin === 'proxy')
    expect(proxyItems).toHaveLength(2)
    expect(proxyItems[0]).toMatchObject({
      proxyKey: 'tray-1',
      pinKey: 'guid:{11111111-2222-3333-4444-555555555555}',
      flashing: true,
      iconDataUrl: 'data:image/png;base64,AAAA',
    })
    expect(proxyItems[1]).toMatchObject({
      proxyKey: 'tray-2',
      isSelf: true,
      iconDataUrl: 'data:image/png;base64,SELF',
    })

    const reqsBeforeSelf = transport.requests.length
    expect(
      await osBridge.invokeSystemTrayItem({
        source: 'overflow',
        index: 1,
        name: 'superagent',
        isSelf: true,
        proxyKey: 'tray-2',
      })
    ).toEqual({ ok: true })
    expect(
      await osBridge.openSystemTrayContextMenu({
        source: 'overflow',
        index: 1,
        name: 'superagent',
        isSelf: true,
        proxyKey: 'tray-2',
      })
    ).toEqual({ ok: true })
    expect(popUpSpy).toHaveBeenCalledTimes(2)
    expect(
      transport.requests.slice(reqsBeforeSelf).some((r) => r.method === 'tray.invoke' || r.method === 'tray.contextMenu')
    ).toBe(false)

    expect(
      await osBridge.invokeSystemTrayItem({
        source: 'overflow',
        index: 0,
        name: 'WeChat',
        proxyKey: 'tray-1',
        screenX: 100,
        screenY: 200,
      })
    ).toEqual({ ok: true })
    expect(
      await osBridge.openSystemTrayContextMenu({
        source: 'overflow',
        index: 0,
        name: 'WeChat',
        proxyKey: 'tray-1',
        screenX: 120,
        screenY: 220,
      })
    ).toEqual({ ok: true })
    expect(transport.requests.some((r) => r.method === 'tray.invoke')).toBe(true)
    expect(transport.requests.some((r) => r.method === 'tray.contextMenu')).toBe(true)

    expect(
      osBridge.reportTrayItemRects(
        [{ id: 'proxy:tray-1', proxyKey: 'tray-1', rectPx: { x: 10, y: 20, w: 24, h: 24 } }],
        { x: 0, y: 0, w: 200, h: 48 }
      )
    ).toBe(true)
    const rectFire = transport.fired.find((f) => f.method === 'tray.reportRects')
    expect(rectFire?.params).toEqual({
      rects: [{ id: 'tray-1', rectPx: { x: 10, y: 20, w: 24, h: 24 } }],
      fallbackRectPx: { x: 0, y: 0, w: 200, h: 48 },
    })

    // Phase D: legacy UIA tray bridge is retired and returns tray_bridge_retired without calling tray.list.
    const listCallsBefore = transport.requests.filter((r) => r.method === 'tray.list').length
    const legacy = await osBridge.listSystemTrayItems({ trayBackend: 'uia-legacy' })
    expect(legacy).toEqual({
      ok: false,
      supported: false,
      items: [],
      error: 'tray_bridge_retired',
    })
    expect(transport.requests.filter((r) => r.method === 'tray.list').length).toBe(listCallsBefore)

    const viewModPath: string = '../packages/client-shell/src/compositor/tray-popup-app'
    const { toActionRequest } = (await import(viewModPath)) as {
      toActionRequest: (item: SystemTrayItem, sx?: number, sy?: number) => Record<string, unknown>
    }
    const proxyReq = toActionRequest(
      {
        id: 'proxy:tray-1',
        source: 'overflow',
        index: 0,
        kind: 'app',
        name: 'WeChat',
        shortLabel: 'WeChat',
        proxyKey: 'tray-1',
      },
      123,
      456
    )
    expect(proxyReq.proxyKey).toBe('tray-1')
    expect(proxyReq.screenX).toBeUndefined()
    expect(proxyReq.screenY).toBeUndefined()

    const legacyReq = toActionRequest(
      {
        id: 'pinned:0:QQ',
        source: 'pinned',
        index: 0,
        kind: 'app',
        name: 'QQ',
        shortLabel: 'QQ',
      },
      123,
      456
    )
    expect(legacyReq.screenX).toBe(123)
    expect(legacyReq.screenY).toBe(456)

    await ctx.fiber.dispose()
  })
})
