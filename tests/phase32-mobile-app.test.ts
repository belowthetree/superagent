import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { normalizeTimelineSessionState } from '@superagent/remote-client'
import {
  bytesToBase64Url,
  generateDeviceKeyPair,
  generateNoiseKeyPair,
  serializeDeviceKeyPair,
  type RemoteDirectorySnapshot,
  type RemoteSessionSummary,
} from '@superagent/remote-protocol'
import {
  buildWorkspacesViewModel,
  canDeleteSessions,
  getWorkspacePathTail,
} from '../packages/mobile-app/src/lib/workspace-view-model'
import {
  buildFailureAnalysisPrompt,
  buildRouterSessionsViewModel,
  partitionProgressItems,
} from '../packages/mobile-app/src/lib/router-view-model'
import {
  decorateModeOptions,
  filterMobileSlashCommands,
  resolveMobileSessionComposerState,
  resolveMobileSlashAction,
  resolveSessionSiblingTabs,
  shouldShowMultiAgentTabBar,
} from '../packages/mobile-app/src/lib/chat-view-model'
import {
  InMemoryKeyValueBackend,
  KeystoreBackedRemoteStorage,
} from '../packages/mobile-app/src/lib/secure-storage'
import {
  HostManager,
  redactSensitiveText,
} from '../packages/mobile-app/src/lib/host-manager'
import { computeScaledDimensions } from '../packages/mobile-app/src/lib/image-compress'
import {
  isAllowedRelayWsUrl,
  isAllowedRemoteWsUrl,
  isPrivateOrLocalHost,
  isSafeExternalHttpUrl,
  validateRemoteHostEndpoints,
} from '../packages/mobile-app/src/lib/network-policy'
import { resolveMobileBackAction } from '../packages/mobile-app/src/lib/native-bridge'
import { computeVersionCode } from '../packages/mobile-app/src/lib/version-code'
import {
  buildJdkChildEnv,
  hasRequiredAndroidJdkTools,
  parseBuildTarget,
  parseGradleJavaInstallationPaths,
  parseJavaMajorVersion,
  probeJdkCandidates,
  selectCompatibleJdk,
  validateJavaVersion,
  computeVersionCode as scriptComputeVersionCode,
} from '../scripts/build-apk.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function makeSession(overrides: Partial<RemoteSessionSummary> & { id: string }): RemoteSessionSummary {
  return {
    title: overrides.id,
    runtimeId: 'builtin',
    sessionKind: 'worker',
    pinned: false,
    archived: false,
    unread: false,
    status: 'idle',
    messageCount: 1,
    updatedAt: 1000,
    ...overrides,
  }
}

describe('Phase 32.4 – 32.5 — Mobile App view models, security, and Android contracts', () => {
  it('builds workspace directory view model with search, 3 view modes, and sessions.delete gating', () => {
    const t1 = makeSession({ id: 's1', title: 'Alpha Main', workspaceId: 'w1', tabLabel: 'Planner', status: 'running', updatedAt: 300, lastPreview: 'working on API' })
    const t2 = makeSession({ id: 's2', title: 'Alpha Main', workspaceId: 'w1', tabLabel: 'Reviewer', status: 'waiting-approval', updatedAt: 200 })
    const tPinned = makeSession({ id: 's3', title: 'Pinned Note', pinned: true, status: 'unread', updatedAt: 100 })
    const tArch = makeSession({ id: 's4', title: 'Old Archive', archived: true, updatedAt: 50 })

    const snap: RemoteDirectorySnapshot = {
      revision: 1,
      ts: 500,
      workspaces: [{ id: 'w1', name: 'Core Repo', rootPath: 'E:\\Project\\core-repo', color: '#0a84ff', createdAt: 1, updatedAt: 1 }],
      sessionGroups: [
        { key: 'grp-1', isGroup: true, groupId: 'grp-1', title: 'Alpha Main', workspaceId: 'w1', pinned: false, archived: false, updatedAt: 300, status: 'waiting-approval', hasUnread: false, activeTabs: [t1, t2], archivedTabs: [] },
        { key: 's3', isGroup: false, title: 'Pinned Note', pinned: true, archived: false, updatedAt: 100, status: 'unread', hasUnread: true, activeTabs: [tPinned], archivedTabs: [] },
        { key: 's4', isGroup: false, title: 'Old Archive', pinned: false, archived: true, updatedAt: 50, status: 'idle', hasUnread: false, activeTabs: [], archivedTabs: [tArch] },
      ],
      routers: [],
      pendingApprovals: [],
      pendingQuestions: [],
      notifications: null,
    }

    const all = buildWorkspacesViewModel(snap, '')
    expect(all.pinned.map((g) => g.key)).toEqual(['s3'])
    expect(all.workspaceSections).toHaveLength(1)
    expect(all.workspaceSections[0].pathTail).toBe('core-repo')
    expect(all.workspaceSections[0].waitingApprovalCount).toBe(1)
    expect(all.archived.map((g) => g.key)).toEqual(['s4'])
    expect(all.statusSections.map((s) => s.status)).toEqual(['waiting-approval', 'unread'])
    expect(all.timeSorted.map((g) => g.key)).toEqual(['grp-1', 's3'])

    // Search matches tabLabel, preview, and workspace name
    expect(buildWorkspacesViewModel(snap, 'Reviewer').workspaceSections[0].groups).toHaveLength(1)
    expect(buildWorkspacesViewModel(snap, 'working on api').workspaceSections[0].groups).toHaveLength(1)
    expect(buildWorkspacesViewModel(snap, 'Core Repo').workspaceSections[0].groups).toHaveLength(1)
    expect(buildWorkspacesViewModel(snap, 'no-such-match').totalActiveCount).toBe(0)

    expect(getWorkspacePathTail('C:\\Users\\demo\\my-app')).toBe('my-app')
    expect(canDeleteSessions(['sessions.read', 'sessions.write'])).toBe(false)
    expect(canDeleteSessions(['sessions.read', 'sessions.delete'])).toBe(true)
  })

  it('builds 3-category router sessions view model and CI failure analysis prompt', () => {
    const primary = makeSession({ id: 'r-main', title: 'Main Router', sessionKind: 'router', routerId: 'r1', updatedAt: 500 })
    const bgActive = makeSession({ id: 'r-bg1', title: 'Cron Run', sessionKind: 'router', routerId: 'r1', updatedAt: 400 })
    const bgArchived = makeSession({ id: 'r-bg2', title: 'Old Trigger', sessionKind: 'router', routerId: 'r1', archived: true, updatedAt: 100 })

    const vm = buildRouterSessionsViewModel(
      {
        summary: {
          id: 'r1',
          name: 'Ops',
          enabled: true,
          runtimeId: 'builtin',
          scopeMode: 'explicit',
          workspaceCount: 1,
          activeSessionCount: 1,
          waitingApprovalCount: 0,
          activeTriggerCount: 1,
          errorTriggerCount: 1,
          runningProgressCount: 0,
          unreadMailboxCount: 0,
          hasError: true,
        },
        primarySession: primary,
        routerRunSessions: [primary, bgActive, bgArchived],
        managedWorkspaceIds: ['w1'],
        recentDispatches: [],
      },
      [{ id: 'w1', name: 'Ops WS', createdAt: 1, updatedAt: 1 }]
    )
    expect(vm.primarySession?.id).toBe('r-main')
    expect(vm.backgroundActiveSessions.map((s) => s.id)).toEqual(['r-bg1'])
    expect(vm.backgroundArchivedSessions.map((s) => s.id)).toEqual(['r-bg2'])
    expect(vm.managedWorkspaces.map((w) => w.name)).toEqual(['Ops WS'])

    const part = partitionProgressItems({
      triggerId: 't1',
      providerType: 'github.repo',
      overallStatus: 'failed',
      headline: 'CI failed',
      updatedAt: 1000,
      items: [
        { id: 'ci-1', title: 'Build APK', status: 'failed', hasLazyDetail: true, updatedAt: 900 },
        { id: 'ci-2', title: 'Lint', status: 'success', group: 'finished', updatedAt: 800 },
      ],
    })
    expect(part.activeItems.map((i) => i.id)).toEqual(['ci-1'])
    expect(part.finishedItems.map((i) => i.id)).toEqual(['ci-2'])
    const prompt = buildFailureAnalysisPrompt('GitHub CI', part.activeItems[0])
    expect(prompt).toContain('GitHub CI')
    expect(prompt).toContain('Build APK')
  })

  it('shows multi-agent tab bar always for worker sessions, hides for router sessions, and flags full-access modes', () => {
    expect(shouldShowMultiAgentTabBar({ sessionKind: 'worker' })).toBe(true)
    expect(shouldShowMultiAgentTabBar({ sessionKind: undefined })).toBe(true)
    expect(shouldShowMultiAgentTabBar({ sessionKind: 'router' })).toBe(false)
    expect(shouldShowMultiAgentTabBar(null)).toBe(false)

    const modes = decorateModeOptions(
      [
        { id: 'default', label: 'Default' },
        { id: 'full-access', label: 'Full Access' },
      ],
      'codex'
    )
    expect(modes[0].isDangerous).toBe(false)
    expect(modes[1].isDangerous).toBe(true)

    const snap: RemoteDirectorySnapshot = {
      revision: 1,
      ts: 1,
      workspaces: [],
      sessionGroups: [
        {
          key: 'grp-x',
          isGroup: true,
          groupId: 'grp-x',
          title: 'X',
          pinned: false,
          archived: false,
          updatedAt: 1,
          status: 'idle',
          hasUnread: false,
          activeTabs: [makeSession({ id: 'a' })],
          archivedTabs: [makeSession({ id: 'b', tabArchived: true })],
        },
      ],
      routers: [],
      pendingApprovals: [],
      pendingQuestions: [],
      notifications: null,
    }
    const sib = resolveSessionSiblingTabs(snap, 'a')
    expect(sib.activeTabs.map((t) => t.id)).toEqual(['a'])
    expect(sib.archivedTabs.map((t) => t.id)).toEqual(['b'])
  })

  it('isolates device private keys from prefs/localStorage, preserves keys on rejection, and redacts logs', async () => {
    const keystore = new InMemoryKeyValueBackend()
    const prefs = new InMemoryKeyValueBackend()
    const storage = new KeystoreBackedRemoteStorage({ keystore, prefs })

    const realKp = serializeDeviceKeyPair(generateDeviceKeyPair())
    const hostPk = bytesToBase64Url(generateNoiseKeyPair().publicKey)
    await storage.saveDeviceKeyPair('host_1', realKp)
    await storage.saveHost({
      hostId: 'host_1',
      name: 'Work PC',
      pk: hostPk,
      directEndpoints: ['ws://192.168.1.5:19390'],
      deviceId: 'dev_1',
      permissions: ['host.read'],
      pairedAt: 1,
    })

    // Private key MUST live in keystore only, NEVER in prefs/localStorage
    expect((await keystore.keys()).length).toBe(1)
    for (const k of await prefs.keys()) {
      const val = await prefs.getItem(k)
      expect(val ?? '').not.toContain(realKp.secretKey)
    }

    // Connection failure must NOT auto-delete device keypair
    const manager = new HostManager({
      storage,
      wsFactory: () => {
        const sock = {
          readyState: 3,
          send: () => undefined,
          close: () => undefined,
          onopen: null as (() => void) | null,
          onmessage: null,
          onclose: null as ((ev: { code?: number; reason?: string }) => void) | null,
          onerror: null,
        }
        setTimeout(() => sock.onclose?.({ code: 4001, reason: 'Device revoked' }), 10)
        return sock
      },
    })
    await expect(manager.connectHost('host_1')).rejects.toThrow(/revoked/i)
    expect(await storage.getDeviceKeyPair('host_1')).not.toBeNull()

    // Explicit offline removal removes local profile + keypair
    const removed = await manager.removeHost('host_1')
    expect(removed.onlineRevoked).toBe(false)
    expect(await storage.getHost('host_1')).toBeNull()
    expect(await storage.getDeviceKeyPair('host_1')).toBeNull()

    // Diagnostic redaction
    const redacted = redactSensitiveText(
      'superagent://pair#v=1&pk=ABC&invite=SECRET_INVITE Authorization: Bearer preimage.v1.XYZ {"apiKey":"sk-123","routeSecret":"rsec"}'
    )
    expect(redacted).not.toContain('SECRET_INVITE')
    expect(redacted).not.toContain('preimage.v1.XYZ')
    expect(redacted).not.toContain('sk-123')
    expect(redacted).not.toContain('rsec')
    expect(redacted).toContain('[REDACTED]')
  })

  it('enforces image scaling <= 2048px, CIDR cleartext policy, versionCode, and JDK 17/21 guard', () => {
    expect(computeScaledDimensions(1024, 768, 2048)).toEqual({ width: 1024, height: 768, resized: false })
    expect(computeScaledDimensions(4096, 2048, 2048)).toEqual({ width: 2048, height: 1024, resized: true })
    expect(computeScaledDimensions(1500, 3000, 2048)).toEqual({ width: 1024, height: 2048, resized: true })

    // Allowed cleartext hosts
    for (const host of ['localhost', '127.0.0.1', '10.0.2.2', '10.1.2.3', '172.16.5.4', '192.168.1.9', '100.64.0.10', '100.127.255.254', 'pc.ts.net']) {
      expect(isPrivateOrLocalHost(host)).toBe(true)
      expect(isAllowedRemoteWsUrl(`ws://${host}:19390`)).toBe(true)
    }
    // Public hosts MUST use wss://; relay URLs ALWAYS require wss:// even on loopback/LAN
    for (const host of ['example.com', '8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1']) {
      expect(isPrivateOrLocalHost(host)).toBe(false)
      expect(isAllowedRemoteWsUrl(`ws://${host}:19390`)).toBe(false)
      expect(isAllowedRemoteWsUrl(`wss://${host}/ws`)).toBe(true)
    }
    expect(isAllowedRelayWsUrl('ws://192.168.1.5:8787/ws')).toBe(false)
    expect(isAllowedRelayWsUrl('wss://relay.example.com/ws')).toBe(true)
    expect(isAllowedRemoteWsUrl('ws://192.168.1.5:8787/ws?v=2&role=client&routeId=rt-abc')).toBe(false)
    expect(validateRemoteHostEndpoints({ direct: ['ws://192.168.1.5:19390'], relay: 'ws://192.168.1.5:8787/ws' }).ok).toBe(false)
    expect(validateRemoteHostEndpoints({ direct: ['ws://100.64.0.10:19390'], relay: 'wss://relay.example.com/ws' }).ok).toBe(true)

    // External URL protocol allowlist (http/https only)
    expect(isSafeExternalHttpUrl('https://github.com/org/repo')).toBe(true)
    expect(isSafeExternalHttpUrl('http://localhost:3000')).toBe(true)
    expect(isSafeExternalHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeExternalHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(isSafeExternalHttpUrl('file:///etc/passwd')).toBe(false)

    // Deterministic versionCode parity between mobile lib & build-apk script
    expect(computeVersionCode('0.8.0')).toBe(8000)
    expect(computeVersionCode('v1.2.3-beta.1')).toBe(1_002_003)
    expect(scriptComputeVersionCode('0.8.0')).toBe(8000)
    expect(() => computeVersionCode('invalid')).toThrow()

    // JDK 21 LTS strict guard (JDK 17 rejected due to @capacitor/android@7)
    expect(parseJavaMajorVersion('openjdk version "21.0.5" 2024-10-15')).toBe(21)
    expect(parseJavaMajorVersion('java version "1.8.0_151"')).toBe(8)
    expect(parseJavaMajorVersion('java version "23.0.1"')).toBe(23)
    expect(validateJavaVersion('openjdk version "17.0.12"').ok).toBe(false)
    expect(validateJavaVersion('openjdk version "21.0.5"').ok).toBe(true)
    const jdk23 = validateJavaVersion('java version "23.0.1"')
    expect(jdk23.ok).toBe(false)
    if (!jdk23.ok) expect(jdk23.message).toContain('ANDROID_JAVA_HOME')
    expect(parseBuildTarget(['node', 'build-apk.mjs', 'arm64']).outName).toBe('superagent-mobile-arm64.apk')
    expect(parseBuildTarget(['node', 'build-apk.mjs', 'universal']).outName).toBe('superagent-mobile-universal.apk')

    // Gradle java installations parsing & multi-layout JDK probing (gradle.properties, jdks/, scoop current/)
    expect(
      parseGradleJavaInstallationPaths(
        [
          '# comment line',
          'org.gradle.jvmargs=-Xmx2048m',
          'org.gradle.java.installations.paths=D:/GradleRepository/jdks/jdk-17.0.21.1+2,C:/Program Files/Huawei/DevEco Studio/jbr',
          'org.gradle.java.home=C\\:\\\\Program Files\\\\Eclipse Adoptium\\\\jdk-21.0.5.11-hotspot',
        ].join('\n')
      )
    ).toEqual([
      'D:/GradleRepository/jdks/jdk-17.0.21.1+2',
      'C:/Program Files/Huawei/DevEco Studio/jbr',
      'C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.5.11-hotspot',
    ])

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-jdk-probe-'))
    try {
      const javaBin = process.platform === 'win32' ? 'java.exe' : 'java'
      const gradleHome = path.join(tmpRoot, 'gradle-home')
      const gradlePropJdk = path.join(tmpRoot, 'deveco-jbr-21')
      const gradleCacheJdk = path.join(gradleHome, 'jdks', 'temurin-21')
      const scoopCurrentJdk = path.join(tmpRoot, 'user', 'scoop', 'apps', 'temurin21-jdk', 'current')
      for (const dir of [gradlePropJdk, gradleCacheJdk, scoopCurrentJdk]) {
        fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
        fs.writeFileSync(path.join(dir, 'bin', javaBin), '')
      }
      fs.writeFileSync(
        path.join(gradleHome, 'gradle.properties'),
        `org.gradle.java.installations.paths=${gradlePropJdk.replace(/\\/g, '/')}\n`
      )
      const probed = probeJdkCandidates(
        {
          USERPROFILE: path.join(tmpRoot, 'user'),
          HOME: path.join(tmpRoot, 'user'),
          GRADLE_USER_HOME: gradleHome,
        },
        { includeSystemRegistry: false }
      ).map((c) => path.resolve(c.home))
      expect(probed).toContain(path.resolve(gradlePropJdk))
      expect(probed).toContain(path.resolve(gradleCacheJdk))
      expect(probed).toContain(path.resolve(scoopCurrentJdk))

      // Stripped JBR without jlink must be rejected by hasRequiredAndroidJdkTools
      const ext = process.platform === 'win32' ? '.exe' : ''
      fs.writeFileSync(path.join(gradlePropJdk, 'bin', `javac${ext}`), '')
      expect(hasRequiredAndroidJdkTools(gradlePropJdk)).toBe(false)

      // Stripped JBR 21 in JAVA_HOME with no full JDK fallback must report actionable error (not undefined)
      const strippedFail = selectCompatibleJdk({
        env: {
          JAVA_HOME: gradlePropJdk,
          USERPROFILE: path.join(tmpRoot, 'empty-user'),
          HOME: path.join(tmpRoot, 'empty-user'),
          GRADLE_USER_HOME: path.join(tmpRoot, 'empty-gradle'),
        },
        includeSystemRegistry: false,
        includeSystemDirs: false,
        readVersion: () => 'openjdk version "21.0.4" 2024-07-16',
      })
      expect(strippedFail.ok).toBe(false)
      if (!strippedFail.ok) {
        expect(strippedFail.message).toContain('missing required JDK tools (javac / jlink)')
      }

      fs.writeFileSync(path.join(gradlePropJdk, 'bin', `jlink${ext}`), '')
      expect(hasRequiredAndroidJdkTools(gradlePropJdk)).toBe(true)

      // Unset JAVA_HOME with stripped JRE 21 on PATH must skip stripped JRE and auto-select full JDK 21
      const strippedPathJre = path.join(tmpRoot, 'stripped-path-jre-21')
      fs.mkdirSync(path.join(strippedPathJre, 'bin'), { recursive: true })
      fs.writeFileSync(path.join(strippedPathJre, 'bin', javaBin), '')
      const autoFromPathFallback = selectCompatibleJdk({
        env: {
          Path: path.join(strippedPathJre, 'bin'),
          USERPROFILE: path.join(tmpRoot, 'user'),
          HOME: path.join(tmpRoot, 'user'),
          GRADLE_USER_HOME: gradleHome,
        },
        includeSystemRegistry: false,
        includeSystemDirs: false,
        readVersion: () => 'openjdk version "21.0.5" 2024-10-15',
      })
      expect(autoFromPathFallback).toMatchObject({
        ok: true,
        major: 21,
        autoSelected: true,
      })
      if (autoFromPathFallback.ok) {
        expect(path.resolve(autoFromPathFallback.home)).toBe(path.resolve(gradlePropJdk))
      }

      // Windows mixed-case `Path` preservation (must not create duplicate `PATH` shadowing `Path`)
      const winEnv = buildJdkChildEnv(
        {
          Path: 'C:\\Windows\\system32;C:\\Users\\dev\\AppData\\Roaming\\npm',
          SystemRoot: 'C:\\Windows',
        },
        'D:\\GradleRepository\\jdks\\jdk-21.0.13.1+2',
        { platform: 'win32', delimiter: ';' }
      )
      expect(Object.keys(winEnv).filter((k) => k.toLowerCase() === 'path')).toEqual(['Path'])
      expect(winEnv.Path).toBe(
        'D:\\GradleRepository\\jdks\\jdk-21.0.13.1+2\\bin;C:\\Windows\\system32;C:\\Users\\dev\\AppData\\Roaming\\npm'
      )
      expect(winEnv.JAVA_HOME).toBe('D:\\GradleRepository\\jdks\\jdk-21.0.13.1+2')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('filters mobile slash commands, routes worker/router actions, isolates composer mode, and reconnects remaining host after online revoke', async () => {
    const mobileCmds = filterMobileSlashCommands([], '').map((c) => c.name)
    expect(mobileCmds).toContain('new')
    expect(mobileCmds).toContain('clear')
    expect(mobileCmds).toContain('compact')
    expect(mobileCmds).not.toContain('settings')
    expect(mobileCmds).not.toContain('memory')
    expect(mobileCmds).not.toContain('tools')

    expect(
      resolveMobileSlashAction({
        text: '/clear',
        hasImages: false,
        sessionId: 'rs-1',
        meta: { sessionKind: 'router', routerId: 'r-ops' },
      })
    ).toEqual({
      kind: 'router-command',
      routerId: 'r-ops',
      command: 'clear',
      previousSessionId: 'rs-1',
    })
    expect(
      resolveMobileSlashAction({
        text: '/clear',
        hasImages: false,
        sessionId: 'ws-1',
        meta: { sessionKind: 'worker', workspaceId: 'w1' },
      })
    ).toEqual({ kind: 'replace-tab', sessionId: 'ws-1' })
    expect(
      resolveMobileSlashAction({
        text: '/compact',
        hasImages: false,
        sessionId: 'ws-1',
        meta: { sessionKind: 'worker' },
      })
    ).toEqual({ kind: 'compact-session', sessionId: 'ws-1' })
    expect(
      resolveMobileSlashAction({
        text: '/new',
        hasImages: false,
        sessionId: 'rs-1',
        meta: { sessionKind: 'router', routerId: 'r-ops' },
      })
    ).toEqual({
      kind: 'router-command',
      routerId: 'r-ops',
      command: 'new',
      previousSessionId: 'rs-1',
    })
    expect(
      resolveMobileSlashAction({
        text: '/new',
        hasImages: false,
        sessionId: 'ws-1',
        meta: { sessionKind: 'worker', workspaceId: 'w1' },
      })
    ).toEqual({ kind: 'replace-tab', sessionId: 'ws-1' })
    expect(
      resolveMobileSlashAction({
        text: '/settings',
        hasImages: false,
        sessionId: 'ws-1',
        meta: { sessionKind: 'worker' },
      })
    ).toEqual({ kind: 'unsupported', commandName: 'settings' })

    // Switching to a tab without modeId must clear previous tab's full-access mode
    expect(resolveMobileSessionComposerState({ modeId: 'full-access', modelId: 'm1', reasoningEffort: 'high' })).toEqual({
      model: 'm1',
      mode: 'full-access',
      effort: 'high',
    })
    expect(resolveMobileSessionComposerState({ modeId: undefined, modelId: 'm2', reasoningEffort: undefined })).toEqual({
      model: 'm2',
      mode: '',
      effort: '',
    })

    // HostManager: online revoke calls remote.revokeSelf once, returns onlineRevoked: true, and auto-connects remaining host
    const storage = new KeystoreBackedRemoteStorage({
      keystore: new InMemoryKeyValueBackend(),
      prefs: new InMemoryKeyValueBackend(),
    })
    const pk = bytesToBase64Url(generateNoiseKeyPair().publicKey)
    await storage.saveDeviceKeyPair('h1', serializeDeviceKeyPair(generateDeviceKeyPair()))
    await storage.saveDeviceKeyPair('h2', serializeDeviceKeyPair(generateDeviceKeyPair()))
    await storage.saveHost({ hostId: 'h1', name: 'PC 1', pk, directEndpoints: ['ws://127.0.0.1:19390'], deviceId: 'd1', permissions: ['host.read'], pairedAt: 1 })
    await storage.saveHost({ hostId: 'h2', name: 'PC 2', pk, directEndpoints: ['ws://127.0.0.1:19391'], deviceId: 'd2', permissions: ['host.read'], pairedAt: 2 })

    const manager = new HostManager({ storage })
    ;(manager as unknown as { activeHostId: string | null }).activeHostId = 'h1'
    let revokeCalls = 0
    const connectedTargets: string[] = []
    ;(manager.client as unknown as { state: string }).state = 'connected'
    manager.client.invoke = (async (method: string) => {
      if (method === 'remote.revokeSelf') revokeCalls += 1
      return { ok: true }
    }) as typeof manager.client.invoke
    const origConnectHost = manager.connectHost.bind(manager)
    manager.connectHost = async (hid: string) => {
      connectedTargets.push(hid)
      void origConnectHost
    }
    const res = await manager.removeHost('h1')
    expect(res.onlineRevoked).toBe(true)
    expect(revokeCalls).toBe(1)
    expect(connectedTargets).toEqual(['h2'])
  })

  it('satisfies static Android security, Kotlin safety, Gradle, and CI workflow contracts', () => {
    const netSec = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/android/app/src/main/res/xml/network_security_config.xml'),
      'utf8'
    )
    expect(netSec).toContain('cleartextTrafficPermitted="true"')
    expect(netSec).toContain('<certificates src="system" />')

    const manifest = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/android/app/src/main/AndroidManifest.xml'),
      'utf8'
    )
    expect(manifest).toContain('foregroundServiceType="dataSync"')
    expect(manifest).not.toContain('usesCleartextTraffic="false"')
    expect(manifest).not.toContain('firebase')

    const mainActivity = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/android/app/src/main/java/com/superagent/mobile/MainActivity.kt'),
      'utf8'
    )
    expect(mainActivity).toContain('BridgeWebViewClient')
    expect(mainActivity).toContain('SuperagentNetworkPolicy.isCleartextAllowed')
    expect(mainActivity).toContain('configureWindowInsets')
    expect(mainActivity).toContain('RoundedCorner')
    expect(mainActivity).toContain('WindowInsetsCompat.Type.ime()')
    expect(mainActivity).toContain('mediaPlaybackRequiresUserGesture = false')
    expect(mainActivity).toContain('BridgeWebChromeClient')
    expect(mainActivity).toContain('fun applySystemBarsStyle')
    expect(mainActivity).toContain('fun getLatestWindowInsets')

    const netPolicyKt = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/android/app/src/main/java/com/superagent/mobile/SuperagentNetworkPolicy.kt'),
      'utf8'
    )
    expect(netPolicyKt).toContain('fun isCleartextAllowed')
    expect(netPolicyKt).toContain('fun isAllowedRelayUrl')

    const fgBridge = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/android/app/src/main/java/com/superagent/mobile/SuperagentForegroundBridgePlugin.kt'),
      'utf8'
    )
    expect(fgBridge).toContain('context.stopService(')
    expect(fgBridge).toContain('catch (e: IllegalStateException)')
    expect(fgBridge).toContain('Manifest.permission.CAMERA')
    expect(fgBridge).toContain('fun requestCameraPermission')
    expect(fgBridge).toContain('fun openAppSettings')
    expect(fgBridge).toContain('fun setSystemBarsStyle')
    expect(fgBridge).toContain('fun getWindowInsets')
    expect(fgBridge).toContain('lastNetworkType')

    const stylesCss = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/src/styles.css'),
      'utf8'
    )
    expect(stylesCss).toContain('--sa-corner-top')
    expect(stylesCss).toContain('--sa-corner-bottom')
    expect(stylesCss).toContain('--sa-corner-x')
    expect(stylesCss).toContain('--m-edge-x')
    expect(stylesCss).toContain('--m-bottom-gap')
    expect(stylesCss).toContain(".safe-x")
    expect(stylesCss).toContain(".safe-modal")
    expect(stylesCss).toContain("data-ime-open='true'")

    const qrModal = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/src/components/QrScannerModal.tsx'),
      'utf8'
    )
    expect(qrModal).toContain('requestAppCameraPermission')
    expect(qrModal).toContain('openAppSystemSettings')
    expect(qrModal).toContain('video: true')
    expect(qrModal).toContain('autoPlay')
    expect(qrModal).toContain('}, [cameraActive, stopCamera])')

    const chatScreen = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/src/components/ChatScreen.tsx'),
      'utf8'
    )
    expect(chatScreen).toMatch(/className="m-icon-btn[^"]*"[\s\S]{0,120}aria-label="返回"/)
    expect(chatScreen).not.toMatch(/className="m-btn[^"]*"[^>]*aria-label="返回"/)

    const nativeBridge = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/src/lib/native-bridge.ts'),
      'utf8'
    )
    expect(nativeBridge).toContain("CapApp.addListener('backButton'")

    const appTsx = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/src/App.tsx'),
      'utf8'
    )
    expect(appTsx).toContain('onBackButton:')
    expect(appTsx).toContain('resolveMobileBackAction')
    expect(appTsx).toContain('subscribeTimeline(sid, { limit: 20 })')
    expect(appTsx).toContain('const handleSubscribeTimeline = useCallback(')

    const workspacesTab = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/src/components/WorkspacesTab.tsx'),
      'utf8'
    )
    expect(workspacesTab).toContain('className="flex-1 min-h-0 overflow-y-auto overscroll-contain safe-x py-2.5"')
    expect(workspacesTab).not.toMatch(/flex-1[^"]*overflow-y-auto[^"]*flex-col/)

    const mobileMd = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/src/components/MobileMarkdown.tsx'),
      'utf8'
    )
    expect(mobileMd).toContain('detect: false')
    expect(mobileMd).not.toContain('detect: true')

    const toolCard = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/src/components/ToolCallCard.tsx'),
      'utf8'
    )
    expect(toolCard).toContain('if (!expanded) return null')

    expect(chatScreen).toContain('scrollContainerRef')
    expect(chatScreen).toContain('useLayoutEffect')
    expect(chatScreen).toContain('el.scrollTop = el.scrollHeight')
    expect(chatScreen).toContain('const ChatTurnItem')
    expect(chatScreen).toContain('React.memo(')

    expect(
      resolveMobileBackAction({
        pairModalOpen: true,
        activeChatSessionId: 's1',
        activeRouterId: 'r1',
      })
    ).toBe('close-pair-modal')
    expect(
      resolveMobileBackAction({
        pairModalOpen: false,
        activeChatSessionId: 's1',
        activeRouterId: 'r1',
      })
    ).toBe('exit-chat')
    expect(
      resolveMobileBackAction({
        pairModalOpen: false,
        activeChatSessionId: null,
        activeRouterId: 'r1',
      })
    ).toBe('exit-router')
    expect(
      resolveMobileBackAction({
        pairModalOpen: false,
        activeChatSessionId: null,
        activeRouterId: null,
      })
    ).toBe('minimize-app')

    const keepAlive = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/android/app/src/main/java/com/superagent/mobile/SuperagentKeepAliveService.kt'),
      'utf8'
    )
    expect(keepAlive).toContain('override fun onTimeout(')
    expect(keepAlive).toContain('var isRunning: Boolean')

    const keystoreKt = fs.readFileSync(
      path.join(repoRoot, 'packages/mobile-app/android/app/src/main/java/com/superagent/mobile/SuperagentKeystorePlugin.kt'),
      'utf8'
    )
    expect(keystoreKt).toContain('synchronized(vaultLock)')
    expect(keystoreKt).toContain('combined.size <= 12')

    const gradlePath = path.join(repoRoot, 'packages/mobile-app/android/app/build.gradle')
    const gradle = fs.readFileSync(gradlePath, 'utf8')
    const pkgMatch = /def\s+rootPkgFile\s*=\s*file\(['"]([^'"]+)['"]\)/.exec(gradle)
    expect(pkgMatch?.[1]).toBeTruthy()
    expect(fs.existsSync(path.resolve(path.dirname(gradlePath), pkgMatch![1]))).toBe(true)
    expect(gradle).toContain("applicationId 'com.superagent.mobile'")
    expect(gradle).toContain("applicationIdSuffix '.debug'")
    expect(gradle).toContain('superagent Debug')
    expect(gradle).toContain('1_000_000')
    expect(gradle).toContain('JavaVersion.VERSION_21')
    expect(gradle).toContain("jvmTarget = '21'")
    expect(gradle).toContain('signingConfig signingConfigs.debug')
    expect(gradle).toContain('SUPERAGENT_REQUIRE_RELEASE_SIGNING')
    expect(gradle).not.toContain('firebase-messaging')

    const buildScript = fs.readFileSync(path.join(repoRoot, 'scripts/build-apk.mjs'), 'utf8')
    expect(buildScript).toContain('new Set([21])')
    expect(buildScript).not.toContain('app-release-unsigned.apk')

    const workflow = fs.readFileSync(
      path.join(repoRoot, '.github/workflows/android-apk.yml'),
      'utf8'
    )
    expect(workflow).toContain("java-version: '21'")
    expect(workflow).toContain('SUPERAGENT_REQUIRE_RELEASE_SIGNING')
    expect(workflow).toContain('SHA256SUMS-android.txt')
    expect(workflow).toContain('ANDROID_KEYSTORE_BASE64')
    expect(workflow).toContain('softprops/action-gh-release')
  })

  it('guards mobile white screens with ErrorBoundary, timeline normalization, safe markdown/tool cards, and empty-state rendering', async () => {
    const errorBoundaryPath = '../packages/mobile-app/src/components/ErrorBoundary.tsx'
    const mobileMarkdownPath = '../packages/mobile-app/src/components/MobileMarkdown.tsx'
    const toolCallCardPath = '../packages/mobile-app/src/components/ToolCallCard.tsx'
    const chatScreenPath = '../packages/mobile-app/src/components/ChatScreen.tsx'
    const approvalCardsPath = '../packages/mobile-app/src/components/ApprovalQuestionCards.tsx'
    const [
      { MobileErrorBoundary },
      { MobileMarkdown },
      { ToolCallCard },
      { ChatScreen },
      { QuestionCard },
    ] = (await Promise.all([
      import(/* @vite-ignore */ errorBoundaryPath),
      import(/* @vite-ignore */ mobileMarkdownPath),
      import(/* @vite-ignore */ toolCallCardPath),
      import(/* @vite-ignore */ chatScreenPath),
      import(/* @vite-ignore */ approvalCardsPath),
    ])) as [
      {
        MobileErrorBoundary: (new (props: Record<string, unknown>) => {
          state: { error: Error | null }
          render: () => React.ReactNode
        }) & {
          getDerivedStateFromError: (error: unknown) => { error: Error | null }
        }
      },
      { MobileMarkdown: React.ComponentType<{ content: string }> },
      { ToolCallCard: React.ComponentType<{ toolCall: unknown }> },
      { ChatScreen: React.ComponentType<Record<string, unknown>> },
      { QuestionCard: React.ComponentType<{ question: unknown; onRespond: () => Promise<void> }> },
    ]

    const appTsx = fs.readFileSync(path.join(repoRoot, 'packages/mobile-app/src/App.tsx'), 'utf8')
    expect(appTsx).toContain('<MobileErrorBoundary')
    expect(appTsx).toContain('activeTimeline?.sessionId === activeChatSessionId ? activeTimeline : null')

    // MobileErrorBoundary error state & screen/inline fallback rendering
    const derived = MobileErrorBoundary.getDerivedStateFromError(new Error('Boom render error'))
    expect(derived.error?.message).toBe('Boom render error')
    let backed = false
    const screenBoundary = new MobileErrorBoundary({
      variant: 'screen',
      title: '会话页面渲染异常',
      onBack: () => {
        backed = true
      },
      children: null,
    })
    screenBoundary.state = derived
    const screenHtml = renderToStaticMarkup(screenBoundary.render() as React.ReactElement)
    expect(screenHtml).toContain('会话页面渲染异常')
    expect(screenHtml).toContain('Boom render error')
    expect(screenHtml).toContain('重试')
    expect(screenHtml).toContain('返回')
    expect(backed).toBe(false)

    const inlineBoundary = new MobileErrorBoundary({
      variant: 'inline',
      children: null,
    })
    inlineBoundary.state = MobileErrorBoundary.getDerivedStateFromError('string failure')
    const inlineHtml = renderToStaticMarkup(inlineBoundary.render() as React.ReactElement)
    expect(inlineHtml).toContain('该消息渲染失败')
    expect(inlineHtml).toContain('string failure')

    // normalizeTimelineSessionState rejects corrupt roots & normalizes partial/legacy cache entries
    expect(normalizeTimelineSessionState(null)).toBeNull()
    expect(normalizeTimelineSessionState('bad')).toBeNull()
    expect(normalizeTimelineSessionState([])).toBeNull()
    expect(normalizeTimelineSessionState({})).toBeNull()

    const normalized = normalizeTimelineSessionState(
      {
        messages: [
          null,
          { id: 'm1', role: 'user', content: 42 },
          {
            id: 'm2',
            role: 'assistant',
            content: { nested: true },
            blocks: [
              null,
              { kind: 'text', text: 'ok' },
              { kind: 'text', text: 123 },
              { kind: 'tool-call', toolCall: null },
              { kind: 'tool-call', toolCall: { id: 'tc1', name: 'shell', status: 'ok' } },
            ],
            toolCalls: 'not-an-array',
          },
        ],
        activeRun: { runId: 'r1', sessionId: 's-norm', runtimeId: 'builtin', startedAt: 1, status: 'running' },
        queue: 'not-an-array',
        pendingApprovals: null,
        pendingQuestions: {},
        lastEventSeq: -5,
      },
      's-norm'
    )!
    expect(normalized.sessionId).toBe('s-norm')
    expect(normalized.messages).toHaveLength(2)
    expect(normalized.messages[0].content).toBe('42')
    expect(normalized.messages[1].content).toBe('[object Object]')
    expect(normalized.messages[1].blocks).toHaveLength(2)
    expect(normalized.messages[1].toolCalls).toEqual([])
    expect(normalized.activeRun?.blocks).toEqual([])
    expect(normalized.queue).toEqual([])
    expect(normalized.pendingApprovals).toEqual([])
    expect(normalized.pendingQuestions).toEqual([])
    expect(normalized.lastEventSeq).toBe(0)

    // MobileMarkdown handles non-string content, KaTeX math (incl. invalid LaTeX & fenced math), and strips HAST `node` from <a>
    const mdNonStr = renderToStaticMarkup(
      React.createElement(MobileMarkdown, { content: 12345 as unknown as string })
    )
    expect(mdNonStr).toContain('12345')
    const mdMath = renderToStaticMarkup(
      React.createElement(MobileMarkdown, {
        content: 'Complexity $O(N^2)$ and $\\invalid_cmd{1}$ and:\n\n```math\n\\frac{1}{2}\n```',
      })
    )
    expect(mdMath).toContain('katex')
    const mdLink = renderToStaticMarkup(
      React.createElement(MobileMarkdown, { content: '[Docs](https://example.com)' })
    )
    expect(mdLink).toContain('href="https://example.com"')
    expect(mdLink).not.toContain(' node=')

    // ToolCallCard auto-expands on status === 'error' and survives malformed details & circular args
    const circular: Record<string, unknown> = { a: 1 }
    circular.self = circular
    const malformedCards = [
      { id: 't1', name: 'shell', source: 'builtin', risk: 'mutate', status: 'error', args: {}, detail: { type: 'shell', command: undefined, output: { bad: 1 } }, error: { reason: 'fail' } },
      { id: 't2', name: 'read', source: 'builtin', risk: 'read', status: 'error', args: {}, detail: { type: 'read', content: 9999 } },
      { id: 't3', name: 'todo', source: 'builtin', risk: 'read', status: 'error', args: {}, detail: { type: 'todo', todos: 'bad' } },
      { id: 't4', name: 'plan', source: 'builtin', risk: 'read', status: 'error', args: {}, detail: { type: 'plan', steps: null } },
      { id: 't5', name: 'custom', source: 'builtin', risk: 'read', status: 'error', args: circular },
    ]
    for (const tc of malformedCards) {
      const html = renderToStaticMarkup(
        React.createElement(ToolCallCard, { toolCall: tc })
      )
      expect(html).toContain('m-card')
    }

    // ChatScreen survives malformed activeRun (no blocks) and renders clean empty state
    const noop = async () => undefined
    const malformedRunTimeline = {
      sessionId: 's-mal',
      sessionMeta: null,
      messages: [],
      hasOlder: false,
      nextBeforeMessageId: null,
      latestMessageId: null,
      lastEventSeq: 0,
      activeRun: { runId: 'r-mal', sessionId: 's-mal', runtimeId: 'builtin', startedAt: 1, status: 'running' },
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
    }
    const chatHtml = renderToStaticMarkup(
      React.createElement(ChatScreen, {
        sessionId: 's-mal',
        snapshot: null,
        timeline: malformedRunTimeline,
        invoke: noop,
        onBack: () => undefined,
        onSelectSession: () => undefined,
        onSubscribeTimeline: async () => malformedRunTimeline,
        onUnsubscribeTimeline: noop,
        onFetchOlder: noop,
        onSendMessage: noop,
        onCancelRun: async () => true,
        onRespondApproval: noop,
        onRespondQuestion: noop,
        onMarkRead: noop,
      })
    )
    expect(chatHtml).toContain('m-icon-btn')

    const emptyHtml = renderToStaticMarkup(
      React.createElement(ChatScreen, {
        sessionId: 's-empty',
        snapshot: null,
        timeline: {
          sessionId: 's-empty',
          sessionMeta: null,
          messages: [],
          hasOlder: false,
          nextBeforeMessageId: null,
          latestMessageId: null,
          lastEventSeq: 0,
          activeRun: null,
          queue: [],
          pendingApprovals: [],
          pendingQuestions: [],
          usage: null,
        },
        invoke: noop,
        onBack: () => undefined,
        onSelectSession: () => undefined,
        onSubscribeTimeline: async () => { throw new Error('unused') },
        onUnsubscribeTimeline: noop,
        onFetchOlder: noop,
        onSendMessage: noop,
        onCancelRun: async () => true,
        onRespondApproval: noop,
        onRespondQuestion: noop,
        onMarkRead: noop,
      })
    )
    expect(emptyHtml).toContain('暂无消息')

    // QuestionCard survives missing fields and undefined field labels
    const qHtml = renderToStaticMarkup(
      React.createElement(QuestionCard, {
        question: {
          questionId: 'q-bad',
          sessionId: 's-mal',
          mode: 'form',
          message: 'Please answer',
          fields: undefined,
        },
        onRespond: noop,
      })
    )
    expect(qHtml).toContain('Please answer')
  })
})
