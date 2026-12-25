import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { OsWindowInfo, WindowSwitcherState } from '@superagent/shared'
import {
  IpcGatewayService,
  OSBridgeService,
  WindowSwitcherController,
  sortWindowsByMru,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'

function makeWindows(): OsWindowInfo[] {
  return [
    { hwnd: '101', title: 'VS Code', bounds: { x: 0, y: 0, w: 1200, h: 800 }, processName: 'Code' },
    { hwnd: '102', title: 'Chrome', bounds: { x: 20, y: 20, w: 1200, h: 800 }, processName: 'chrome' },
    { hwnd: '103', title: 'Terminal', bounds: { x: 40, y: 40, w: 900, h: 600 }, processName: 'wt' },
    { hwnd: '104', title: 'Notepad', bounds: { x: 60, y: 60, w: 800, h: 500 }, processName: 'notepad', isMinimized: true },
    { hwnd: '105', title: 'Explorer', bounds: { x: 80, y: 80, w: 1000, h: 700 }, processName: 'explorer' },
  ]
}

describe('WindowSwitcherController state machine', () => {
  it('handles forward/reverse Alt+Tab, grid nav, release-to-focus, and cancel without focus', async () => {
    const focused: string[] = []
    const closed: string[] = []
    const visibleHistory: boolean[] = []
    const emitted: WindowSwitcherState[] = []
    let resets = 0

    const ctrl = new WindowSwitcherController({
      listWindows: async () => makeWindows(),
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
      closeWindow: (hwnd) => {
        closed.push(hwnd)
        return true
      },
      setOverlayVisible: (v) => visibleHistory.push(v),
      emitState: (s) => emitted.push(s),
      resetHookSession: () => {
        resets += 1
      },
      columns: 4,
    })

    // 首次正向 Alt+Tab 打开时选中索引 1（第二个窗口）
    let st = await ctrl.onAltTab(false)
    expect(st.active).toBe(true)
    expect(st.selectedIndex).toBe(1)
    expect(visibleHistory).toEqual([true])

    // 重复 Alt+Tab 向后切换并循环回绕
    st = await ctrl.onAltTab(false)
    expect(st.selectedIndex).toBe(2)
    st = ctrl.onNav('down')
    expect(st.selectedIndex).toBe(2) // 第 2 行只有索引 4（第 0 列），因此停留在第 2 列
    st = ctrl.onNav('left')
    expect(st.selectedIndex).toBe(1)
    st = ctrl.onNav('left')
    expect(st.selectedIndex).toBe(0)
    st = ctrl.onNav('down')
    expect(st.selectedIndex).toBe(4) // 第 2 行第 0 列
    st = ctrl.onNav('up')
    expect(st.selectedIndex).toBe(0)

    // 关闭窗口时原地更新列表
    expect(ctrl.closeWindow('105')).toBe(true)
    expect(closed).toEqual(['105'])
    expect(ctrl.getState().windows.length).toBe(4)

    // 松开 Alt 时聚焦选中窗口并隐藏叠加层
    ctrl.hover(2)
    expect(ctrl.onAltRelease()).toBe(true)
    expect(focused).toEqual(['103'])
    expect(ctrl.getState().active).toBe(false)
    expect(visibleHistory.at(-1)).toBe(false)

    // 反向 Alt+Shift+Tab 选中最后一个窗口；取消操作不会聚焦
    st = await ctrl.onAltTab(true)
    expect(st.selectedIndex).toBe(4)
    ctrl.cancel()
    expect(ctrl.getState().active).toBe(false)
    expect(focused).toEqual(['103'])
    expect(resets).toBeGreaterThanOrEqual(1)
  })

  it('selects index 0 when desktop is focused (no foreground app window)', async () => {
    const wins = makeWindows().map((w) => ({ ...w, isForeground: false }))
    const ctrl = new WindowSwitcherController({
      listWindows: async () => wins,
      focusWindow: () => true,
      closeWindow: () => true,
      setOverlayVisible: () => undefined,
      emitState: () => undefined,
      resetHookSession: () => undefined,
    })

    const st = await ctrl.onAltTab(false)
    expect(st.selectedIndex).toBe(0)
  })

  it('switches without flashing overlay on quick tap, reveals immediately on rapid multi-tap', async () => {
    const focused: string[] = []
    const visibleHistory: Array<{ visible: boolean; mode?: string }> = []
    const ctrl = new WindowSwitcherController({
      listWindows: async () => makeWindows(),
      listWindowsSync: () => makeWindows(),
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
      closeWindow: () => true,
      setOverlayVisible: (visible, mode) => visibleHistory.push({ visible, mode }),
      emitState: () => undefined,
      resetHookSession: () => undefined,
      showDelayMs: 120,
    })

    // 快速轻按：Alt+Tab 后在 120ms 内松开 -> 零叠加层闪烁
    await ctrl.onAltTab(false)
    expect(visibleHistory).toEqual([])
    expect(ctrl.onAltRelease()).toBe(true)
    expect(focused).toEqual(['102'])
    expect(visibleHistory).toEqual([])

    // 延迟期间快速连按两次 -> 立即显示 HUD 并移至索引 2
    await ctrl.onAltTab(false)
    expect(visibleHistory).toEqual([])
    const st = await ctrl.onAltTab(false)
    expect(st.selectedIndex).toBe(2)
    expect(visibleHistory).toEqual([{ visible: true, mode: 'alt-hold' }])
    ctrl.cancel()
    expect(visibleHistory.at(-1)).toEqual({ visible: false, mode: undefined })
  })

  it('preserves quick Alt+Tab flick when Alt is released before async enumeration finishes', async () => {
    const focused: string[] = []
    const visibleHistory: boolean[] = []
    let resolveList!: (wins: OsWindowInfo[]) => void

    const ctrl = new WindowSwitcherController({
      listWindows: () =>
        new Promise<OsWindowInfo[]>((r) => {
          resolveList = r
        }),
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
      closeWindow: () => true,
      setOverlayVisible: (v) => visibleHistory.push(v),
      emitState: () => undefined,
      resetHookSession: () => undefined,
      showDelayMs: 95,
    })

    const p = ctrl.onAltTab(false)
    // 在 listWindows 尚未返回时用户快速松开 Alt
    expect(ctrl.onAltRelease()).toBe(true)
    resolveList(makeWindows())
    await p

    expect(focused).toEqual(['102'])
    expect(visibleHistory).toEqual([])
    expect(ctrl.getState().active).toBe(false)
  })

  it('supports sticky Ctrl+Alt+Tab mode, Home/End, Delete closeSelected, and confirm', async () => {
    const focused: string[] = []
    const closed: string[] = []
    const ctrl = new WindowSwitcherController({
      listWindows: async () => makeWindows(),
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
      closeWindow: (hwnd) => {
        closed.push(hwnd)
        return true
      },
      setOverlayVisible: () => undefined,
      emitState: () => undefined,
      resetHookSession: () => undefined,
    })

    const st = await ctrl.openSticky(false)
    expect(st.active).toBe(true)
    expect(st.interactiveMode).toBe('manual')

    // 粘滞模式下松开 Alt 不会关闭叠加层或聚焦
    expect(ctrl.onAltRelease()).toBe(false)
    expect(ctrl.getState().active).toBe(true)
    expect(focused).toEqual([])

    expect(ctrl.onNav('end').selectedIndex).toBe(4)
    expect(ctrl.onNav('home').selectedIndex).toBe(0)
    expect(ctrl.closeSelectedWindow()).toBe(true)
    expect(closed).toEqual(['101'])
    expect(ctrl.getState().windows.map((w) => w.hwnd)).toEqual(['102', '103', '104', '105'])

    expect(ctrl.confirm()).toBe(true)
    expect(focused).toEqual(['102'])
    expect(ctrl.getState().active).toBe(false)
  })

  it('sorts windows by MRU with foreground first, topmost demoted, and minimized last', () => {
    const raw: OsWindowInfo[] = [
      { hwnd: 'top', title: 'Pinned Top', bounds: { x: 0, y: 0, w: 300, h: 300 }, isForeground: false, isMinimized: false },
      { hwnd: 'min', title: 'Minimized', bounds: { x: 0, y: 0, w: 800, h: 600 }, isForeground: false, isMinimized: true },
      { hwnd: 'b', title: 'App B', bounds: { x: 0, y: 0, w: 800, h: 600 }, isForeground: false, isMinimized: false },
      { hwnd: 'a', title: 'App A', bounds: { x: 0, y: 0, w: 800, h: 600 }, isForeground: true, isMinimized: false },
      { hwnd: 'c', title: 'App C', bounds: { x: 0, y: 0, w: 800, h: 600 }, isForeground: false, isMinimized: false },
    ]
    const topmost = new Set(['top'])

    // 初始顺序：前台 'a'，其次是 MRU 'b'、未记录的非置顶 'c'、未聚焦的置顶 'top'、最小化 'min'
    expect(sortWindowsByMru(raw, ['b', 'a', 'min'], topmost).map((w) => w.hwnd)).toEqual([
      'a',
      'b',
      'c',
      'top',
      'min',
    ])

    // 乒乓切换：前台切到 'b' -> 'a' 变为索引 1
    const toggled = raw.map((w) => ({
      ...w,
      isForeground: w.hwnd === 'b',
    }))
    expect(sortWindowsByMru(toggled, ['b', 'a', 'min'], topmost).map((w) => w.hwnd)).toEqual([
      'b',
      'a',
      'c',
      'top',
      'min',
    ])
  })
})

describe('Native Win32 WH_KEYBOARD_LL helper (sa-key-hook.exe)', () => {
  const hookExe = path.resolve(__dirname, '..', 'out', 'native', 'sa-key-hook.exe')

  it.skipIf(process.platform !== 'win32' || !fs.existsSync(hookExe))(
    'emits ready, accepts pause/resume/quit, and exits cleanly with code 0',
    async () => {
      const child = spawn(hookExe, [String(process.pid)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      })
      // 立即暂停所有全局按键拦截开关，防止单测运行瞬间吞掉用户真实按键
      child.stdin.write('pause\nwind-pause\nwintap-pause\ntiling-pause\nwinarrow-pause\nwine-pause\n')

      let out = ''
      const ready = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 2500)
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8')
          if (out.includes('"type":"ready"')) {
            clearTimeout(timer)
            resolve(true)
          }
        })
      })
      expect(ready).toBe(true)

      child.stdin.write(
        'pause\nresume\nreset\nwind-pause\nwind-resume\nappbar-clear\ntaskbar-restore\nquit\n'
      )
      const exitCode = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill()
          resolve(null)
        }, 2500)
        child.on('exit', (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      })
      expect(exitCode).toBe(0)
    }
  )

  it.skipIf(process.platform !== 'win32' || !fs.existsSync(hookExe))(
    'auto-exits immediately when given a dead parent PID (anti-lockout watchdog)',
    async () => {
      // 启动一个瞬时退出并等待结束的子进程，以获得已退出的父 PID
      const dummy = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
      const deadPid = dummy.pid!
      await new Promise((r) => dummy.on('exit', r))

      const hook = spawn(hookExe, [String(deadPid)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      })
      const exitCode = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          hook.kill()
          resolve(null)
        }, 2500)
        hook.on('exit', (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      })
      expect(exitCode).not.toBeNull()
    }
  )

  it('OSBridgeService.listOpenWindows returns filtered window entries', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-win-test-'))
    try {
      const ctx = new Context()
      ctx.provide('hostDeps', {
        userdataDir: dir,
        repoRoot: dir,
        sharedRuntimeDir: dir,
      } satisfies HostRuntimeDeps)
      new IpcGatewayService(ctx)
      const osBridge = new OSBridgeService(ctx)
      const wins = osBridge.listOpenWindows()
      expect(Array.isArray(wins)).toBe(true)
      for (const w of wins) {
        expect(typeof w.hwnd).toBe('string')
        expect(typeof w.title).toBe('string')
        expect(w.title).not.toBe('Program Manager')
      }
      await ctx.fiber.dispose()
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })
})
