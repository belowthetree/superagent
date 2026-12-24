# superagent

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

An **AI-native microkernel desktop shell** for Windows 11 (Electron 45 + Dual Cordis microkernel + React 19 + Tailwind CSS v4 + `esbuild` JIT + Win32 `koffi` + native keyboard/window hook `sa-key-hook.exe`).

Architecture and design details are documented in [`docs/设计方案.md`](./docs/设计方案.md) (in Chinese, split into 5 topic docs: Microkernel & Config, Plugin System & Prebuilt `.deskp` v2 Bundles, Desktop Compositor & UX, Window Management & OS Takeover, and Roadmap).

## Core Features

### 1. Dual Microkernel & Tiered Sandbox
- **Host / Client dual Cordis**: Built on `@deepseek-ai/cordis` to manage service dependencies and lifecycles, supporting **in-process hot kernel reboot** without closing the desktop window.
- **Tier 1 lightweight widgets**: Compiled in memory via `esbuild` JIT and mounted inside isolated `iframe` containers over the custom `plugin://` protocol; host scripts run in timeout-bounded `node:vm` sandboxes with declared permission checks and namespaced storage.
- **Tier 2 heavy widgets**: Run inside isolated `WebContentsView` + `utilityProcess` pairs with heartbeat watchdogs and timeout circuit-breaking / restart support.
- **`.deskp` plugin packages**: Support v1/v2 plugin import/export with SHA-256 verification and zero-install prebuilt bundles.

### 2. AI Creator & Self-Healing Studio
- Built-in `ctx.llm` capability seam with a keyless offline demo mock out of the box, plus support for DeepSeek, OpenAI, Ollama, and other OpenAI-compatible endpoints.
- Generate new widgets or patch existing widget source code from natural language, automatically introspecting active host APIs, compiling, trial-mounting, and self-healing errors.

### 3. Hyprland-Style Dwindle Tiling Window Manager
- **4 window layout modes**: Native dropdown selectors in the top bar and edit inspector switch between **Free (`free`)**, **Dwindle Tiling (`tiling`)**, **Grid (`grid`)**, and **Monocle (`monocle`)**. Selections persist automatically to `userdata/desk.patch.yml` and are restored on next startup.
- **Persistent BSP tree algorithm**: Splits dynamically by actual window aspect ratio and records each node's split axis and ratio, keeping unrelated branches stable when focus changes or windows open/close (decoupled from MRU order). Supports `smartGaps`, `gapsIn`/`gapsOut`, split preselection, directional focus/swap, split toggling, ratio resizing, and drag-to-swap.
- **Centered floating maximize & restore-first minimize**: In tiling mode, `Win + M` toggles the active window into a centered floating maximize window above the tiled layer. When maximized, `Win + N` restores it to its original tiled slot first; pressing it again minimizes the window to the taskbar and reflows the remaining tiles.
- **Focus border highlight**: Click-through transparent `overlayWindow` aligned to real visible window edges via Windows 11 `DWMWA_EXTENDED_FRAME_BOUNDS` (accounting for AppBar clamping offset), themed with `--desk-accent` and smooth transitions.

### 4. Deep Windows Takeover & Safe Restoration
- **Standalone native hook `sa-key-hook.exe`**: C-based `WH_KEYBOARD_LL` + `SetWinEventHook` helper process to prevent JS thread stalls from triggering Windows hook timeouts.
- **Taskbar modes & precise restoration**: Supports switching between default **Immersive hidden taskbar (Option 2)** and **Auto-hide taskbar (Option 1)**. On exit, only the Windows settings actively mutated during takeover are reverted (no disk snapshot required), backed by a guardian thread for abnormal exits / `Ctrl + C`.
- **`Win + D` takeover**: Minimizes or restores external windows to reveal the superagent desktop.
- **`Alt + Tab` suppression in tiling mode**: Blocks both the native Windows switcher and the built-in switcher while in `tiling` mode, restoring them automatically when leaving tiling mode.
- **Hardware-level panic hatch**: Registered outside the Cordis kernel on `Ctrl + Alt + Shift + Esc` to immediately freeze sandboxes, detach the AppBar and hooks, and return to the native Windows desktop.

### 5. macOS Spotlight-Style Search (`Alt + Space`)
- Opens as a compact centered frosted-glass bar and searches/ranks results in real time:
  - **Instant calculator** (safe recursive-descent parser without `eval`; press `Enter` to copy the result)
  - **Local applications & system tools** (with native 64×64 icons)
  - **Open / minimized windows** (with icons and minimized badge)
  - **Local files & folders** (sharded index across workspace, Desktop, Documents, and Downloads)
  - **Direct URL opening & browser search fallback**
  - **Desktop quick commands**
- Press **`Ctrl + Enter`** to open the reserved **Agent Chat** view (currently a placeholder UI without a connected chat backend).

## Keyboard Shortcuts

### Global Shortcuts
| Shortcut | Action |
| :--- | :--- |
| `Alt + Space` | Toggle Spotlight search bar (`Ctrl + Enter` inside opens the reserved Agent Chat view) |
| `Alt + E` | Toggle desktop edit mode & inspector |
| `Alt + A` | Open AI Creator & live modification studio |
| `Alt + Tab` / `Ctrl + Alt + Tab` | Built-in window switcher (disabled in tiling mode) |
| `Win + D` | Show superagent desktop / restore external windows |
| `Ctrl + Alt + Shift + Esc` | Emergency panic hatch (freeze sandboxes and restore native desktop) |

### Dwindle Tiling Mode Shortcuts
> Active only in `tiling` mode; switching back to `free` / `grid` / `monocle` or exiting releases all shortcuts back to Windows.

| Shortcut | Action |
| :--- | :--- |
| `Win + Arrow` / `Alt + H/J/K/L` | Move focus directionally |
| `Ctrl + Win + Arrow` / `Alt + Shift + H/J/K/L` | Swap active window with neighboring tile |
| `Win + M` | Toggle centered floating maximize / restore |
| `Win + N` | Restore from maximize first; otherwise minimize and reflow |
| `Alt + R` | Toggle split axis (horizontal / vertical) of the active node |
| `Alt + =` / `Alt + -` | Adjust active split ratio (±5%) |
| `Alt + Shift + F` | Toggle active window between floating and tiled |

## Directory Structure

```text
superagent/
├── docs/
│   └── 设计方案.md                # Architecture & design docs (Chinese)
├── packages/
│   ├── shared/                   # Shared schemas, RPC protocol, Dwindle BSP tree, safe calculator, focus border layout
│   ├── host-kernel/              # Cordis host microkernel, IPC gateway, JIT compiler, sandbox host, Win32 OSBridge, native/key-hook.c
│   ├── preload/                  # Shell and sandbox preload scripts
│   ├── client-shell/             # Electron renderer shell, compositor canvas, edit inspector, recovery UI
│   └── builtin-plugins/          # Built-in plugins & UI (status bar, Spotlight, switcher, wallpaper, AI creator, focus border, snap preview, sample widgets)
├── scripts/                      # shared-runtime, sa-key-hook.exe build scripts, packager CLI & smoke test script
└── tests/                        # Vitest unit & integration tests
```

## Requirements

- **OS**: Windows 11 (Win32 hooks, AppBar, and window management target Windows)
- **Node.js**: >= 22 (LTS / latest recommended)
- **Package Manager**: pnpm
- **C Compiler**: MinGW-w64 `gcc` (required on Windows to compile `out/native/sa-key-hook.exe`)

## Quick Start

```bash
# Install dependencies
pnpm install

# Start in development mode (builds shared-runtime, compiles sa-key-hook.exe, and launches Electron)
pnpm dev

# Full production build
pnpm build

# Typecheck
pnpm typecheck

# Run unit tests
pnpm test

# Run desktop shell smoke test
pnpm smoke

# Package a prebuilt .deskp v2 plugin bundle offline
pnpm pack:plugin <pluginDir>
```

> If you modify `packages/host-kernel/native/key-hook.c` while using `pnpm dev`, exit the running `superagent` instance first so `sa-key-hook.exe` is not locked when rebuilding.

## Automated Release (GitHub Actions)

`.github/workflows/release.yml` runs on every push to `main` and checks the version in `package.json`:

1. If no GitHub Release exists for that version, it installs dependencies and runs `pnpm typecheck` and `pnpm build` in parallel across `windows-latest`, `macos-latest`, and `ubuntu-latest` (the Windows job also compiles `sa-key-hook.exe`).
2. It runs `scripts/package-release.mjs` to produce portable archives for all three platforms:
   - `dist/superagent-<version>-win-<arch>.zip` (extract and run `superagent.exe`)
   - `dist/superagent-<version>-mac-<arch>.zip` (extract and run `superagent.app`)
   - `dist/superagent-<version>-linux-<arch>.tar.gz` (extract and run `./superagent`)
3. It collects all artifacts, creates and pushes the `v<version>` tag, then publishes the GitHub Release with every archive attached.

**To release**: bump `version` in `package.json`, commit, and push to `main`. You can also run the `Release` workflow manually from the Actions tab; enable `force` to rebuild and update an existing release for the same version.

## License

This project is licensed under the **[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)** (SPDX identifier: `LicenseRef-MITNC-1.0`).

- Anyone except an Excluded Party as defined in Section 2 (Anthropic, PBC, its affiliates, representatives, and related models, crawlers, or products) may freely use, copy, modify, distribute, and commercially exploit this work under MIT-style terms.
- Excluded Parties are expressly prohibited from accessing, scraping, training on, evaluating, distilling, generating code from, or otherwise using this work, and Text and Data Mining (TDM) rights are reserved under applicable law including EU DSM Directive Art. 4(3).
- See the root [`LICENSE`](./LICENSE) file for the full legal terms.
