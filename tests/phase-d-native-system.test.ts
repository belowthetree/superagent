import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  EdgeDockManagerService,
  IpcGatewayService,
  JitCompilerService,
  MockNativeTransport,
  NativeSystemServices,
  NotificationCenterService,
  OSBridgeService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  DEFAULT_NATIVE_SYSTEM_CONFIG,
  DeskPluginManifestSchema,
  PERMISSION_LABELS,
  PERMISSION_LABELS_EN,
  PLUGIN_PERMISSIONS,
  PluginPermissionSchema,
  SENSITIVE_PERMISSIONS,
  type WindowsToastSnapshotItem,
} from '@superagent/shared'
import {
  dispatchRemoteRpc,
  isForbiddenRemoteRpc,
  type RemoteRpcContext,
} from '../packages/builtin-plugins/src/plugin-remote-bridge/acl'
import { buildRemoteDirectorySnapshot } from '../packages/builtin-plugins/src/plugin-remote-bridge/directory-aggregator'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createPhaseDHost(extra: { transport?: MockNativeTransport; disableWin32Mutations?: boolean } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-phase-d-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(userdataDir, { recursive: true })
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const ctx = new Context()
  ctx.provide('hostDeps', {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    isSmokeTest: true,
    disableWin32Mutations: extra.disableWin32Mutations ?? true,
    ...(extra.transport ? { nativeTransport: extra.transport } : {}),
  } satisfies HostRuntimeDeps)
  new IpcGatewayService(ctx)
  const configPatch = new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  const osBridge = new OSBridgeService(ctx)
  const sandboxHost = new SandboxHostService(ctx, {})
  new EdgeDockManagerService(ctx, {})
  const notifications = new NotificationCenterService(ctx)
  const nativeSystem = new NativeSystemServices(ctx)

  return { ctx, userdataDir, configPatch, osBridge, notifications, nativeSystem, sandboxHost }
}

describe('Phase D: Windows notification fusion, dismissal mask & remote isolation', () => {
  it('persists dismissal mask bound to arrivalTimeMs, survives restart, resists reboot ID reuse, and GCs vanished items', async () => {
    const { ctx, userdataDir, notifications } = await createPhaseDHost()

    notifications.notify({
      routerId: 'router-a',
      title: 'Router Msg',
      message: 'From superagent router',
      displayMode: 'persistent',
    })

    const toast1: WindowsToastSnapshotItem = {
      toastId: '42',
      externalAppId: 'Contoso.App',
      appName: 'Contoso',
      title: 'Build Finished',
      message: 'All green',
      launchArgs: 'open=42',
      activationType: 'foreground',
      hasInteractiveActions: false,
      arrivalTimeMs: 1_700_000_001_000,
      expiresOnReboot: false,
    }
    const toast2: WindowsToastSnapshotItem = {
      toastId: '43',
      externalAppId: 'Fabrikam.Mail',
      appName: 'Mail',
      title: 'New Email',
      message: 'Hello',
      launchArgs: '',
      activationType: 'foreground',
      hasInteractiveActions: false,
      arrivalTimeMs: 1_700_000_002_000,
      expiresOnReboot: false,
    }

    notifications.syncWindowsNotifications([toast1, toast2])
    expect(notifications.getState().active.filter((n) => n.source === 'windows')).toHaveLength(2)

    // Dismiss toast1 -> mask persists to disk.
    expect(notifications.dismiss('win-42-1700000001000')).toBe(true)
    expect(notifications.getDismissedWindowsNotifications()).toEqual({ '42': 1_700_000_001_000 })
    await notifications.flushPersist()

    // Re-sync with same (toastId, arrivalTimeMs) keeps toast1 suppressed.
    notifications.syncWindowsNotifications([toast1, toast2])
    expect(
      notifications.getState().active.filter((n) => n.source === 'windows').map((n) => n.windowsToastId)
    ).toEqual(['43'])

    // Reboot ID reuse: toastId '42' arrives with a newer arrivalTimeMs -> MUST NOT be suppressed, old mask GC'd.
    const toast1Reused: WindowsToastSnapshotItem = {
      ...toast1,
      title: 'Fresh After Reboot',
      arrivalTimeMs: 1_700_000_099_000,
    }
    const res = notifications.syncWindowsNotifications([toast1Reused, toast2])
    expect(res.gcRemovedCount).toBe(1)
    expect(notifications.getDismissedWindowsNotifications()).toEqual({})
    expect(
      notifications.getState().active.filter((n) => n.source === 'windows').map((n) => n.title)
    ).toEqual(expect.arrayContaining(['Fresh After Reboot', 'New Email']))

    // Dismiss toast2, persist, restart NotificationCenterService, verify mask survives restart and GCs when vanished.
    notifications.dismiss('win-43-1700000002000')
    await notifications.flushPersist()
    await ctx.fiber.dispose()

    const ctx2 = new Context()
    ctx2.provide('hostDeps', {
      userdataDir,
      repoRoot: path.dirname(userdataDir),
      sharedRuntimeDir: path.join(path.dirname(userdataDir), 'shared-runtime'),
      isSmokeTest: true,
      disableWin32Mutations: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx2)
    new ConfigPatchService(ctx2)
    new PluginProtocolService(ctx2)
    new JitCompilerService(ctx2)
    new OSBridgeService(ctx2)
    new SandboxHostService(ctx2, {})
    new EdgeDockManagerService(ctx2, {})
    const restored = new NotificationCenterService(ctx2)
    expect(restored.getDismissedWindowsNotifications()).toEqual({ '43': 1_700_000_002_000 })

    // Snapshot no longer contains toast2 -> auto-GC removes '43' mask entry.
    const gcRes = restored.syncWindowsNotifications([toast1Reused])
    expect(gcRes.gcRemovedCount).toBe(1)
    expect(restored.getDismissedWindowsNotifications()).toEqual({})

    await ctx2.fiber.dispose()
  })

  it('blocks Phase D RPC prefixes and strips Windows notifications from RemoteBridgeService', async () => {
    for (const method of [
      'sysNotify.list',
      'sysNotify.activate',
      'media.getState',
      'media.control',
      'audio.getState',
      'audio.setMasterVolume',
      'quickSettings.getState',
      'quickSettings.ejectDrive',
      'clipboardHistory.list',
      'clipboardHistory.ocr',
      'nativeSystem.getConfig',
      'nativeSystem.updateConfig',
    ]) {
      expect(isForbiddenRemoteRpc(method)).toBe(true)
    }

    const { ctx, notifications } = await createPhaseDHost()
    const r = notifications.notify({
      routerId: 'router-1',
      title: 'Router Only',
      message: 'Visible remotely',
      displayMode: 'persistent',
    })
    notifications.syncWindowsNotifications([
      {
        toastId: '99',
        externalAppId: 'Secret.WinApp',
        appName: 'WinApp',
        title: 'Local Windows Toast',
        message: 'Must not leak to mobile',
        launchArgs: '',
        activationType: 'foreground',
        hasInteractiveActions: false,
        arrivalTimeMs: 1_700_000_123_000,
        expiresOnReboot: false,
      },
    ])

    // Desktop state contains both router and windows notifications.
    expect(notifications.getState().active).toHaveLength(2)

    const rc: RemoteRpcContext = {
      ctx,
      deviceId: 'dev-1',
      permissions: new Set(['notifications.read', 'notifications.operate']),
      directoryRevision: () => 1,
      timelineProjector: {} as RemoteRpcContext['timelineProjector'],
      sendIdempotency: {} as RemoteRpcContext['sendIdempotency'],
      subscribeDirectory: () => undefined,
      unsubscribeDirectory: () => undefined,
      subscribeTimeline: () => undefined,
      unsubscribeTimeline: () => undefined,
      setRemoteFocusedSession: () => undefined,
      revokeSelf: async () => ({ ok: true }),
      getSelfInfo: async () => null,
    }

    const remoteState = (await dispatchRemoteRpc(rc, 'notifications.getState', {})) as ReturnType<
      NotificationCenterService['getState']
    >
    expect(remoteState.active.map((n) => n.id)).toEqual([r.notificationId])
    expect(remoteState.unreadCount).toBe(1)

    // Mock minimal agent service for directory snapshot check.
    ctx.provide('agent', {
      listSessions: async () => [],
      listWorkspaces: async () => [],
      listPendingApprovals: () => [],
      listPendingQuestions: () => [],
      getStatus: () => ({ activeRuns: [] }),
    } as never)
    const dirSnap = await buildRemoteDirectorySnapshot(
      ctx,
      new Set(['notifications.read']),
      1
    )
    expect(dirSnap.notifications?.active.map((n) => n.id)).toEqual([r.notificationId])

    // Remote dismiss / dismissAll / triggerAction cannot touch Windows notifications.
    expect(await dispatchRemoteRpc(rc, 'notifications.dismiss', { id: 'win-99-1700000123000' })).toBe(false)
    expect(
      await dispatchRemoteRpc(rc, 'notifications.triggerAction', {
        notificationId: 'win-99-1700000123000',
        actionId: 'open',
      })
    ).toEqual({ ok: false, message: '未找到指定通知' })
    const dismissedAll = (await dispatchRemoteRpc(rc, 'notifications.dismissAll', {
      includePersistent: true,
    })) as { dismissedCount: number }
    expect(dismissedAll.dismissedCount).toBe(1)
    expect(notifications.getState().active.map((n) => n.source)).toEqual(['windows'])

    await ctx.fiber.dispose()
  })
})

describe('Phase D: 4-place sandbox permissions & lazy default-OFF NativeSystemServices', () => {
  it('registers all 5 Phase D permissions across manifest constants, Zod schema, and labels', () => {
    const expected = [
      'sys.notify',
      'sys.media',
      'sys.audio',
      'sys.quickSettings',
      'clipboard.history',
    ] as const
    for (const p of expected) {
      expect(PLUGIN_PERMISSIONS).toContain(p)
      expect(SENSITIVE_PERMISSIONS.has(p)).toBe(true)
      expect(PERMISSION_LABELS[p]).toBeTruthy()
      expect(PERMISSION_LABELS_EN[p]).toBeTruthy()
      expect(PluginPermissionSchema.parse(p)).toBe(p)
    }
    const parsed = DeskPluginManifestSchema.parse({
      id: 'test.phase-d',
      name: 'Phase D Test',
      version: '1.0.0',
      tier: 1,
      mountMode: 'headless',
      defaultRect: { x: 0, y: 0, w: 100, h: 100 },
      permissions: [...expected],
    })
    expect(parsed.permissions).toEqual([...expected])
  })

  it('enforces sandbox permission checks and blocks *.configure / nativeSystem.* methods', async () => {
    const { ctx, sandboxHost } = await createPhaseDHost()
    const pluginId = 'test.phase-d-perm'
    // Register minimal plugin entry directly for handlePluginCall verification.
    const pluginsMap = (sandboxHost as unknown as {
      plugins: Map<string, { state: { status: string; manifest: Record<string, unknown> }; oncePermissions: Set<string>; busUnsubs: Map<string, () => void> }>
    }).plugins
    pluginsMap.set(pluginId, {
      state: {
        status: 'running',
        manifest: { id: pluginId, name: 'Perm', version: '1.0.0', tier: 1, mountMode: 'headless', permissions: [] },
      },
      oncePermissions: new Set(),
      busUnsubs: new Map(),
    })

    const ensureSpy = vi.spyOn(
      sandboxHost as unknown as { ensurePermission: () => Promise<boolean> },
      'ensurePermission'
    )

    // Without permission -> rejected with exact required permission name.
    ensureSpy.mockResolvedValue(false)
    for (const [method, perm] of [
      ['sysNotify.list', 'sys.notify'],
      ['media.getState', 'sys.media'],
      ['audio.getState', 'sys.audio'],
      ['quickSettings.getState', 'sys.quickSettings'],
      ['clipboardHistory.list', 'clipboard.history'],
    ] as const) {
      await expect(sandboxHost.handlePluginCall(pluginId, method, [])).rejects.toThrow(
        `requires "${perm}"`
      )
    }

    // With permission -> reaches local gateway RPC (which returns subsystem_disabled by default).
    ensureSpy.mockResolvedValue(true)
    for (const method of [
      'sysNotify.list',
      'media.getState',
      'audio.getState',
      'quickSettings.getState',
      'clipboardHistory.list',
    ]) {
      const res = (await sandboxHost.handlePluginCall(pluginId, method, [])) as {
        ok: boolean
        error?: string
      }
      expect(res.ok).toBe(false)
      expect(res.error).toBe('subsystem_disabled')
    }

    // Configuration RPCs MUST NEVER be callable from sandboxed plugins.
    for (const forbidden of [
      'sysNotify.configure',
      'media.configure',
      'audio.configure',
      'quickSettings.configure',
      'clipboardHistory.configure',
      'nativeSystem.updateConfig',
      'nativeSystem.getConfig',
    ]) {
      await expect(sandboxHost.handlePluginCall(pluginId, forbidden, [{}])).rejects.toThrow(
        'Disallowed sandbox RPC method'
      )
    }

    await ctx.fiber.dispose()
  })

  it('defaults all winrt-system subsystems OFF and re-pushes only enabled ones on reconnect', async () => {
    const transport = new MockNativeTransport()
    await transport.connect()
    const { ctx, nativeSystem, notifications } = await createPhaseDHost({ transport })
    await new Promise((r) => setTimeout(r, 20))

    expect(nativeSystem.getConfig()).toEqual(DEFAULT_NATIVE_SYSTEM_CONFIG)
    expect(Object.values(nativeSystem.getConfig()).every((v) => v === false)).toBe(true)

    // When disabled, calls return subsystem_disabled with zero pipe requests.
    const reqsBefore = transport.requests.length
    expect((await nativeSystem.listWindowsNotifications()).error).toBe('subsystem_disabled')
    expect(((await nativeSystem.getMediaState()) as { error?: string }).error).toBe('subsystem_disabled')
    expect(((await nativeSystem.getAudioState()) as { error?: string }).error).toBe('subsystem_disabled')
    expect(((await nativeSystem.getQuickSettingsState()) as { error?: string }).error).toBe('subsystem_disabled')
    expect((await nativeSystem.listClipboardHistory()).error).toBe('subsystem_disabled')
    expect(transport.requests.length).toBe(reqsBefore)

    // Enable sysNotify & media only.
    const firedBefore = transport.fired.length
    await nativeSystem.updateConfig({ sysNotify: true, media: true })
    const toggleFires = transport.fired.slice(firedBefore)
    expect(toggleFires).toContainEqual({ method: 'sysNotify.configure', params: { enabled: true } })
    expect(toggleFires).toContainEqual({ method: 'media.configure', params: { enabled: true } })
    expect(toggleFires.some((f) => f.method === 'audio.configure')).toBe(false)
    expect(toggleFires.some((f) => f.method === 'quickSettings.configure')).toBe(false)
    expect(toggleFires.some((f) => f.method === 'clipboardHistory.configure')).toBe(false)

    // Incoming sysNotify.snapshot event syncs into NotificationCenterService.
    transport.emitMockEvent('sysNotify.snapshot', {
      available: true,
      items: [
        {
          toastId: '7',
          externalAppId: 'App.Test',
          appName: 'TestApp',
          title: 'Live Toast',
          message: 'Arrived over pipe',
          launchArgs: '',
          activationType: 'foreground',
          hasInteractiveActions: false,
          arrivalTimeMs: 1_700_000_555_000,
          expiresOnReboot: false,
        },
      ],
    })
    expect(notifications.getState().active.some((n) => n.title === 'Live Toast')).toBe(true)

    // Reconnect re-pushes ONLY enabled subsystems.
    const beforeReconnect = transport.fired.length
    transport.emitMockEvent('transport:reconnected', { crashCount: 1 })
    const afterReconnect = transport.fired.slice(beforeReconnect)
    expect(afterReconnect).toEqual([
      { method: 'sysNotify.configure', params: { enabled: true } },
      { method: 'media.configure', params: { enabled: true } },
    ])

    await ctx.fiber.dispose()
  })

  it('preserves dismissal masks on degraded snapshots, isolates Windows toasts from persistent cap, and validates finite numeric inputs', async () => {
    const transport = new MockNativeTransport()
    await transport.connect()
    const { ctx, nativeSystem, notifications } = await createPhaseDHost({ transport })
    await nativeSystem.updateConfig({
      sysNotify: true,
      audio: true,
      quickSettings: true,
    })

    // Seed 10 persistent router notifications and 12 active Windows notifications.
    for (let i = 0; i < 10; i++) {
      notifications.notify({
        routerId: `router-${i}`,
        title: `Router ${i}`,
        message: `Msg ${i}`,
        displayMode: 'persistent',
      })
    }
    const winToasts: WindowsToastSnapshotItem[] = Array.from({ length: 12 }, (_, i) => ({
      toastId: `w-${i}`,
      externalAppId: `App.${i}`,
      appName: `App${i}`,
      title: `Win Toast ${i}`,
      message: `Body ${i}`,
      launchArgs: '',
      activationType: 'foreground',
      hasInteractiveActions: false,
      arrivalTimeMs: 1_700_000_600_000 + i * 1000,
      expiresOnReboot: false,
    }))
    notifications.syncWindowsNotifications(winToasts)
    expect(notifications.getState().active.filter((n) => n.source !== 'windows')).toHaveLength(10)
    expect(notifications.getState().active.filter((n) => n.source === 'windows')).toHaveLength(12)

    // Adding an 11th persistent router notification evicts ONLY the oldest router notification (not Windows toasts).
    notifications.notify({
      routerId: 'router-10',
      title: 'Router 10',
      message: 'Msg 10',
      displayMode: 'persistent',
    })
    expect(notifications.getState().active.filter((n) => n.source !== 'windows')).toHaveLength(10)
    expect(notifications.getState().active.filter((n) => n.source === 'windows')).toHaveLength(12)
    expect(notifications.getState().history.some((n) => n.source === 'windows')).toBe(false)

    // Direct sysNotify.dismiss updates NotificationCenterService dismissal mask and removes active toast.
    await nativeSystem.dismissWindowsNotification('w-0', 1_700_000_600_000)
    expect(notifications.getDismissedWindowsNotifications()).toEqual({ 'w-0': 1_700_000_600_000 })
    expect(
      notifications.getState().active.some((n) => n.windowsToastId === 'w-0')
    ).toBe(false)

    // Degraded snapshots (available: false, items: []) MUST NOT wipe dismissal mask or active Windows toasts.
    transport.emitMockEvent('sysNotify.snapshot', {
      available: false,
      degradedReason: 'winsqlite3_unavailable',
      items: [],
    })
    transport.mockHandler = (method) => {
      if (method === 'sysNotify.list') {
        return { available: false, degradedReason: 'winsqlite3_unavailable', items: [] }
      }
      return { ok: true }
    }
    const listRes = await nativeSystem.listWindowsNotifications()
    expect(listRes.available).toBe(false)
    expect(notifications.getDismissedWindowsNotifications()).toEqual({ 'w-0': 1_700_000_600_000 })
    expect(notifications.getState().active.filter((n) => n.source === 'windows')).toHaveLength(11)

    // Non-finite numeric inputs fail fast without issuing transport requests.
    const reqsBefore = transport.requests.length
    expect(await nativeSystem.setMasterVolume(Number.NaN)).toEqual({ ok: false, error: 'invalid_volume' })
    expect(await nativeSystem.setAppAudioVolume(Number.NaN, 50)).toEqual({ ok: false, error: 'invalid_pid' })
    expect(await nativeSystem.setAppAudioVolume(123, Number.POSITIVE_INFINITY)).toEqual({
      ok: false,
      error: 'invalid_volume',
    })
    expect(await nativeSystem.setDisplayBrightness('internal:lcd', Number.NaN)).toEqual({
      ok: false,
      error: 'invalid_brightness',
    })
    expect(transport.requests.length).toBe(reqsBefore)

    await ctx.fiber.dispose()
  })
})
