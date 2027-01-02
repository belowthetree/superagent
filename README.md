# superagent

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

**superagent — A Next-Generation Way to Collaborate with Agents.** An AI-native microkernel desktop shell for Windows 11 where multi-router agents autonomously maintain and evolve projects, everyday interaction centers on Agent conversation, and every app and capability is a modular plugin.

![superagent](./docs/assets/poster.png)

## Core Capabilities

### 1. Autonomous Maintenance & Development (Triggers · Hooks · Multi-Router Scheduling)

- **Pluggable Triggers**: Built-in `git.local` (commits and workspace status), `github.repo` (CI runs and jobs), and sandboxed plugin triggers (`plugin.*`). External events are strictly wrapped and escaped inside `<trigger_event nonce="...">` security fences.
- **8-Point & Command Hook Engine (`RouterHookEngine`)**: Covers `before-trigger` / `before-route` / `before-dispatch` / `after-dispatch` / `after-run` / `on-error` plus `before-command` / `after-command`, with runtime enable/disable toggles and `continue / patch / drop / block` interception. On `/new` and `/clear`, a background distiller compresses **20-line router long-term memory** and injects it on the next session's first turn behind a `4000ms` readiness barrier.
- **Scoped Multi-Router Scheduling & Tri-Lane Viewer**: Orchestrates collaboration with `ScopeGuard` (`realpath` workspace isolation), deadlock-guarded `AgentCommBus` cross-session/cross-router messaging, progressive skills (built-in guides + custom `SKILL.md`), and `38` `router.*` tools. The **three-lane Router Viewer** (`Hook` · `Working Agent` · `Progress`, finished CI folded by default) and the top edge notification drawer surface the full loop from trigger to green regression.

### 2. Agent-First Conversational Experience

- **Smart-First Spatial Desktop (`agent-deck`)**: Keeps Agent Home centered (`Win + S`) while external windows stack cleanly into a navigable right-hand card deck (`Win + ← / →`), paired with top-right parked thumbnails (`Win + ↑` / `Win + W`), Spotlight search (`Alt + Space`, `Ctrl + Enter` asks the default search router), Launchpad (`Win`), a three-column file explorer (`Win + E`), and native voice transcription (DeepSeek ASR / `dsh` login) — backed by the native C hook `sa-key-hook.exe` and hardware panic hatch (`Ctrl + Alt + Shift + Esc`).
- **Multi-Runtime Sessions & Bidirectional MCP**: Group multiple Agent tabs inside a single session (`grp-...`, `Alt + 1..9` to switch), run Builtin LLMs (DeepSeek / OpenAI / Anthropic / Google / Ollama) alongside external ACP agents (`opencode` / `agy` / `dsh`) and Codex, and unify tools over bidirectional MCP (`superagent-host` loopback + Streamable HTTP Server). Includes `@` file mentions, slash commands (`/new`, `/clear`, `/compact`, `/memory`, `/settings`), `Shift + Tab` mode and approval cycling, and context-window usage tracking.
- **On-Demand Dynamic Split Panes & Remote Collaboration**: Click file links, code blocks, or diffs right inside chat to open the dynamic split pane (`Ctrl + \`) for Unified/Split Diff, Markdown/Mermaid, images, and structured logs without leaving context. Stay connected from Android APK clients over Noise `NK` E2EE, Ed25519 device auth, and a zero-knowledge relay.

### 3. Everything Is a Plugin: Dual Cordis Microkernel & Tiered Sandbox

- **Dual Cordis Microkernel**: Both Main and Renderer run `@deepseek-ai/cordis` kernels with `desk.bundle.yml` + `desk.patch.yml` config overlays, atomic writes, watchdog rollback, and in-process hot reboot.
- **Three-Tier Isolation (Tier 0 / Tier 1 / Tier 2)**:
  - **Tier 0 Built-In Core Plugins**: Window manager (`agent-deck` / Dwindle `tiling` / `grid` / `free` / `monocle`), three-column file explorer, Spotlight, Launchpad, status bar, wallpaper, voice ASR, LLM / multi-router, and remote bridge are all loaded as modular plugins.
  - **Tier 1 Lightweight Sandbox Widgets (`source-jit` / `.deskp` v1)**: Single-file React 19 TSX compiled in-memory by the built-in `esbuild` JIT and rendered in `plugin://` `iframe`s; powers the **conversational AI widget self-healing pipeline** (`widget.create`: contract inspection → codegen → JIT compile → `1500ms` hidden trial mount with up to 3 auto-heal rounds → atomic hot mount).
  - **Tier 2 Isolated Heavy Plugins (`prebuilt-bundle` / `.deskp` v2)**: Dedicated `WebContentsView` + `utilityProcess` (restricted `node:vm` with `--permission`), static lexical scanning, `16` least-privilege permissions, and heartbeat-driven hang circuit breaking.
- **Mount Modes & Ecosystem Extensions**: Supports `canvas-widget` desktop widgets and `edge-dock` top pull-down drawers, and natively exposes `routerTriggers`, `routerDetailViews`, and `agentTools` extension slots.

## Key Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Win + ← / →` | Flip between Agent Home, Router Viewer, and Window Deck (tiling focus in `tiling` mode) |
| `Shift + Win + ← / →` | Move active window directly to the left/right adjacent display (wraps cyclically) |
| `Win + ↑` / `Win + W` | Park active window to top-right / toggle focus on parked thumbnails |
| `Win + S` | Quick switch to Agent chat interface |
| `Win + D` | Show flat desktop / restore external windows |
| `Win + E` | Toggle independent parchment file explorer deck |
| `Win` | Open Launchpad app panel |
| `Alt + Space` | Toggle Spotlight search (`Ctrl + Enter` asks the search router) |
| `Alt + A` / `Alt + E` | Open Agent overlay / toggle desktop edit mode |
| `Alt + 1..9` | Switch tabs inside a multi-agent session group |
| `Ctrl + \` | Toggle / switch session dynamic split pane |
| `Ctrl + Tab` | Switch between recent Agent sessions |
| `Ctrl + L` | Quick focus chat input box |
| `Shift + Tab` | Cycle agent mode / approval policy in the chat input |
| `Ctrl + Alt + Shift + Esc` | Emergency panic hatch (freeze sandboxes & restore native Windows desktop) |

## Quick Start

Requires **Windows 11**, **Node.js >= 22**, **pnpm**, and **MinGW-w64 `gcc`** or **MSVC** (`cl.exe` / Visual Studio C++ Build Tools, to compile `out/native/sa-key-hook.exe`).

```bash
pnpm install
pnpm dev        # Build shared runtime, compile native components, and start Electron
pnpm build      # Full production build
pnpm typecheck  # Type-check node & web configs
pnpm test       # Run Vitest suite
```

> Exit any running `superagent` instance before rebuilding if you modified `packages/host-kernel/native/key-hook.c`, so `sa-key-hook.exe` is not locked. Rust (`cargo` / `rustc`) is optional for the `native/` core (`sa-native-core.exe`); build scripts automatically skip it when absent.

## Architecture, Structure & Release

Architecture & module reference index: [`docs/README.md`](./docs/README.md) (structure, dependency graphs, runtime topology & 9 module docs, in Chinese)

Topic design docs index (21 guides, in Chinese): [`docs/设计方案.md`](./docs/设计方案.md)

```text
superagent/
├── docs/                # Architecture/module docs (README.md, modules/), design guides (01~21) & poster
├── native/              # Rust native core workspace (optional, builds sa-native-core.exe)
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
