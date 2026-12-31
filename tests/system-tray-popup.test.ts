import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  IpcGatewayService,
  OSBridgeService,
  computeTrayPopupDimensions,
  matchAndNormalizeTrayItems,
  type HostRuntimeDeps,
  type RawTrayBridgePayload,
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

describe('matchAndNormalizeTrayItems', () => {
  it('matches pinned, overflow, self, GUID, tooltip, exe, residual running-proc items and classifies system items', () => {
    const fakePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII='
    const payload: RawTrayBridgePayload = {
      ok: true,
      runningProcs: [
        'securityhealthsystray.exe',
        'explorer.exe',
        'steam.exe',
        'qq.exe',
        'nvcontainer.exe',
        'wallpaper32.exe',
        'vmware-tray.exe',
        'epicgameslauncher.exe',
        'pad.console.host.exe',
        'jucheck.exe',
        'shanlingusbaudiocpl.exe',
        'paseo.exe',
        'v2rayn.exe',
        'superagent-runtime.exe',
      ],
      items: [
        {
          source: 'pinned',
          index: 0,
          kind: 'app',
          name: 'Windows 安全中心 - 不需要执行操作。',
        },
        {
          source: 'pinned',
          index: 1,
          kind: 'app',
          name: 'Steam - 正在同步',
        },
        {
          source: 'pinned',
          index: 2,
          kind: 'app',
          name: '蓝牙设备',
        },
        {
          source: 'pinned',
          index: 3,
          kind: 'app',
          name: 'QQ: 大树(1363558876)\n声音: 开启',
        },
        {
          source: 'overflow',
          index: 0,
          kind: 'app',
          name: '安全删除硬件并弹出媒体',
        },
        {
          source: 'overflow',
          index: 1,
          kind: 'app',
          name: 'NVIDIA 设置',
        },
        {
          source: 'overflow',
          index: 2,
          kind: 'app',
          name: '[VMess] 233boy-tcp-43.135.12.201',
        },
        {
          source: 'overflow',
          index: 3,
          kind: 'app',
          name: 'Paseo',
        },
        {
          source: 'overflow',
          index: 4,
          kind: 'app',
          name: 'superagent 桌面壳',
        },
        {
          source: 'overflow',
          index: 5,
          kind: 'app',
          name: '神秘运行中应用',
        },
        {
          source: 'overflow',
          index: 6,
          kind: 'app',
          name: '无图标占位程序',
        },
        {
          source: 'system',
          index: 0,
          kind: 'system',
          className: 'SystemTray.NormalButton',
          name: '托盘输入指示器 中文模式\n单击右键以查看更多选项',
          glyph: '\uE982',
        },
        {
          source: 'system',
          index: 1,
          kind: 'system',
          className: 'SystemTray.NormalButton',
          name: '托盘输入指示器 中文(简体，中国)\n微软拼音',
        },
        {
          source: 'system',
          index: 2,
          kind: 'system',
          className: 'SystemTray.AccentButton',
          name: '网络 ChinaNet-Vn6i\nInternet 访问',
        },
        {
          source: 'system',
          index: 3,
          kind: 'system',
          className: 'SystemTray.OmniButtonRight',
          name: '音量 扬声器 (A3): 50%',
        },
        {
          source: 'system',
          index: 4,
          kind: 'system',
          className: 'SystemTray.OmniButtonRight',
          name: '通知 4 个新通知 (请勿打扰)',
          glyph: '\uF2A8',
        },
        {
          source: 'system',
          index: 5,
          kind: 'system',
          className: 'SystemTray.OmniButtonRight',
          name: '没有新通知',
          glyph: '\uF2A8',
        },
      ],
      registry: [
        {
          key: 'sec',
          executablePath: 'C:\\Windows\\System32\\SecurityHealthSystray.exe',
          iconGuid: '{BA82E2DC-F405-47AD-B032-CF0FAA0E3933}',
          isPromoted: 1,
          iconPngBase64: `SEC_${fakePng}`,
        },
        {
          key: 'steam',
          executablePath: 'C:\\Steam\\steam.exe',
          initialTooltip: 'Steam',
          isPromoted: 1,
          iconPngBase64: `STEAM_${fakePng}`,
        },
        {
          key: 'bt',
          executablePath: 'C:\\Windows\\explorer.exe',
          iconGuid: '{6DA68F06-00F1-4E6E-8158-7F1FFD4F9DB9}',
          isPromoted: 1,
          iconPngBase64: `BT_${fakePng}`,
        },
        {
          key: 'qq',
          executablePath: 'C:\\QQ\\QQ.exe',
          initialTooltip: 'QQ: 大树(1363558876) 声音: 开启',
          isPromoted: 1,
          iconPngBase64: `QQ_${fakePng}`,
        },
        {
          key: 'eject',
          executablePath: 'C:\\Windows\\explorer.exe',
          iconGuid: '{7820AE78-23E3-4229-82C1-E41CB67D5B9C}',
          isPromoted: 0,
          iconPngBase64: `EJECT_${fakePng}`,
        },
        {
          key: 'nv',
          executablePath: 'C:\\NVIDIA\\nvcontainer.exe',
          initialTooltip: 'NVIDIA 设置',
          isPromoted: -1,
          iconPngBase64: `NV_${fakePng}`,
        },
        {
          key: 'v2ray',
          executablePath: 'D:\\v2rayN\\v2rayN.exe',
          iconGuid: '{858C59DF-4639-8F04-4129-CD67E8D4F448}',
          isPromoted: -1,
          iconPngBase64: `V2RAY_${fakePng}`,
        },
        {
          key: 'paseo',
          executablePath: 'C:\\Paseo\\Paseo.exe',
          initialTooltip: '',
          isPromoted: -1,
          iconPngBase64: `PASEO_${fakePng}`,
        },
        {
          key: 'mystery',
          executablePath: 'C:\\Mystery\\pad.console.host.exe',
          initialTooltip: '',
          isPromoted: -1,
          iconPngBase64: `RESIDUAL_${fakePng}`,
        },
      ],
    }

    const items = matchAndNormalizeTrayItems(payload, {
      ownTrayIconDataUrl: 'data:image/png;base64,SELF_ICON',
    })
    const byNamePrefix = (prefix: string) => items.find((i) => i.name.startsWith(prefix))!

    expect(byNamePrefix('Windows 安全中心').iconDataUrl).toContain('SEC_')
    expect(byNamePrefix('Steam').iconDataUrl).toContain('STEAM_')
    expect(byNamePrefix('蓝牙设备').iconDataUrl).toContain('BT_')
    expect(byNamePrefix('QQ:').iconDataUrl).toContain('QQ_')
    expect(byNamePrefix('QQ:').shortLabel).toBe('QQ: 大树(1363558876)')
    expect(byNamePrefix('安全删除硬件').iconDataUrl).toContain('EJECT_')
    expect(byNamePrefix('NVIDIA').iconDataUrl).toContain('NV_')
    expect(byNamePrefix('[VMess]').iconDataUrl).toContain('V2RAY_')
    expect(byNamePrefix('Paseo').iconDataUrl).toContain('PASEO_')
    expect(byNamePrefix('superagent').isSelf).toBe(true)
    expect(byNamePrefix('superagent').iconDataUrl).toBe('data:image/png;base64,SELF_ICON')
    expect(byNamePrefix('神秘运行中应用').iconDataUrl).toContain('RESIDUAL_')
    expect(byNamePrefix('无图标占位程序').iconDataUrl).toBeUndefined()

    const imeMode = items.find((i) => i.systemKind === 'ime-mode')!
    const imeLayout = items.find((i) => i.systemKind === 'ime-layout')!
    const net = items.find((i) => i.systemKind === 'network')!
    const vol = items.find((i) => i.systemKind === 'volume')!
    const notifItems = items.filter((i) => i.systemKind === 'notifications')
    expect(imeMode.shortLabel).toBe('中')
    expect(imeLayout.shortLabel).toBe('拼')
    expect(net.shortLabel).toBe('ChinaNet-Vn6i')
    expect(vol.shortLabel).toBe('50%')
    expect(notifItems).toHaveLength(2)
    expect(notifItems[0].shortLabel).toBe('4')
    expect(notifItems[1].shortLabel).toBe('通知')
  })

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

  it('routes self tray actions directly to popUpOwnTrayMenu and handles missing bridge safely', async () => {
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
      process.platform === 'win32' ? 'tray_bridge_missing' : 'unsupported_platform'
    )

    await ctx.fiber.dispose()
  })
})
