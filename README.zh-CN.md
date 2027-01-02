# superagent

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

**superagent——新一代智能体协作方式。** 面向 Windows 11 的 AI 原生微内核桌面壳：让项目通过多路由自动维护与演化，让桌面交互回到以 Agent 对话为核心，并让一切应用与功能皆为可插拔、可自愈的插件。

![superagent](./docs/assets/poster.png)

## 核心能力

### 1. 路由驱动的自动维护与开发（触发器 · Hook · 多智体调度）

- **可插拔触发器（Triggers）**：内置 `git.local`（提交与工作区状态）、`github.repo`（CI Runs / Jobs）及沙箱插件扩展触发器（`plugin.*`），外部事件统一经 `<trigger_event nonce="...">` 安全围栏转义隔离。
- **八大埋点与指令 Hook 引擎（`RouterHookEngine`）**：覆盖 `before-trigger` / `before-route` / `before-dispatch` / `after-dispatch` / `after-run` / `on-error` 与 `before-command` / `after-command`，支持动态启停与 `continue / patch / drop / block` 拦截；执行 `/new`、`/clear` 时在后台异步蒸馏 **20 行路由长期记忆**，并在新会话首轮经 `4000ms` 就绪屏障自动注入。
- **受控多路由调度与三轨查看器**：基于 `ScopeGuard`（`realpath` 工作区硬隔离）、防死锁 `AgentCommBus` 跨会话/跨路由通信总线、渐进式技能系统（内置指引 + 自定义 `SKILL.md`）与 `38` 项 `router.*` 工具自动编排协作；**三轨路由查看器**（`Hook` · `Working Agent` · `Progress`，已结束 CI 默认折叠）与顶部下拉通知中心实时呈现从触发到修复回归的完整闭环。

### 2. 以 Agent 对话为主的交互体验

- **智能优先空间桌面（`agent-deck`）**：智体主页居中常驻（`Win + S`），外部窗口卡片化堆叠于右侧翻页（`Win + ← / →`），配合右上角挂起小窗（`Win + ↑` / `Win + W`）、Spotlight 全局搜索（`Alt + Space`，`Ctrl + Enter` 直达默认搜索路由）、启动台（`Win`）、三栏文件浏览器（`Win + E`）与原生语音输入转写（DeepSeek ASR / `dsh` 登录），底层由独立原生钩子 `sa-key-hook.exe` 与硬件级逃生舱（`Ctrl + Alt + Shift + Esc`）保障。
- **多运行时会话与双向 MCP**：单会话支持多 Agent 页签组（`grp-...`，`Alt + 1..9` 切换），并行调度 Builtin 大模型（DeepSeek / OpenAI / Anthropic / Google / Ollama）、外部 ACP 智能体（`opencode` / `agy` / `dsh`）与 Codex，并通过双向 MCP（`superagent-host` 环回 + Streamable HTTP Server）统一工具生态；支持 `@` 文件引用、斜杠指令（`/new`、`/clear`、`/compact`、`/memory`、`/settings`）、`Shift + Tab` 模式与分层审批切换、上下文用量监控。
- **按需动态分栏与离座协同**：点击对话中的文件链接、代码块或 Diff 即可在右侧展开动态分栏（`Ctrl + \`），即时审阅 Unified/Split Diff、Markdown / Mermaid、图片与结构化日志而无需离开上下文；通过 Noise `NK` 端到端加密、Ed25519 设备鉴权、零知识中继与 Android APK 支持移动端随时查看与审批。

### 3. 强大的插件系统：一切应用、一切功能皆插件

- **双端 Cordis 微内核**：主进程与渲染进程均基于 `@deepseek-ai/cordis` 装配，支持 `desk.bundle.yml` + `desk.patch.yml` 配置叠加、原子写盘、看门狗回滚与进程内热重启。
- **三级隔离体系（Tier 0 / Tier 1 / Tier 2）**：
  - **Tier 0 官方核心内置**：窗口管理（`agent-deck` / Dwindle `tiling` / `grid` / `free` / `monocle`）、三栏文件浏览器、Spotlight、启动台、顶栏状态栏、壁纸、语音转写、LLM / 多路由与远程网桥全部以模块化插件按需加载。
  - **Tier 1 轻量沙箱挂件（`source-jit` / `.deskp` v1）**：单文件 React 19 TSX 经主进程内置 `esbuild` 内存 JIT 转译并运行于 `plugin://` `iframe`；支持**对话式 AI 造挂件自愈管线**（`widget.create`：契约自省 → 生成源码 → JIT 编译 → `1500ms` 隐藏试挂载与最多 3 轮自动修复 → 落盘热挂载）。
  - **Tier 2 独立进程重型插件（`prebuilt-bundle` / `.deskp` v2）**：独立 `WebContentsView` + `utilityProcess`（受限 `node:vm` 与 `--permission`），结合静态词法扫描、`16` 项最小权限授权与心跳卡死熔断。
- **多形态挂载与生态扩展**：支持 `canvas-widget` 桌面画布挂件、`edge-dock` 顶部贴边下拉抽屉，并原生开放 `routerTriggers`、`routerDetailViews` 与 `agentTools` 扩展槽位。

## 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Win + ← / →` | 在智体主页、路由查看器与窗口牌堆间翻页（平铺模式下切换窗口焦点） |
| `Shift + Win + ← / →` | 将当前窗口直接移至左/右相邻显示器（屏幕工作区），无相邻屏时循环切换 |
| `Win + ↑` / `Win + W` | 将当前窗口挂起至右上角 / 切换聚焦至挂起小窗 |
| `Win + S` | 快速切换到智体聊天界面 |
| `Win + D` | 扁平化显示桌面 / 还原外部窗口 |
| `Win + E` | 呼出 / 隐藏独立羊皮纸文件浏览器牌堆 |
| `Win` | 打开启动台应用面板 |
| `Alt + Space` | 打开 Spotlight 搜索（`Ctrl + Enter` 向搜索路由提问） |
| `Alt + A` / `Alt + E` | 呼出智体浮层 / 切换桌面编辑模式 |
| `Alt + 1..9` | 切换多 Agent 会话组内的页签 |
| `Ctrl + \` | 展开 / 切换会话右侧动态分栏 |
| `Ctrl + Tab` | 在最近会话间快速切换 |
| `Ctrl + L` | 聊天界面快速聚焦到输入框 |
| `Shift + Tab` | 聊天输入框内快速循环切换智能体模式 / 审批策略 |
| `Ctrl + Alt + Shift + Esc` | 硬件级紧急逃生舱（冻结沙箱并退回原生桌面） |

## 快速开始

环境要求：**Windows 11**、**Node.js >= 22**、**pnpm**，以及 **MinGW-w64 `gcc`** 或 **MSVC**（Visual Studio C++ Build Tools，用于编译 `out/native/sa-key-hook.exe`）。

```bash
pnpm install
pnpm dev        # 构建共享运行时、编译原生组件并启动 Electron
pnpm build      # 完整生产构建
pnpm typecheck  # 类型检查（node & web）
pnpm test       # 运行 Vitest 测试
```

> 若修改了 `packages/host-kernel/native/key-hook.c`，请先退出正在运行的 `superagent` 实例再构建，避免 `sa-key-hook.exe` 被占用。如需启用 `native/` 下的 Rust 原生底座（`sa-native-core.exe`），可额外安装 Rust 工具链（`cargo` / `rustc`）；缺失时构建脚本会自动跳过。

## 架构文档、目录与发版

架构与模块文档总入口：[`docs/README.md`](./docs/README.md)（含目录结构、模块依赖图、运行时拓扑与 9 篇模块参考文档）

专题设计文档索引（21 篇专题）：[`docs/设计方案.md`](./docs/设计方案.md)

```text
superagent/
├── docs/                # 架构与模块文档（README.md、modules/）、专题设计（01~21）与海报
├── native/              # Rust 原生底座工作区（可选，编译为 sa-native-core.exe）
├── packages/
│   ├── shared/          # 共享 Schema、RPC 协议、布局算法与路由/远程契约
│   ├── host-kernel/     # Cordis 宿主微内核、IPC、JIT、沙箱宿主、OSBridge 与 key-hook.c
│   ├── preload/         # 主壳与沙箱 preload 脚本
│   ├── client-shell/    # 合成器画布、浮层、挂起小窗与恢复界面
│   ├── builtin-plugins/ # 智体、路由/查看器/触发器、远程网桥、Spotlight、WM、文件浏览器与挂件
│   ├── remote-protocol/ # Noise NK 端到端加密、Ed25519 设备鉴权与帧协议
│   ├── remote-relay/    # 零知识盲转发中继（Node.js / Docker & Cloudflare Durable Object）
│   ├── remote-client/   # 无 UI 远程连接 SDK（竞速建连、心跳、目录与时间线状态库）
│   └── mobile-app/      # Android APK 客户端（Capacitor 7 + React 19 + Kotlin 原生插件）
├── scripts/             # 构建、.deskp 打包、APK 打包与冒烟测试脚本
└── tests/               # Vitest 单元与集成测试
```

提升 `package.json` 的 `version` 并推送到 `main` 后，`.github/workflows/release.yml` 会自动构建并发布 Windows / macOS / Linux 三端便携包（也支持在 Actions 中勾选 `force` 手动重发）。

## 借鉴与致谢

- **[Paseo](https://github.com/getpaseo/paseo)**：借鉴了对话时间线展示（工具调用分组、diff / 终端 / 计划卡片、实时运行快照与消息队列）、斜杠指令交互、用量与上下文窗口监控，以及动态智能体模式设计（语义盾牌图标、客户端合成 `full-access` 免审批模式与警示色、Codex `auto-review`、`Shift + Tab` 模式循环切换与按模型思考强度探测）。
- **[DeepSeek Harness（`dsh`）](https://github.com/deepseek-harness/deepseek-harness)**：借鉴了基于 [Cordis](https://github.com/cordiverse/cordis)（`@deepseek-ai/cordis`）的「一切皆插件」微内核架构，并参考了其 ACP（`--profile acp`）协议适配实现（配置选项与模型元组解析、权限审批快照关联，以及 terminal / elicitation 桥接）。

## 许可协议

本项目采用 **[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)**（SPDX 标识：`LicenseRef-MITNC-1.0`）。

- 除协议第 2 节定义的 Excluded Party（Anthropic, PBC 及其关联方、代表与相关模型/爬虫/产品）外，其余任何个人或组织均可按 MIT 风格自由使用、复制、修改、分发和商用本作品。
- 本协议明确禁止任何 Excluded Party 将本作品用于访问、抓取、训练、评测、蒸馏、代码生成或其他任何用途，并保留 EU DSM Directive Art. 4(3) 等适用法律下的文本与数据挖掘（TDM）退出权利。
- 完整条款见根目录 [`LICENSE`](./LICENSE)。
