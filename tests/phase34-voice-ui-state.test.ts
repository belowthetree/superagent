import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConfigPatchService,
  IpcGatewayService,
  SecretStoreService,
  type HostRuntimeDeps,
  type SecretCipher,
} from '@superagent/host-kernel'
import { VoiceService } from '@superagent/builtin-plugins/host'
import {
  encodeWavePcm16,
  type DeckState,
  type LauncherOverlayContext,
  type OverlayViewContext,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

function createMemoryCipher(): SecretCipher {
  const key = crypto.randomBytes(32)
  return {
    isAvailable: () => true,
    encrypt: (plaintext: string) => {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
    },
    decrypt: (ciphertext: Buffer) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12))
      decipher.setAuthTag(ciphertext.subarray(12, 28))
      return Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
}

async function createVoiceDiEnv(opts?: {
  registerVoiceEscapeShortcut?: (onEscape: () => void) => boolean
  unregisterVoiceEscapeShortcut?: () => void
  canDeliverToActiveAgentComposer?: () => boolean
  toggleOverlayView?: (
    view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null,
    targetOrContext?: string | OverlayViewContext
  ) => void
}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p34-m3-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await Promise.all([
    fsp.mkdir(userdataDir, { recursive: true }),
    fsp.mkdir(sharedRuntimeDir, { recursive: true }),
  ])
  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    disableWin32Mutations: true,
    secretCipher: createMemoryCipher(),
    registerVoiceEscapeShortcut: opts?.registerVoiceEscapeShortcut,
    unregisterVoiceEscapeShortcut: opts?.unregisterVoiceEscapeShortcut,
    canDeliverToActiveAgentComposer: opts?.canDeliverToActiveAgentComposer,
    toggleOverlayView: opts?.toggleOverlayView,
  }
  ctx.provide('hostDeps', deps)
  const ipcStub = {
    handle: () => undefined,
    removeHandler: () => undefined,
    on: () => undefined,
    removeListener: () => undefined,
  }
  new IpcGatewayService(ctx, ipcStub as never)
  new ConfigPatchService(ctx)
  new SecretStoreService(ctx)
  const voice = new VoiceService(ctx)
  return { ctx, voice }
}

describe('Phase 34 M3 · CSP、槽位注册与 Worklet 编译约束', () => {
  it('declares worker-src self without blob in index.html, registers voice slot, and uses ?worker&url', async () => {
    const html = await fsp.readFile(path.join(process.cwd(), 'packages/client-shell/index.html'), 'utf8')
    expect(html).toContain("worker-src 'self';")
    const cspMatch = html.match(/content="([^"]*Content-Security-Policy|[^"]*default-src[^"]*)"/i)
    const csp = cspMatch?.[1] ?? ''
    const scriptDirective = csp.match(/script-src[^;]*/)?.[0] ?? ''
    const workerDirective = csp.match(/worker-src[^;]*/)?.[0] ?? ''
    expect(scriptDirective).not.toContain('blob:')
    expect(workerDirective).not.toContain('blob:')

    const slotsModPath: string = '../packages/client-shell/src/compositor/shell-slots'
    const { SHELL_SLOT_PLUGIN_IDS, resolveShellSlotState } = (await import(slotsModPath)) as {
      SHELL_SLOT_PLUGIN_IDS: Record<string, string>
      resolveShellSlotState: (merged: unknown, slotId: string) => { pluginId: string; enabled: boolean }
    }
    expect(SHELL_SLOT_PLUGIN_IDS.voice).toBe('plugin-voice')
    expect(resolveShellSlotState(null, 'voice')).toMatchObject({
      pluginId: 'plugin-voice',
      enabled: true,
    })

    const captureSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-voice/audio-capture.ts'),
      'utf8'
    )
    expect(captureSrc).toContain('./pcm-capture.worklet?worker&url')
    expect(captureSrc).not.toContain('createObjectURL')
    expect(captureSrc).not.toMatch(/\.ts\?url['"]/)
  })
})

describe('Phase 34 M3 · Dock 最左侧波形按钮、独立分隔线、6 态与 Launchpad 复用', () => {
  it('omits voice button when voice prop is absent and places it leftmost with independent separator when provided', async () => {
    const deckModPath: string = '../packages/builtin-plugins/src/plugin-deck-hud/DeckHudOverlay'
    const { DeckHudOverlay } = (await import(deckModPath)) as {
      DeckHudOverlay: React.FC<Record<string, unknown>>
    }
    const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale: string; children?: React.ReactNode }>
    }

    const deckState: DeckState = {
      displayId: 'primary',
      active: true,
      hasHome: true,
      phase: 'deck',
      pagerSide: 'right',
      peekWidthDip: 48,
      pages: [{ hwnd: '101', title: 'Editor', processName: 'code' }],
      activeIndex: 0,
      activeHwnd: '101',
      showDeckHud: true,
      deckHudSize: 48,
    }

    // Without voice prop: zero voice nodes
    const withoutVoice = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState,
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
          onOpenSettings: () => undefined,
          onToggleExplorer: () => undefined,
          showExplorerButton: true,
        })
      )
    )
    expect(withoutVoice).not.toContain('data-voice-wave-button')
    expect(withoutVoice).not.toContain('data-deck-hud-voice-separator')

    // With voice prop: leftmost before settings & files, independent separator
    const withVoice = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState,
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
          onOpenSettings: () => undefined,
          onToggleExplorer: () => undefined,
          showExplorerButton: true,
          voice: {
            enabled: true,
            phase: 'idle',
            onClick: () => undefined,
          },
        })
      )
    )
    const voiceIdx = withVoice.indexOf('data-voice-wave-button="true"')
    const voiceSepIdx = withVoice.indexOf('data-deck-hud-voice-separator="true"')
    const settingsIdx = withVoice.indexOf('data-deck-hud-pinned="settings"')
    const filesIdx = withVoice.indexOf('data-deck-hud-pinned="files"')
    const pinnedSepIdx = withVoice.indexOf('data-deck-hud-pinned-separator="true"')
    expect(voiceIdx).toBeGreaterThan(-1)
    expect(voiceSepIdx).toBeGreaterThan(voiceIdx)
    expect(settingsIdx).toBeGreaterThan(voiceSepIdx)
    expect(filesIdx).toBeGreaterThan(settingsIdx)
    expect(pinnedSepIdx).toBeGreaterThan(filesIdx)

    // Empty stage guard keeps overlay visible when only voice button is present
    const emptyWithVoice = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState: {
            displayId: 'primary',
            active: true,
            hasHome: false,
            phase: 'deck',
            pagerSide: 'right',
            peekWidthDip: 0,
            pages: [],
            minimizedPages: [],
            activeIndex: 0,
            showDeckHud: true,
            deckHudSize: 48,
          },
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
          voice: {
            enabled: true,
            phase: 'idle',
            onClick: () => undefined,
          },
        })
      )
    )
    expect(emptyWithVoice).toContain('data-voice-wave-button="true"')
  })

  it('renders all 6 VoiceWaveButton phases across 32/48/72px dock sizes and Launchpad reuse', async () => {
    const btnModPath: string = '../packages/builtin-plugins/src/plugin-voice/VoiceWaveButton'
    const { VoiceWaveButton } = (await import(btnModPath)) as {
      VoiceWaveButton: React.FC<Record<string, unknown>>
    }
    const phases = ['unconfigured', 'idle', 'requesting', 'recording', 'transcribing', 'error'] as const
    for (const phase of phases) {
      const html = renderToStaticMarkup(
        React.createElement(VoiceWaveButton, {
          variant: 'dock',
          phase,
          sizeDip: phase === 'idle' ? 24 : phase === 'recording' ? 36 : 56,
          onClick: () => undefined,
        })
      )
      expect(html).toContain(`data-voice-phase="${phase}"`)
      expect(html).toContain('data-voice-variant="dock"')
      expect(html).not.toContain('backdrop-blur')
      expect(html).not.toContain('linear-gradient')
    }

    const launchpadModPath: string = '../packages/builtin-plugins/src/plugin-launchpad/LaunchpadPanel'
    const { LaunchpadPanel } = (await import(launchpadModPath)) as {
      LaunchpadPanel: React.FC<Record<string, unknown>>
    }
    const lpHtml = renderToStaticMarkup(
      React.createElement(LaunchpadPanel, {
        apps: [],
        windows: [],
        onClose: () => undefined,
        onLaunchApp: () => undefined,
        onActivateWindow: () => undefined,
        onCloseWindow: () => undefined,
        voice: {
          enabled: true,
          phase: 'recording',
          onClick: () => undefined,
        },
      })
    )
    expect(lpHtml).toContain('data-voice-wave-button="true"')
    expect(lpHtml).toContain('data-deck-hud-voice-separator="true"')
  })

  it('drives recording bars from the live level with center-out history', async () => {
    const btnModPath: string = '../packages/builtin-plugins/src/plugin-voice/VoiceWaveButton'
    const { toPerceivedVoiceLevel, computeVoiceWaveScales, getVoiceWaveBarWeights } =
      (await import(btnModPath)) as {
        toPerceivedVoiceLevel: (rms: number) => number
        computeVoiceWaveScales: (
          ringLevels: readonly number[],
          weights: readonly number[],
          floor?: number
        ) => number[]
        getVoiceWaveBarWeights: (variant: string, phase: string) => readonly number[]
      }

    // 感知映射：静音 / 非法值为 0，随电平单调递增并封顶 1
    expect(toPerceivedVoiceLevel(0)).toBe(0)
    expect(toPerceivedVoiceLevel(-1)).toBe(0)
    expect(toPerceivedVoiceLevel(Number.NaN)).toBe(0)
    const quiet = toPerceivedVoiceLevel(0.01)
    const normal = toPerceivedVoiceLevel(0.05)
    const loud = toPerceivedVoiceLevel(0.15)
    expect(quiet).toBeGreaterThan(0)
    expect(normal).toBeGreaterThan(quiet)
    expect(loud).toBeGreaterThan(normal)
    expect(toPerceivedVoiceLevel(5)).toBe(1)

    // 静音：所有柱子回落到同一个 floor（仍可见，表示正在监听）
    const dockWeights = getVoiceWaveBarWeights('dock', 'recording')
    const silent = computeVoiceWaveScales([0, 0, 0], dockWeights)
    expect(silent).toHaveLength(dockWeights.length)
    expect(Math.min(...silent)).toBeGreaterThan(0)
    expect(new Set(silent.map((v) => v.toFixed(4))).size).toBe(1)

    // 满幅（floor=0）：轮廓等于 weights
    expect(computeVoiceWaveScales([1, 1, 1], dockWeights, 0)).toEqual([...dockWeights])

    // 声波由中心向外扩散：中心柱最高，越往外越旧、越低
    const centerOnly = computeVoiceWaveScales([1, 0.5, 0], dockWeights)
    expect(centerOnly[2]).toBeCloseTo(1, 5)
    expect(centerOnly[1]).toBeCloseTo(centerOnly[3], 5)
    expect(centerOnly[0]).toBeCloseTo(centerOnly[4], 5)
    expect(centerOnly[1]).toBeLessThan(centerOnly[2])
    expect(centerOnly[0]).toBeLessThan(centerOnly[1])

    // 12 根柱子的 launcher 录音态：环形电平由中心向外映射（轮廓本身不对称）
    const launcherWeights = getVoiceWaveBarWeights('launcher', 'recording')
    const floor = computeVoiceWaveScales([0], launcherWeights)[0]
    const launcher = computeVoiceWaveScales([1, 0, 0, 0, 0, 0], launcherWeights)
    expect(launcher).toHaveLength(12)
    expect(launcher[5]).toBeGreaterThan(floor)
    expect(launcher[6]).toBeGreaterThan(floor)
    for (const i of [0, 1, 2, 3, 4, 7, 8, 9, 10, 11]) {
      expect(launcher[i]).toBeCloseTo(floor, 5)
    }
  })
})

describe('Phase 34 M3 · WS_EX_NOACTIVATE 保活与 Dock 临时全局 Escape 热键', () => {
  it('registers Escape only for dock sessions, cancels on trigger, unregisters on transcribe/dispose, and degrades gracefully', async () => {
    let escapeCallback: (() => void) | null = null
    let registerCalls = 0
    let unregisterCalls = 0
    let shouldFail = false

    const { ctx, voice } = await createVoiceDiEnv({
      registerVoiceEscapeShortcut: (onEscape) => {
        registerCalls += 1
        if (shouldFail) return false
        escapeCallback = onEscape
        return true
      },
      unregisterVoiceEscapeShortcut: () => {
        unregisterCalls += 1
        escapeCallback = null
      },
    })
    await voice.setApiKey('sk-escape-di')

    // 1) launcher-auto must NOT register global Escape
    const sLauncher = await voice.beginSession({ source: 'launcher-auto' })
    expect(sLauncher.allowed).toBe(true)
    expect(registerCalls).toBe(0)
    voice.cancelSession(sLauncher.sessionId!)

    // 2) dock session registers Escape and triggering it cancels session & unregisters
    const sDock = await voice.beginSession({ source: 'dock' })
    expect(sDock.allowed).toBe(true)
    expect(registerCalls).toBe(1)
    expect(escapeCallback).not.toBeNull()
    escapeCallback!()
    expect(unregisterCalls).toBe(1)
    expect((await voice.getState()).activeSession).toBeNull()

    // 3) transcribe unregisters Escape immediately
    const sDock2 = await voice.beginSession({ source: 'dock' })
    expect(sDock2.allowed).toBe(true)
    expect(registerCalls).toBe(2)
    voice.setAsrFetchForTesting(async () => new Response(JSON.stringify({ text: 'ok' }), { status: 200 }))
    const audioBase64 = Buffer.from(encodeWavePcm16(new Int16Array(1600))).toString('base64')
    await voice.transcribe({ sessionId: sDock2.sessionId!, audioBase64 })
    expect(unregisterCalls).toBe(2)

    // 4) dispose unregisters active dock Escape
    const sDock3 = await voice.beginSession({ source: 'dock' })
    expect(sDock3.allowed).toBe(true)
    expect(registerCalls).toBe(3)
    await ctx.fiber.dispose()
    expect(unregisterCalls).toBe(3)

    // 5) registration failure degrades silently
    shouldFail = true
    const envFail = await createVoiceDiEnv({
      registerVoiceEscapeShortcut: () => false,
      unregisterVoiceEscapeShortcut: () => undefined,
    })
    await envFail.voice.setApiKey('sk-escape-fail')
    expect((await envFail.voice.beginSession({ source: 'dock' })).allowed).toBe(true)
  })
})

describe('Phase 34 M3 · Spotlight 自动监听、防环、敲字取消与 1-Esc/2-Esc', () => {
  it('evaluates auto-listen preconditions, context nonce updates, typing/IME cancellation, and Escape semantics', async () => {
    const hookModPath: string = '../packages/builtin-plugins/src/plugin-voice/useVoiceCapture'
    const {
      shouldAutoListenOnLauncherOpen,
      shouldCancelAutoListenOnKeyDown,
      resolveLauncherEscapeAction,
      resolveLauncherContextUpdate,
    } = (await import(hookModPath)) as {
      shouldAutoListenOnLauncherOpen: (input: Record<string, unknown>) => boolean
      shouldCancelAutoListenOnKeyDown: (ev: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }) => boolean
      resolveLauncherEscapeAction: (input: { isVoiceActive: boolean; triggerSource: string | null; mode: string }) => string
      resolveLauncherContextUpdate: (prev: number | null, next: LauncherOverlayContext | null | undefined) => {
        handled: boolean
        resetModeToSearch: boolean
        query?: string
        skipAutoListen: boolean
        nextNonce: number | null
      }
    }

    const base = {
      enabled: true,
      autoListenOnLauncherOpen: true,
      credentialsReady: true,
      mode: 'search',
      exiting: false,
      skipAutoListen: false,
      query: '',
    }
    expect(shouldAutoListenOnLauncherOpen(base)).toBe(true)
    expect(shouldAutoListenOnLauncherOpen({ ...base, autoListenOnLauncherOpen: false })).toBe(false)
    expect(shouldAutoListenOnLauncherOpen({ ...base, skipAutoListen: true })).toBe(false)
    expect(shouldAutoListenOnLauncherOpen({ ...base, query: '终端' })).toBe(false)
    expect(shouldAutoListenOnLauncherOpen({ ...base, credentialsReady: false })).toBe(false)
    expect(shouldAutoListenOnLauncherOpen({ ...base, mode: 'chat' })).toBe(false)
    expect(shouldAutoListenOnLauncherOpen({ ...base, exiting: true })).toBe(false)

    // Nonce delivery & anti-loop refresh (handles open / closing / duplicate)
    const first = resolveLauncherContextUpdate(null, {
      initialQuery: '打开终端',
      skipAutoListen: true,
      nonce: 101,
    })
    expect(first).toEqual({
      handled: true,
      resetModeToSearch: true,
      query: '打开终端',
      skipAutoListen: true,
      nextNonce: 101,
    })
    const dup = resolveLauncherContextUpdate(101, {
      initialQuery: '打开终端',
      skipAutoListen: true,
      nonce: 101,
    })
    expect(dup.handled).toBe(false)
    const second = resolveLauncherContextUpdate(101, {
      initialQuery: '设置',
      skipAutoListen: true,
      nonce: 102,
    })
    expect(second).toMatchObject({ handled: true, query: '设置', skipAutoListen: true, nextNonce: 102 })

    // Typing / IME cancellation
    expect(shouldCancelAutoListenOnKeyDown({ key: 'a' })).toBe(true)
    expect(shouldCancelAutoListenOnKeyDown({ key: 'Process' })).toBe(true)
    expect(shouldCancelAutoListenOnKeyDown({ key: 'c', ctrlKey: true })).toBe(false)
    expect(shouldCancelAutoListenOnKeyDown({ key: 'ArrowDown' })).toBe(false)
    expect(shouldCancelAutoListenOnKeyDown({ key: 'Shift' })).toBe(false)

    // 1-Esc (auto) vs 2-Esc (manual)
    expect(resolveLauncherEscapeAction({ isVoiceActive: true, triggerSource: 'launcher-auto', mode: 'search' })).toBe('cancel-and-close')
    expect(resolveLauncherEscapeAction({ isVoiceActive: true, triggerSource: 'launcher-manual', mode: 'search' })).toBe('cancel-only')
    expect(resolveLauncherEscapeAction({ isVoiceActive: false, triggerSource: null, mode: 'search' })).toBe('close')
    expect(resolveLauncherEscapeAction({ isVoiceActive: true, triggerSource: 'launcher-manual', mode: 'chat' })).toBe('return-to-search')

    // SSR renders LauncherPlugin with embedded wave button and initialQuery
    const launcherModPath: string = '../packages/builtin-plugins/src/plugin-launcher/LauncherPlugin'
    const { LauncherPlugin } = (await import(launcherModPath)) as {
      LauncherPlugin: React.FC<Record<string, unknown>>
    }
    const html = renderToStaticMarkup(
      React.createElement(LauncherPlugin, {
        apps: [],
        windows: [],
        plugins: [],
        initialContext: { initialQuery: '终端', skipAutoListen: true, nonce: 1 },
        voiceRpc: {
          invoke: async () => undefined,
          on: () => () => undefined,
        },
        onClose: () => undefined,
        onLaunchApp: () => undefined,
        onFocusWindow: () => undefined,
        onOpenAgent: () => undefined,
        onOpenSwitcher: () => undefined,
        onToggleAltTabHook: () => undefined,
        onToggleEditMode: () => undefined,
        onOpenHealth: () => undefined,
        onAttachToggle: () => undefined,
      })
    )
    expect(html).toContain('data-voice-variant="launcher"')
    expect(html).toContain('data-voice-wave-button="true"')
  })
})

describe('Phase 34 M3 · VAD 起音保护与音频采集回退/音轨释放', () => {
  it('protects against short noise bursts, stops on post-speech silence, cancels after 10s silence, and caps max duration', async () => {
    const captureModPath: string = '../packages/builtin-plugins/src/plugin-voice/audio-capture'
    const { VoiceActivityDetector } = (await import(captureModPath)) as {
      VoiceActivityDetector: new (opts: {
        enabled: boolean
        speechThresholdRms: number
        silenceMs: number
        minSpeechOnsetMs?: number
        noSpeechTimeoutMs?: number
        maxDurationMs?: number
      }) => {
        spoken: boolean
        pushFrame(rms: number, nowMs: number): string
      }
    }

    // 1) Short noise burst (< 180ms) must NOT trigger spoken or stop-silence
    const vad1 = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1400,
    })
    expect(vad1.pushFrame(0.08, 0)).toBe('continue')
    expect(vad1.pushFrame(0.08, 100)).toBe('continue')
    expect(vad1.pushFrame(0.005, 160)).toBe('continue')
    expect(vad1.spoken).toBe(false)
    expect(vad1.pushFrame(0.005, 3000)).toBe('continue')

    // 2) Sustained speech >= 180ms enters spoken and stops after silenceMs
    const vad2 = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1400,
    })
    expect(vad2.pushFrame(0.09, 0)).toBe('continue')
    expect(vad2.pushFrame(0.09, 200)).toBe('continue')
    expect(vad2.spoken).toBe(true)
    expect(vad2.pushFrame(0.005, 1599)).toBe('continue')
    expect(vad2.pushFrame(0.005, 1600)).toBe('stop-silence')

    // 3) 10s silence without speech cancels silently
    const vad3 = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1400,
    })
    expect(vad3.pushFrame(0.002, 0)).toBe('continue')
    expect(vad3.pushFrame(0.002, 9999)).toBe('continue')
    expect(vad3.pushFrame(0.002, 10000)).toBe('cancel-no-speech')

    // 4) vadEnabled=false never stops on silence, only enforces maxDurationMs
    const vad4 = new VoiceActivityDetector({
      enabled: false,
      speechThresholdRms: 0.025,
      silenceMs: 1400,
      maxDurationMs: 5000,
    })
    expect(vad4.pushFrame(0.0, 0)).toBe('continue')
    expect(vad4.pushFrame(0.0, 4999)).toBe('continue')
    expect(vad4.pushFrame(0.0, 5000)).toBe('stop-max-duration')
  })

  it('stops on silence with an adaptive threshold when the noise floor sits above the absolute threshold', async () => {
    const captureModPath: string = '../packages/builtin-plugins/src/plugin-voice/audio-capture'
    const { VoiceActivityDetector } = (await import(captureModPath)) as {
      VoiceActivityDetector: new (opts: {
        enabled: boolean
        speechThresholdRms: number
        silenceMs: number
        minSpeechOnsetMs?: number
        noSpeechTimeoutMs?: number
        maxDurationMs?: number
      }) => {
        spoken: boolean
        pushFrame(rms: number, nowMs: number): string
      }
    }

    const vad = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1000,
    })
    let t = 0

    // 1) AGC 把底噪抬到 0.03（高于绝对阈值 0.025）：起音只看绝对阈值，200ms 后进入已开口态
    for (let i = 0; i < 5; i += 1) {
      expect(vad.pushFrame(0.03, t)).toBe('continue')
      t += 100
    }
    expect(vad.spoken).toBe(true)

    // 2) 说话 1s（0.12 / 0.15 交替）：自适应门限低于语音电平，不会误判为静音
    for (let i = 0; i < 10; i += 1) {
      expect(vad.pushFrame(i % 2 === 0 ? 0.12 : 0.15, t)).toBe('continue')
      t += 100
    }

    // 3) 回到 0.03 的底噪：门限 = 底噪 + 0.3 × (峰值 − 底噪) 高于底噪，静默满 1s 后 stop-silence
    const decisions: string[] = []
    for (let i = 0; i < 12; i += 1) {
      decisions.push(vad.pushFrame(0.03, t))
      t += 100
    }
    expect(decisions.slice(0, 9).every((d) => d === 'continue')).toBe(true)
    expect(decisions).toContain('stop-silence')
  })

  it('tolerates inter-syllable dips during onset while still rejecting isolated clicks', async () => {
    const captureModPath: string = '../packages/builtin-plugins/src/plugin-voice/audio-capture'
    const { VoiceActivityDetector } = (await import(captureModPath)) as {
      VoiceActivityDetector: new (opts: {
        enabled: boolean
        speechThresholdRms: number
        silenceMs: number
        minSpeechOnsetMs?: number
        noSpeechTimeoutMs?: number
        maxDurationMs?: number
      }) => {
        spoken: boolean
        pushFrame(rms: number, nowMs: number): string
      }
    }

    // 1) 100ms worklet chunk 序列：中间夹 1 帧轻辅音/短停顿（<= 200ms），仍能累计进入已开口态并停录
    const workletVad = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1000,
    })
    expect(workletVad.pushFrame(0.06, 0)).toBe('continue')
    expect(workletVad.pushFrame(0.06, 100)).toBe('continue')
    expect(workletVad.pushFrame(0.004, 200)).toBe('continue')
    expect(workletVad.pushFrame(0.06, 300)).toBe('continue')
    expect(workletVad.spoken).toBe(true)
    const workletDecisions: string[] = []
    for (let t = 400; t <= 1400; t += 100) {
      workletDecisions.push(workletVad.pushFrame(0.002, t))
    }
    expect(workletDecisions.slice(0, 9).every((d) => d === 'continue')).toBe(true)
    expect(workletDecisions).toContain('stop-silence')

    // 2) 40ms MediaRecorder 帧序列：音节间短停顿（80ms）不打断起音累计
    const mrVad = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1000,
    })
    const mrFrames: Array<[number, number]> = [
      [0, 0.05],
      [40, 0.05],
      [80, 0.05],
      [120, 0.005],
      [160, 0.005],
      [200, 0.05],
      [240, 0.05],
      [280, 0.05],
    ]
    for (const [t, rms] of mrFrames) {
      expect(mrVad.pushFrame(rms, t)).toBe('continue')
    }
    expect(mrVad.spoken).toBe(true)
    let mrStopped = false
    for (let t = 320; t <= 1400; t += 40) {
      if (mrVad.pushFrame(0.002, t) === 'stop-silence') {
        mrStopped = true
        break
      }
    }
    expect(mrStopped).toBe(true)

    // 3) 两声孤立短噪声（< 180ms）间隔 > 200ms，不能进入已开口态
    const clickVad = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1000,
    })
    expect(clickVad.pushFrame(0.09, 0)).toBe('continue')
    expect(clickVad.pushFrame(0.09, 80)).toBe('continue')
    expect(clickVad.pushFrame(0.002, 160)).toBe('continue')
    expect(clickVad.pushFrame(0.002, 320)).toBe('continue')
    expect(clickVad.pushFrame(0.002, 420)).toBe('continue')
    expect(clickVad.pushFrame(0.09, 500)).toBe('continue')
    expect(clickVad.pushFrame(0.09, 580)).toBe('continue')
    expect(clickVad.pushFrame(0.002, 660)).toBe('continue')
    expect(clickVad.spoken).toBe(false)
  })

  it('detects quiet-mic speech below the default absolute threshold including immediate speech at t=0', async () => {
    const captureModPath: string = '../packages/builtin-plugins/src/plugin-voice/audio-capture'
    const { VoiceActivityDetector } = (await import(captureModPath)) as {
      VoiceActivityDetector: new (opts: {
        enabled: boolean
        speechThresholdRms: number
        silenceMs: number
        minSpeechOnsetMs?: number
        noSpeechTimeoutMs?: number
        maxDurationMs?: number
      }) => {
        spoken: boolean
        pushFrame(rms: number, nowMs: number): string
      }
    }

    // Case A: 先 300ms 静音（0.001），再轻声说话（0.015 < 0.025），最后回到静音停录
    const vadA = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1000,
    })
    let t = 0
    for (let i = 0; i < 4; i += 1) {
      expect(vadA.pushFrame(0.001, t)).toBe('continue')
      t += 100
    }
    for (let i = 0; i < 10; i += 1) {
      expect(vadA.pushFrame(0.015, t)).toBe('continue')
      t += 100
    }
    expect(vadA.spoken).toBe(true)
    const decisionsA: string[] = []
    for (let i = 0; i < 12; i += 1) {
      decisionsA.push(vadA.pushFrame(0.001, t))
      t += 100
    }
    expect(decisionsA).not.toContain('cancel-no-speech')
    expect(decisionsA).toContain('stop-silence')

    // Case B: t=0 立刻轻声说话 1s（0.015），说完回到 0.001 静音：回溯起音检测触发 stop-silence
    const vadB = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1000,
    })
    t = 0
    const decisionsB: string[] = []
    for (let i = 0; i < 10; i += 1) {
      decisionsB.push(vadB.pushFrame(0.015, t))
      t += 100
    }
    for (let i = 0; i < 12; i += 1) {
      decisionsB.push(vadB.pushFrame(0.001, t))
      t += 100
    }
    expect(vadB.spoken).toBe(true)
    expect(decisionsB).not.toContain('cancel-no-speech')
    expect(decisionsB).toContain('stop-silence')
  })

  it('does not cut off normal speech after a loud transient or during sustained speech', async () => {
    const captureModPath: string = '../packages/builtin-plugins/src/plugin-voice/audio-capture'
    const { VoiceActivityDetector } = (await import(captureModPath)) as {
      VoiceActivityDetector: new (opts: {
        enabled: boolean
        speechThresholdRms: number
        silenceMs: number
        minSpeechOnsetMs?: number
        noSpeechTimeoutMs?: number
        maxDurationMs?: number
      }) => {
        spoken: boolean
        pushFrame(rms: number, nowMs: number): string
      }
    }

    // 1) 安静底噪 0.002 -> 单次大声/咳嗽 0.30 -> 正常音量 0.05 持续 1.5s，不能误切
    const transientVad = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1000,
    })
    let t = 0
    for (let i = 0; i < 4; i += 1) {
      expect(transientVad.pushFrame(0.002, t)).toBe('continue')
      t += 100
    }
    for (let i = 0; i < 3; i += 1) {
      expect(transientVad.pushFrame(0.3, t)).toBe('continue')
      t += 100
    }
    expect(transientVad.spoken).toBe(true)
    for (let i = 0; i < 15; i += 1) {
      expect(transientVad.pushFrame(0.05, t)).toBe('continue')
      t += 100
    }
    const transientStop: string[] = []
    for (let i = 0; i < 12; i += 1) {
      transientStop.push(transientVad.pushFrame(0.002, t))
      t += 100
    }
    expect(transientStop).toContain('stop-silence')

    // 2) 长句（超过窗口时长）：底噪帧滚出窗口后音量略降（0.12 -> 0.08），不能误切
    const longVad = new VoiceActivityDetector({
      enabled: true,
      speechThresholdRms: 0.025,
      silenceMs: 1000,
    })
    t = 0
    for (let i = 0; i < 4; i += 1) {
      expect(longVad.pushFrame(0.002, t)).toBe('continue')
      t += 100
    }
    for (let i = 0; i < 30; i += 1) {
      expect(longVad.pushFrame(0.12, t)).toBe('continue')
      t += 100
    }
    for (let i = 0; i < 15; i += 1) {
      expect(longVad.pushFrame(0.08, t)).toBe('continue')
      t += 100
    }
    const longStop: string[] = []
    for (let i = 0; i < 12; i += 1) {
      longStop.push(longVad.pushFrame(0.002, t))
      t += 100
    }
    expect(longStop).toContain('stop-silence')
  })

  it('falls back to MediaRecorder with fftSize 2048 and silent gain destination when worklet addModule throws AbortError', async () => {
    const captureModPath: string = '../packages/builtin-plugins/src/plugin-voice/audio-capture'
    const { createAudioCaptureSession } = (await import(captureModPath)) as {
      createAudioCaptureSession: (opts: Record<string, unknown>) => Promise<{
        pipeline: string
        stop: () => Promise<unknown>
        dispose: () => Promise<void>
      }>
    }

    const track = {
      id: 'trk-abort-fallback',
      readyState: 'live',
      stop: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getSettings: () => ({ deviceId: 'mic-default' }),
    }
    const stream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    }
    const destination = { id: 'dest' }
    const gainConnect = vi.fn()
    const gainDisconnect = vi.fn()
    const silentGain = { gain: { value: 1 }, connect: gainConnect, disconnect: gainDisconnect }
    const analyserConnect = vi.fn()
    const analyserDisconnect = vi.fn()
    const analyser = {
      fftSize: 0,
      connect: analyserConnect,
      disconnect: analyserDisconnect,
      getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
    }
    const sourceConnect = vi.fn()
    const closeMock = vi.fn(async () => undefined)

    vi.stubGlobal('window', {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => stream),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running'
        destination = destination
        audioWorklet = {
          addModule: async () => {
            const err = new Error('The user aborted a request')
            err.name = 'AbortError'
            throw err
          },
        }
        createMediaStreamSource = () => ({ connect: sourceConnect, disconnect: vi.fn() })
        createAnalyser = () => analyser
        createGain = () => silentGain
        close = closeMock
      }
    )
    vi.stubGlobal('AudioWorkletNode', class {})
    vi.stubGlobal(
      'MediaRecorder',
      class {
        state = 'recording'
        mimeType = 'audio/webm'
        ondataavailable: unknown = null
        start = vi.fn()
        stop = vi.fn(() => {
          this.state = 'inactive'
        })
        addEventListener = vi.fn()
      }
    )

    const session = await createAudioCaptureSession({
      maxDurationSeconds: 30,
      vad: { enabled: true, speechThresholdRms: 0.025, silenceMs: 1400 },
    })
    expect(session.pipeline).toBe('mediarecorder')
    expect(analyser.fftSize).toBe(2048)
    expect(sourceConnect).toHaveBeenCalledWith(analyser)
    expect(silentGain.gain.value).toBe(0)
    expect(analyserConnect).toHaveBeenCalledWith(silentGain)
    expect(gainConnect).toHaveBeenCalledWith(destination)

    await session.dispose()
    expect(gainDisconnect).toHaveBeenCalledTimes(1)
    expect(analyserDisconnect).toHaveBeenCalledTimes(1)
    expect(track.stop).toHaveBeenCalledTimes(1)
    expect(closeMock).toHaveBeenCalledTimes(1)
  })

  it('stops tracks on mid-flight abort, falls back from missing preferredDeviceId, and falls back to MediaRecorder when AudioWorklet fails', async () => {
    const captureModPath: string = '../packages/builtin-plugins/src/plugin-voice/audio-capture'
    const { createAudioCaptureSession } = (await import(captureModPath)) as {
      createAudioCaptureSession: (opts: Record<string, unknown>) => Promise<{
        pipeline: string
        stop: () => Promise<unknown>
        dispose: () => Promise<void>
      }>
    }

    const makeFakeStream = () => {
      const track = {
        id: 'trk-1',
        readyState: 'live',
        stop: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSettings: () => ({ deviceId: 'mic-default' }),
      }
      return {
        track,
        stream: {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        },
      }
    }

    // 1) Aborted during getUserMedia stops tracks immediately and never constructs AudioContext
    const fake1 = makeFakeStream()
    const audioCtxCtor = vi.fn()
    const abortCtrl = new AbortController()
    vi.stubGlobal('window', {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          abortCtrl.abort()
          return fake1.stream
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })
    vi.stubGlobal('AudioContext', audioCtxCtor)

    await expect(
      createAudioCaptureSession({
        maxDurationSeconds: 30,
        signal: abortCtrl.signal,
        vad: { enabled: true, speechThresholdRms: 0.025, silenceMs: 1400 },
      })
    ).rejects.toThrow(/aborted/i)
    expect(fake1.track.stop).toHaveBeenCalledTimes(1)
    expect(audioCtxCtor).not.toHaveBeenCalled()

    // 2) OverconstrainedError falls back to default mic; AudioWorklet error falls back to MediaRecorder
    const fake2 = makeFakeStream()
    const onDeviceFallback = vi.fn()
    const closeMock = vi.fn(async () => undefined)
    let callIdx = 0
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          callIdx += 1
          if (callIdx === 1) {
            const err = new Error('device gone')
            err.name = 'OverconstrainedError'
            throw err
          }
          return fake2.stream
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running'
        audioWorklet = {
          addModule: async () => {
            throw new Error('worklet load failed')
          },
        }
        createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
        createAnalyser = () => ({
          fftSize: 1024,
          getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
          disconnect: vi.fn(),
        })
        close = closeMock
      }
    )
    vi.stubGlobal(
      'AudioWorkletNode',
      class {}
    )
    vi.stubGlobal(
      'MediaRecorder',
      class {
        state = 'recording'
        mimeType = 'audio/webm'
        ondataavailable: unknown = null
        start = vi.fn()
        stop = vi.fn(() => {
          this.state = 'inactive'
        })
        addEventListener = vi.fn()
      }
    )

    const session = await createAudioCaptureSession({
      preferredDeviceId: 'gone-mic-id',
      maxDurationSeconds: 30,
      vad: { enabled: true, speechThresholdRms: 0.025, silenceMs: 1400 },
      onDeviceFallback,
    })
    expect(onDeviceFallback).toHaveBeenCalledTimes(1)
    expect(session.pipeline).toBe('mediarecorder')

    // Idempotent dispose stops tracks & closes context once
    await Promise.all([session.dispose(), session.dispose()])
    expect(fake2.track.stop).toHaveBeenCalledTimes(1)
    expect(closeMock).toHaveBeenCalledTimes(1)
  })
})

describe('Phase 34 M3 · Review 回归保障 (P1-1~P1-3 / P2-1~P2-2)', () => {
  it('falls back dockDeliveryMode active-target to launcher when no active agent composer is ready and delivers to agent-composer when ready', async () => {
    const toggleCalls: Array<{ view: string | null; ctx?: string | OverlayViewContext }> = []
    let composerReady = false
    const { voice } = await createVoiceDiEnv({
      canDeliverToActiveAgentComposer: () => composerReady,
      toggleOverlayView: (view, ctx) => toggleCalls.push({ view, ctx }),
    })
    await voice.updateConfig({ dockDeliveryMode: 'active-target' })

    const fallbackRes = await voice.deliverTranscript({
      sessionId: 'voice-s1',
      source: 'dock',
      text: '查找文件',
    })
    expect(fallbackRes.deliveredTo).toBe('launcher')
    expect(toggleCalls).toHaveLength(1)
    expect(toggleCalls[0].view).toBe('launcher')
    expect(toggleCalls[0].ctx).toMatchObject({
      initialQuery: '查找文件',
      skipAutoListen: true,
    })

    // Default omitted probe also falls back safely to launcher
    const envNoProbe = await createVoiceDiEnv({
      toggleOverlayView: (view, ctx) => toggleCalls.push({ view, ctx }),
    })
    await envNoProbe.voice.updateConfig({ dockDeliveryMode: 'active-target' })
    expect(
      (await envNoProbe.voice.deliverTranscript({ sessionId: 'voice-s2', source: 'dock', text: '回落' }))
        .deliveredTo
    ).toBe('launcher')

    // When active agent composer IS ready, deliver directly without opening launcher
    composerReady = true
    const countBefore = toggleCalls.length
    const directRes = await voice.deliverTranscript({
      sessionId: 'voice-s3',
      source: 'dock',
      text: '直接插入',
    })
    expect(directRes.deliveredTo).toBe('agent-composer')
    expect(toggleCalls).toHaveLength(countBefore)
  })

  it('unbinds global Escape on transcribing report, cleans up via watchdog timeout, and reports error + cancels session on stop failure', async () => {
    let registered = false
    let unregisterCalls = 0
    const { voice } = await createVoiceDiEnv({
      registerVoiceEscapeShortcut: () => {
        registered = true
        return true
      },
      unregisterVoiceEscapeShortcut: () => {
        registered = false
        unregisterCalls += 1
      },
    })
    await voice.setApiKey('sk-watchdog-test')
    await voice.updateConfig({ maxDurationSeconds: 10 })

    // 1) reportSessionState('transcribing') immediately unbinds global Escape
    const s1 = await voice.beginSession({ source: 'dock' })
    expect(s1.allowed).toBe(true)
    expect(registered).toBe(true)
    expect(voice.reportSessionState({ sessionId: s1.sessionId!, phase: 'transcribing', level: 0 })).toBe(true)
    expect(registered).toBe(false)
    expect(unregisterCalls).toBe(1)
    voice.cancelSession(s1.sessionId!)

    // 2) Watchdog timer cancels stale session and unbinds global Escape after (maxDurationSeconds + 30) * 1000
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const s2 = await voice.beginSession({ source: 'dock' })
      expect(s2.allowed).toBe(true)
      expect(registered).toBe(true)
      vi.advanceTimersByTime((10 + 30) * 1000)
      expect(registered).toBe(false)
      expect(unregisterCalls).toBe(2)
      expect((await voice.getState()).activeSession).toBeNull()
    } finally {
      vi.useRealTimers()
    }

    // 3) useVoiceCapture.stop() catch reports error and calls voice.cancelSession(sid) using captured sid
    const hookSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-voice/useVoiceCapture.ts'),
      'utf8'
    )
    expect(hookSrc).toContain("invoke('voice.reportSessionState', {\n            sessionId: sid,\n            phase: 'error',")
    expect(hookSrc).toContain("invoke('voice.cancelSession', sid)")
  })

  it('resets launcher context on exiting->reopen without initialContext and cancels transcribing on typing/IME/paste', async () => {
    const hookModPath: string = '../packages/builtin-plugins/src/plugin-voice/useVoiceCapture'
    const { resolveLauncherContextUpdate } = (await import(hookModPath)) as {
      resolveLauncherContextUpdate: (
        prev: number | null,
        next: LauncherOverlayContext | null | undefined,
        opts?: { reopenedFromExiting?: boolean }
      ) => {
        handled: boolean
        resetModeToSearch: boolean
        query?: string
        skipAutoListen: boolean
        nextNonce: number | null
      }
    }

    // Reopening during 140ms exiting window with null context resets query & skipAutoListen
    expect(resolveLauncherContextUpdate(101, null, { reopenedFromExiting: true })).toEqual({
      handled: true,
      resetModeToSearch: true,
      query: '',
      skipAutoListen: false,
      nextNonce: null,
    })
    expect(resolveLauncherContextUpdate(null, null, { reopenedFromExiting: true })).toEqual({
      handled: true,
      resetModeToSearch: true,
      query: '',
      skipAutoListen: false,
      nextNonce: null,
    })
    expect(resolveLauncherContextUpdate(null, null, { reopenedFromExiting: false })).toEqual({
      handled: false,
      resetModeToSearch: false,
      skipAutoListen: false,
      nextNonce: null,
    })

    const launcherSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-launcher/LauncherPlugin.tsx'),
      'utf8'
    )
    expect(launcherSrc).toContain('prevExitingRef')
    expect(launcherSrc).toContain('reopenedFromExiting')
    expect(launcherSrc).not.toContain("voice.phase === 'requesting' || voice.phase === 'recording'")
    expect((launcherSrc.match(/if \(voice\.isActive\)/g) ?? []).length).toBeGreaterThanOrEqual(4)
  })

  it('keeps launcher VoiceWaveButton idle bars symmetric using DOCK_BAR_WEIGHTS', async () => {
    const btnModPath: string = '../packages/builtin-plugins/src/plugin-voice/VoiceWaveButton'
    const { VoiceWaveButton, getVoiceWaveBarWeights } = (await import(btnModPath)) as {
      VoiceWaveButton: React.FC<Record<string, unknown>>
      getVoiceWaveBarWeights: (variant: string, phase: string) => readonly number[]
    }

    expect(getVoiceWaveBarWeights('launcher', 'idle')).toEqual([0.32, 0.68, 1.0, 0.68, 0.32])
    expect(getVoiceWaveBarWeights('launcher', 'unconfigured')).toEqual([0.32, 0.68, 1.0, 0.68, 0.32])
    expect(getVoiceWaveBarWeights('launcher', 'recording')).toHaveLength(12)
    expect(getVoiceWaveBarWeights('dock', 'recording')).toEqual([0.32, 0.68, 1.0, 0.68, 0.32])

    const html = renderToStaticMarkup(
      React.createElement(VoiceWaveButton, {
        variant: 'launcher',
        phase: 'idle',
        onClick: () => undefined,
      })
    )
    const scales = [...html.matchAll(/scaleY\(([^)]+)\)/g)].map((m) => Number(m[1]))
    expect(scales).toEqual([0.32, 0.68, 1, 0.68, 0.32])
  })

  it('unifies error-state click actions across all 3 voice entries and cancels launchpadVoice on closing', async () => {
    const hookModPath: string = '../packages/builtin-plugins/src/plugin-voice/useVoiceCapture'
    const { resolveVoiceButtonClickAction } = (await import(hookModPath)) as {
      resolveVoiceButtonClickAction: (visualPhase: string, errorCode: string | null) => string
    }

    expect(resolveVoiceButtonClickAction('unconfigured', null)).toBe('voice-settings')
    expect(resolveVoiceButtonClickAction('error', 'sign-in-required')).toBe('voice-settings')
    expect(resolveVoiceButtonClickAction('error', 'api-key-invalid')).toBe('voice-settings')
    expect(resolveVoiceButtonClickAction('error', 'mic-denied')).toBe('mic-privacy')
    expect(resolveVoiceButtonClickAction('error', 'timeout')).toBe('toggle')
    expect(resolveVoiceButtonClickAction('error', 'no-speech')).toBe('toggle')
    expect(resolveVoiceButtonClickAction('idle', null)).toBe('toggle')
    expect(resolveVoiceButtonClickAction('recording', null)).toBe('toggle')

    const appSrc = await fsp.readFile(path.join(process.cwd(), 'packages/client-shell/src/App.tsx'), 'utf8')
    expect(appSrc).toContain("(closing || view !== 'launchpad') && launchpadVoiceRef.current.isActive")
    expect(appSrc).toContain('ms-settings:privacy-microphone')
    expect((appSrc.match(/resolveVoiceButtonClickAction/g) ?? []).length).toBeGreaterThanOrEqual(3)

    const launcherSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-launcher/LauncherPlugin.tsx'),
      'utf8'
    )
    expect(launcherSrc).toContain('resolveVoiceButtonClickAction(voice.visualPhase, voice.errorCode)')
  })
})

describe('Phase 34 M4 · Agent 输入框语音接入与活跃目标聚焦探测', () => {
  it('inserts or replaces at selection when draftVersion matches, safely appends on edit, and discards on session switch', async () => {
    const hookModPath: string = '../packages/builtin-plugins/src/plugin-voice/useVoiceCapture'
    const { insertVoiceTranscriptAtSelection } = (await import(hookModPath)) as {
      insertVoiceTranscriptAtSelection: (input: {
        currentText: string
        currentSessionKey: string
        currentDraftVersion: number
        snapshot: {
          sessionKey: string
          draftVersion: number
          selectionStart: number
          selectionEnd: number
        } | null
        transcript: string
      }) => {
        applied: boolean
        mode: string
        nextText: string
        nextCursor: number
      }
    }

    // 1) Empty draft
    expect(
      insertVoiceTranscriptAtSelection({
        currentText: '',
        currentSessionKey: 's1',
        currentDraftVersion: 3,
        snapshot: { sessionKey: 's1', draftVersion: 3, selectionStart: 0, selectionEnd: 0 },
        transcript: '  你好世界  ',
      })
    ).toEqual({
      applied: true,
      mode: 'inserted-at-selection',
      nextText: '你好世界',
      nextCursor: 4,
    })

    // 2) Mid-text cursor insertion (start === end)
    expect(
      insertVoiceTranscriptAtSelection({
        currentText: '请打开浏览器',
        currentSessionKey: 's1',
        currentDraftVersion: 4,
        snapshot: { sessionKey: 's1', draftVersion: 4, selectionStart: 3, selectionEnd: 3 },
        transcript: ' Chrome ',
      })
    ).toEqual({
      applied: true,
      mode: 'inserted-at-selection',
      nextText: '请打开Chrome浏览器',
      nextCursor: 9,
    })

    // 3) Mid-text selection replacement (start < end)
    expect(
      insertVoiceTranscriptAtSelection({
        currentText: '打开旧窗口并最大化',
        currentSessionKey: 's1',
        currentDraftVersion: 5,
        snapshot: { sessionKey: 's1', draftVersion: 5, selectionStart: 2, selectionEnd: 5 },
        transcript: '终端',
      })
    ).toEqual({
      applied: true,
      mode: 'inserted-at-selection',
      nextText: '打开终端并最大化',
      nextCursor: 4,
    })

    // 4) Draft edited during recording/transcribing -> safe append without overwriting new text
    expect(
      insertVoiceTranscriptAtSelection({
        currentText: '用户刚输入的中文',
        currentSessionKey: 's1',
        currentDraftVersion: 7,
        snapshot: { sessionKey: 's1', draftVersion: 5, selectionStart: 0, selectionEnd: 0 },
        transcript: '语音补充',
      })
    ).toEqual({
      applied: true,
      mode: 'appended-version-changed',
      nextText: '用户刚输入的中文语音补充',
      nextCursor: 12,
    })

    // 5) ASCII word boundary adds single space on append
    expect(
      insertVoiceTranscriptAtSelection({
        currentText: 'hello',
        currentSessionKey: 's1',
        currentDraftVersion: 8,
        snapshot: { sessionKey: 's1', draftVersion: 5, selectionStart: 0, selectionEnd: 5 },
        transcript: 'world',
      })
    ).toEqual({
      applied: true,
      mode: 'appended-version-changed',
      nextText: 'hello world',
      nextCursor: 11,
    })

    // 6) Cross-session switch -> discard cleanly
    expect(
      insertVoiceTranscriptAtSelection({
        currentText: '另一个会话草稿',
        currentSessionKey: 's2',
        currentDraftVersion: 2,
        snapshot: { sessionKey: 's1', draftVersion: 2, selectionStart: 0, selectionEnd: 7 },
        transcript: '不能串填',
      })
    ).toEqual({
      applied: false,
      mode: 'discarded-session-changed',
      nextText: '另一个会话草稿',
      nextCursor: 7,
    })

    // 7) Whitespace-only transcript -> no-op
    expect(
      insertVoiceTranscriptAtSelection({
        currentText: '保留原文',
        currentSessionKey: 's1',
        currentDraftVersion: 1,
        snapshot: { sessionKey: 's1', draftVersion: 1, selectionStart: 0, selectionEnd: 4 },
        transcript: '   \n\t  ',
      })
    ).toEqual({
      applied: false,
      mode: 'discarded-empty',
      nextText: '保留原文',
      nextCursor: 4,
    })

    // 8) External Dock delivery without textarea snapshot -> safe append
    expect(
      insertVoiceTranscriptAtSelection({
        currentText: '草稿 ',
        currentSessionKey: 's1',
        currentDraftVersion: 1,
        snapshot: null,
        transcript: '来自 Dock',
      })
    ).toEqual({
      applied: true,
      mode: 'appended-version-changed',
      nextText: '草稿 来自 Dock',
      nextCursor: 10,
    })
  })

  it('evaluates evaluateCanDeliverToActiveAgentComposer across window focus, view, bounds mode, and multi-display branches', async () => {
    const { evaluateCanDeliverToActiveAgentComposer } = await import('@superagent/host-kernel')
    const makeWin = (opts?: {
      destroyed?: boolean
      minimized?: boolean
      visible?: boolean
      focused?: boolean
    }) => ({
      isDestroyed: () => Boolean(opts?.destroyed),
      isMinimized: () => Boolean(opts?.minimized),
      isVisible: () => opts?.visible ?? true,
      isFocused: () => Boolean(opts?.focused),
    })

    // agent-home focused (full & omitted bounds mode) -> true
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [{ agentHomeBoundsMode: 'full', agentHomeWindow: makeWin({ focused: true }) }],
      })
    ).toBe(true)
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [{ agentHomeWindow: makeWin({ focused: true }) }],
      })
    ).toBe(true)

    // agent-home focused in peek or hidden mode -> false
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [{ agentHomeBoundsMode: 'peek', agentHomeWindow: makeWin({ focused: true }) }],
      })
    ).toBe(false)
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [{ agentHomeBoundsMode: 'hidden', agentHomeWindow: makeWin({ focused: true }) }],
      })
    ).toBe(false)

    // overlay(agent) focused -> true; overlay(launcher/launchpad/null) -> false
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: 'agent',
        bundles: [{ overlayWindow: makeWin({ focused: true }) }],
      })
    ).toBe(true)
    for (const view of ['launcher', 'launchpad', 'switcher', 'health', null] as const) {
      expect(
        evaluateCanDeliverToActiveAgentComposer({
          activeOverlayView: view,
          bundles: [{ overlayWindow: makeWin({ focused: true }) }],
        })
      ).toBe(false)
    }

    // minimized / destroyed / hidden / unfocused -> false
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: 'agent',
        bundles: [
          {
            agentHomeBoundsMode: 'full',
            agentHomeWindow: makeWin({ focused: true, minimized: true }),
            overlayWindow: makeWin({ focused: true, destroyed: true }),
          },
          {
            agentHomeBoundsMode: 'full',
            agentHomeWindow: makeWin({ focused: true, visible: false }),
            overlayWindow: makeWin({ focused: false }),
          },
        ],
      })
    ).toBe(false)

    // Multi-display: primary unfocused, secondary agent-home focused -> true
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: 'launcher',
        bundles: [
          { agentHomeBoundsMode: 'full', agentHomeWindow: makeWin({ focused: false }) },
          { agentHomeBoundsMode: 'full', agentHomeWindow: makeWin({ focused: true }) },
        ],
      })
    ).toBe(true)
  })

  it('prioritizes voice cancellation on Escape, enforces single focused consumer for transcript delivery, and renders VoiceWaveButton in AgentPanel SSR', async () => {
    const hookModPath: string = '../packages/builtin-plugins/src/plugin-voice/useVoiceCapture'
    const { resolveAgentPanelEscapeAction, shouldConsumeDeliveredAgentTranscript } = (await import(
      hookModPath
    )) as {
      resolveAgentPanelEscapeAction: (input: {
        voiceActive: boolean
        lightboxImage: boolean
        memoryModalOpen: boolean
        reasoningPopoverOpen: boolean
        policyPopoverOpen: boolean
        slashMenuOpen: boolean
        fileMentionMenuOpen: boolean
        paneEscAction: 'unmaximize' | 'close-drawer' | 'none'
        modelPickerOpen: boolean
        isHome: boolean
      }) => string
      shouldConsumeDeliveredAgentTranscript: (input: {
        target: string
        active: boolean
        exiting: boolean
        readOnly: boolean
        documentHidden: boolean
        documentHasFocus: boolean
      }) => boolean
    }

    // Voice active strictly beats lightbox, memory modal, pane unmaximize/drawer, pickers & close
    expect(
      resolveAgentPanelEscapeAction({
        voiceActive: true,
        lightboxImage: true,
        memoryModalOpen: true,
        reasoningPopoverOpen: true,
        policyPopoverOpen: true,
        slashMenuOpen: true,
        fileMentionMenuOpen: true,
        paneEscAction: 'unmaximize',
        modelPickerOpen: true,
        isHome: false,
      })
    ).toBe('cancel-voice')
    expect(
      resolveAgentPanelEscapeAction({
        voiceActive: true,
        lightboxImage: false,
        memoryModalOpen: false,
        reasoningPopoverOpen: false,
        policyPopoverOpen: false,
        slashMenuOpen: false,
        fileMentionMenuOpen: false,
        paneEscAction: 'close-drawer',
        modelPickerOpen: false,
        isHome: true,
      })
    ).toBe('cancel-voice')

    // Voice inactive preserves Phase 33 pane escape priority & home/modal semantics
    expect(
      resolveAgentPanelEscapeAction({
        voiceActive: false,
        lightboxImage: false,
        memoryModalOpen: false,
        reasoningPopoverOpen: false,
        policyPopoverOpen: false,
        slashMenuOpen: false,
        fileMentionMenuOpen: false,
        paneEscAction: 'unmaximize',
        modelPickerOpen: false,
        isHome: false,
      })
    ).toBe('unmaximize-pane')
    expect(
      resolveAgentPanelEscapeAction({
        voiceActive: false,
        lightboxImage: false,
        memoryModalOpen: false,
        reasoningPopoverOpen: false,
        policyPopoverOpen: false,
        slashMenuOpen: false,
        fileMentionMenuOpen: false,
        paneEscAction: 'close-drawer',
        modelPickerOpen: false,
        isHome: false,
      })
    ).toBe('close-pane-drawer')
    expect(
      resolveAgentPanelEscapeAction({
        voiceActive: false,
        lightboxImage: false,
        memoryModalOpen: false,
        reasoningPopoverOpen: false,
        policyPopoverOpen: false,
        slashMenuOpen: false,
        fileMentionMenuOpen: false,
        paneEscAction: 'none',
        modelPickerOpen: false,
        isHome: true,
      })
    ).toBe('none')
    expect(
      resolveAgentPanelEscapeAction({
        voiceActive: false,
        lightboxImage: false,
        memoryModalOpen: false,
        reasoningPopoverOpen: false,
        policyPopoverOpen: false,
        slashMenuOpen: false,
        fileMentionMenuOpen: false,
        paneEscAction: 'none',
        modelPickerOpen: false,
        isHome: false,
      })
    ).toBe('close-panel')

    // Single focused consumer gating for voice:transcript-delivered
    expect(
      shouldConsumeDeliveredAgentTranscript({
        target: 'agent-composer',
        active: true,
        exiting: false,
        readOnly: false,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe(true)
    expect(
      shouldConsumeDeliveredAgentTranscript({
        target: 'agent-composer',
        active: true,
        exiting: false,
        readOnly: false,
        documentHidden: false,
        documentHasFocus: false,
      })
    ).toBe(false)
    expect(
      shouldConsumeDeliveredAgentTranscript({
        target: 'agent-composer',
        active: true,
        exiting: true,
        readOnly: false,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe(false)
    expect(
      shouldConsumeDeliveredAgentTranscript({
        target: 'agent-composer',
        active: false,
        exiting: false,
        readOnly: false,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe(false)
    expect(
      shouldConsumeDeliveredAgentTranscript({
        target: 'agent-composer',
        active: true,
        exiting: false,
        readOnly: true,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe(false)
    expect(
      shouldConsumeDeliveredAgentTranscript({
        target: 'agent-composer',
        active: true,
        exiting: false,
        readOnly: false,
        documentHidden: true,
        documentHasFocus: true,
      })
    ).toBe(false)
    expect(
      shouldConsumeDeliveredAgentTranscript({
        target: 'launcher',
        active: true,
        exiting: false,
        readOnly: false,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe(false)

    // SSR renders VoiceWaveButton inside AgentPanel composer toolbar
    const panelModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const { AgentPanel } = (await import(panelModPath)) as {
      AgentPanel: React.FC<{
        rpc: { invoke: () => Promise<unknown>; on: () => () => void }
        onClose: () => void
      }>
    }
    const html = renderToStaticMarkup(
      React.createElement(AgentPanel, {
        rpc: {
          invoke: async () => undefined,
          on: () => () => undefined,
        },
        onClose: () => undefined,
      })
    )
    expect(html).toContain('data-voice-wave-button="true"')
    expect(html).toContain('data-voice-variant="launcher"')

    // Static source verification for AgentPanel & bootstrap wiring
    const [panelSrc, bootstrapSrc] = await Promise.all([
      fsp.readFile(path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'), 'utf8'),
      fsp.readFile(path.join(process.cwd(), 'packages/host-kernel/src/bootstrap.ts'), 'utf8'),
    ])
    expect(panelSrc).toContain('insertVoiceTranscriptAtSelection')
    expect(panelSrc).toContain('resolveDeliveredAgentTranscriptAction')
    expect(panelSrc).toContain('resolveAgentPanelEscapeAction')
    expect(panelSrc).toContain('resolveVoiceButtonClickAction')
    expect(panelSrc).toContain("'voice:transcript-delivered'")
    expect(panelSrc).toContain("window.addEventListener('keydown', onCaptureEscape, true)")
    expect(bootstrapSrc).toContain('evaluateCanDeliverToActiveAgentComposer({')
  })

  it('blocks router-viewer/pending slide-out in evaluateCanDeliverToActiveAgentComposer, falls back read-only focused deliveries to launcher, cancels active voice on session switch, and switches segmented pane back to chat', async () => {
    const { evaluateCanDeliverToActiveAgentComposer } = await import('@superagent/host-kernel')
    const makeWin = (focused = true) => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      isFocused: () => focused,
    })

    // P1-1: router-viewer / deck / expanded / desktop / null deckPhase must be rejected even when full & focused
    for (const phase of ['router-viewer', 'deck', 'expanded', 'desktop', null] as const) {
      expect(
        evaluateCanDeliverToActiveAgentComposer({
          activeOverlayView: null,
          bundles: [
            {
              agentHomeBoundsMode: 'full',
              deckPhase: phase,
              hasPendingSlideOut: false,
              agentHomeWindow: makeWin(true),
            },
          ],
        })
      ).toBe(false)
    }

    // P1-1: pending 210ms slide-out animation timer must be rejected even during home phase
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [
          {
            agentHomeBoundsMode: 'full',
            deckPhase: 'home',
            hasPendingSlideOut: true,
            agentHomeWindow: makeWin(true),
          },
        ],
      })
    ).toBe(false)

    // P1-1: deckPhase === 'home' without pending slide-out is accepted
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [
          {
            agentHomeBoundsMode: 'full',
            deckPhase: 'home',
            hasPendingSlideOut: false,
            agentHomeWindow: makeWin(true),
          },
        ],
      })
    ).toBe(true)

    // P1-1: resolveDeliveredAgentTranscriptAction falls back focused read-only sessions to launcher
    const hookModPath: string = '../packages/builtin-plugins/src/plugin-voice/useVoiceCapture'
    const { resolveDeliveredAgentTranscriptAction } = (await import(hookModPath)) as {
      resolveDeliveredAgentTranscriptAction: (input: {
        target: string
        active: boolean
        exiting: boolean
        readOnly: boolean
        documentHidden: boolean
        documentHasFocus: boolean
      }) => string
    }

    expect(
      resolveDeliveredAgentTranscriptAction({
        target: 'agent-composer',
        active: true,
        exiting: false,
        readOnly: true,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe('fallback-launcher')
    expect(
      resolveDeliveredAgentTranscriptAction({
        target: 'agent-composer',
        active: true,
        exiting: false,
        readOnly: true,
        documentHidden: false,
        documentHasFocus: false,
      })
    ).toBe('ignore')
    expect(
      resolveDeliveredAgentTranscriptAction({
        target: 'agent-composer',
        active: true,
        exiting: false,
        readOnly: true,
        documentHidden: true,
        documentHasFocus: true,
      })
    ).toBe('ignore')
    expect(
      resolveDeliveredAgentTranscriptAction({
        target: 'agent-composer',
        active: true,
        exiting: true,
        readOnly: true,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe('ignore')
    expect(
      resolveDeliveredAgentTranscriptAction({
        target: 'agent-composer',
        active: false,
        exiting: false,
        readOnly: true,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe('ignore')
    expect(
      resolveDeliveredAgentTranscriptAction({
        target: 'launcher',
        active: true,
        exiting: false,
        readOnly: true,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe('ignore')
    expect(
      resolveDeliveredAgentTranscriptAction({
        target: 'agent-composer',
        active: true,
        exiting: false,
        readOnly: false,
        documentHidden: false,
        documentHasFocus: true,
      })
    ).toBe('consume')

    // Static wiring checks for bootstrap.ts and AgentPanel.tsx (P1-1 & P2-1)
    const [panelSrc, bootstrapSrc] = await Promise.all([
      fsp.readFile(path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'), 'utf8'),
      fsp.readFile(path.join(process.cwd(), 'packages/host-kernel/src/bootstrap.ts'), 'utf8'),
    ])
    expect(bootstrapSrc).toContain("deckPhase: hostCtx?.get('wm')?.getDeckState(bundle.displayId)?.phase ?? null")
    expect(bootstrapSrc).toContain('hasPendingSlideOut: Boolean(bundle.agentHomeSlideTimer)')
    expect(panelSrc).toContain("if (action === 'fallback-launcher')")
    expect(panelSrc).toContain(".invoke('shell.toggleOverlay', 'launcher', {")
    expect(panelSrc).toContain('skipAutoListen: true,')
    expect(panelSrc).toContain('prevVoiceSessionKeyRef')
    expect(panelSrc).toContain("ps.layoutMode === 'segmented' && ps.segmentedTab === 'pane'")
    expect(panelSrc).toContain("ps.setSegmentedTab('chat')")
  })
})
