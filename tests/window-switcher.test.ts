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

    // First forward Alt+Tab opens on index 1 (second window)
    let st = await ctrl.onAltTab(false)
    expect(st.active).toBe(true)
    expect(st.selectedIndex).toBe(1)
    expect(visibleHistory).toEqual([true])

    // Repeated Alt+Tab advances and wraps around
    st = await ctrl.onAltTab(false)
    expect(st.selectedIndex).toBe(2)
    st = ctrl.onNav('down')
    expect(st.selectedIndex).toBe(2) // row 2 has only index 4 (column 0), so col 2 stays
    st = ctrl.onNav('left')
    expect(st.selectedIndex).toBe(1)
    st = ctrl.onNav('left')
    expect(st.selectedIndex).toBe(0)
    st = ctrl.onNav('down')
    expect(st.selectedIndex).toBe(4) // row 2 col 0
    st = ctrl.onNav('up')
    expect(st.selectedIndex).toBe(0)

    // Close window updates list in place
    expect(ctrl.closeWindow('105')).toBe(true)
    expect(closed).toEqual(['105'])
    expect(ctrl.getState().windows.length).toBe(4)

    // Alt release focuses selected window & hides overlay
    ctrl.hover(2)
    expect(ctrl.onAltRelease()).toBe(true)
    expect(focused).toEqual(['103'])
    expect(ctrl.getState().active).toBe(false)
    expect(visibleHistory.at(-1)).toBe(false)

    // Reverse Alt+Shift+Tab selects last window; cancel does NOT focus
    st = await ctrl.onAltTab(true)
    expect(st.selectedIndex).toBe(4)
    ctrl.cancel()
    expect(ctrl.getState().active).toBe(false)
    expect(focused).toEqual(['103'])
    expect(resets).toBeGreaterThanOrEqual(1)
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

      child.stdin.write('pause\nresume\nreset\ntaskbar-restore\nquit\n')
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
      // Spawn a trivial child and wait for it to exit to obtain a dead PID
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
