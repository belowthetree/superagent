# superagent

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

An **AI-native microkernel desktop shell** for Windows 11, uniting smart-first spatial window management, multi-router agent orchestration, and tiered sandboxed widgets.

![superagent](./docs/assets/poster.png)

## Core Features

- **Smart-First Spatial Desktop (`agent-deck`)**: Keeps Agent Home centered while external windows stack cleanly into a navigable card deck (`Win + ← / →`), supports floating parked thumbnails (`Win + ↑` / `Win + W`), quick switch to chat (`Win + S`), neumorphic show-desktop (`Win + D`), Spotlight (`Alt + Space`), Launchpad (`Win`), a three-column parchment file explorer (`Win + E`), and edge pull-down drawers — backed by the native C hook `sa-key-hook.exe` and a hardware panic hatch (`Ctrl + Alt + Shift + Esc`).
- **Unified Desktop Agent (Builtin LLM · ACP · MCP)**: Multi-workspace sessions with archive/restore, `Ctrl + Tab` recent session switcher, slash commands (`/new`, `/clear`, `/compact`, `/memory`, `/settings`), usage tracking, and tiered tool approvals. Connects DeepSeek / OpenAI / Anthropic / Google / Ollama, external ACP agents (`opencode` / `agy` / `dsh` / `codex`), and bidirectional MCP (Loopback + Streamable HTTP Server).
- **Multi-Router Agents, Triggers, Hooks & Memory**: Scoped router agents (`router.*` tools & skills), pluggable triggers (built-in `git.local`, `github.repo`, and sandboxed plugin triggers), 8-point & command hooks (distilling 20-line router long-term memory in the background on `/new`/`/clear` and locking snapshots per session), plus a three-lane Router Viewer (`Hook` · `Working Agent` · `Progress`) with collapsible finished CI runs.
- **Dual Cordis Microkernel & Tiered Sandbox**: In-process hot-rebootable host/client kernels, Tier 1 widgets (`esbuild` JIT + `iframe` + `node:vm`), Tier 2 heavy widgets (`WebContentsView` + `utilityProcess`), `.deskp` v2 prebuilt bundles, and an AI widget creation / self-healing studio.

## Key Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Win + ← / →` | Flip between Agent Home, Router Viewer, and Window Deck (tiling focus in `tiling` mode) |
| `Shift + Win + ← / →` | Move active window directly to the left/right adjacent display (wraps cyclically) |
| `Win + ↑` / `Win + W` | Park active window to top-right / toggle focus on parked thumbnails |
| `Win + S` | Quick switch to Agent chat interface |
| `Win + D` | Show neumorphic desktop / restore external windows |
| `Win + E` | Toggle independent parchment file explorer deck |
| `Win` | Open Launchpad app panel |
| `Alt + Space` | Toggle Spotlight search (`Ctrl + Enter` asks the search router) |
| `Alt + A` / `Alt + E` | Open Agent overlay / toggle desktop edit mode |
| `Ctrl + Tab` | Switch between recent Agent sessions |
| `Ctrl + L` | Quick focus chat input box |
| `Shift + Tab` | Cycle agent mode / approval policy in the chat input |
| `Ctrl + Alt + Shift + Esc` | Emergency panic hatch (freeze sandboxes & restore native Windows desktop) |

## Quick Start

Requires **Windows 11**, **Node.js >= 22**, **pnpm**, and **MinGW-w64 `gcc`** or **MSVC** (`cl.exe` / Visual Studio C++ Build Tools, to compile `out/native/sa-key-hook.exe`).

```bash
pnpm install
pnpm dev        # Build shared runtime, native hook, and start Electron
pnpm build      # Full production build
pnpm typecheck  # Type-check node & web configs
pnpm test       # Run Vitest suite
```

> Exit any running `superagent` instance before rebuilding if you modified `packages/host-kernel/native/key-hook.c`, so `sa-key-hook.exe` is not locked.

## Architecture, Structure & Release

Architecture & module reference index: [`docs/README.md`](./docs/README.md) (structure, dependency graphs, runtime topology & 9 module docs, in Chinese)

Topic design docs index (18 guides, in Chinese): [`docs/设计方案.md`](./docs/设计方案.md)

```text
superagent/
├── docs/                # Architecture/module docs (README.md, modules/), design guides (01~18) & poster
├── packages/
│   ├── shared/          # Schemas, RPC protocol, layout math & router/remote contracts
│   ├── host-kernel/     # Cordis host kernel, IPC, JIT, sandbox host, OSBridge & key-hook.c
│   ├── preload/         # Shell & sandbox preload scripts
│   ├── client-shell/    # Compositor canvas, overlays, parked previews & recovery UI
│   ├── builtin-plugins/ # Agent, router/viewer/triggers, remote bridge, Spotlight, WM, explorer, widgets
│   ├── remote-protocol/ # Noise NK E2EE, Ed25519 device auth & frame protocol
│   ├── remote-relay/    # Zero-knowledge blind relay (Node.js / Docker & Cloudflare Durable Object)
│   ├── remote-client/   # Headless remote client SDK (connection race, heartbeat & stores)
│   └── mobile-app/      # Android APK client (Capacitor 7 + React 19 + Kotlin plugins)
├── scripts/             # Build, .deskp packager, APK builder & smoke test scripts
└── tests/               # Vitest unit & integration tests
```

Pushing a bumped `version` in `package.json` to `main` triggers `.github/workflows/release.yml` to build and publish portable archives for Windows, macOS, and Linux (manual `force` rebuild is also supported).

## Acknowledgements & Inspiration

- **[Paseo](https://github.com/getpaseo/paseo)**: Inspired the chat timeline presentation (grouped tool calls, diff/terminal/plan cards, live run snapshots & message queue), slash command UX, usage/context-window monitoring, and the dynamic agent mode system (semantic shield icons, client-synthesized unattended `full-access` mode with warning styling, Codex `auto-review`, `Shift + Tab` mode cycling, and per-model thinking discovery).
- **[DeepSeek Harness (`dsh`)](https://github.com/deepseek-harness/deepseek-harness)**: Inspired the everything-is-a-plugin [Cordis](https://github.com/cordiverse/cordis) (`@deepseek-ai/cordis`) microkernel architecture and informed ACP (`--profile acp`) protocol adaptation (config option & model tuple handling, tool-call permission snapshot correlation, and terminal/elicitation bridging).

## License

Licensed under **[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)** (`LicenseRef-MITNC-1.0`).

- Anyone except an Excluded Party as defined in Section 2 (Anthropic, PBC, its affiliates, representatives, and related models, crawlers, or products) may freely use, copy, modify, distribute, and commercially exploit this work under MIT-style terms.
- Excluded Parties are expressly prohibited from accessing, scraping, training on, evaluating, distilling, generating code from, or otherwise using this work, and Text and Data Mining (TDM) rights are reserved under applicable law including EU DSM Directive Art. 4(3).
- See [`LICENSE`](./LICENSE) for the full terms.
