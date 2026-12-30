# superagent

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

面向 Windows 11 的 **AI 原生微内核桌面壳**，融合智能优先空间窗口管理、多路由智体编排与分级插件沙箱。

![superagent](./docs/assets/poster.png)

## 核心特性

- **智能优先空间桌面（`agent-deck`）**：智体主页居中，外部窗口卡片化堆叠翻页（`Win + ← / →`），支持右上角窗口挂起小窗（`Win + ↑` / `Win + W`）、快速切换到聊天界面（`Win + S`）、轻拟物显桌面（`Win + D`）、Spotlight 搜索（`Alt + Space`）、启动台（`Win`）、三栏羊皮纸文件浏览器（`Win + E`）与边缘下拉抽屉；配合独立 C 钩子 `sa-key-hook.exe` 与硬件级逃生舱（`Ctrl + Alt + Shift + Esc`）。
- **统一桌面智体（Builtin LLM · ACP · MCP）**：支持工作区与会话归档/恢复、`Ctrl + Tab` 最近会话切换、斜杠指令（`/new`、`/clear`、`/compact`、`/memory`、`/settings`）、用量监控与分层审批；兼容 DeepSeek / OpenAI / Anthropic / Google / Ollama、外部 ACP 智能体（`opencode` / `agy` / `dsh` / `codex`）及双向 MCP（Loopback + Streamable HTTP Server）。
- **多路由 Agent、触发器、Hook 与长期记忆**：作用域受控的路由 Agent（`router.*` 工具与技能指引）、可插拔触发器（内置 `git.local`、`github.repo` 与插件扩展）、8 埋点及指令 Hook（`/new`、`/clear` 后台蒸馏 20 行路由长期记忆并在新会话锁定注入），以及三轨路由查看器（`Hook` · `Working Agent` · `Progress`，已结束 CI 默认折叠）。
- **双端 Cordis 微内核与分级沙箱**：支持进程内热重启宿主/渲染双核；Tier 1（`esbuild` JIT + `iframe` + `node:vm`）与 Tier 2（`WebContentsView` + `utilityProcess`）分级隔离；支持 `.deskp` v2 预构建插件包与 AI 造物自愈工作台。

## 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Win + ← / →` | 在智体主页、路由查看器与窗口牌堆间翻页（平铺模式下切换窗口焦点） |
| `Shift + Win + ← / →` | 将当前窗口直接移至左/右相邻显示器（屏幕工作区），无相邻屏时循环切换 |
| `Win + ↑` / `Win + W` | 将当前窗口挂起至右上角 / 切换聚焦至挂起小窗 |
| `Win + S` | 快速切换到智体聊天界面 |
| `Win + D` | 显示轻拟物桌面 / 还原外部窗口 |
| `Win + E` | 呼出 / 隐藏独立羊皮纸文件浏览器牌堆 |
| `Win` | 打开启动台应用面板 |
| `Alt + Space` | 打开 Spotlight 搜索（`Ctrl + Enter` 向搜索路由提问） |
| `Alt + A` / `Alt + E` | 呼出智体浮层 / 切换桌面编辑模式 |
| `Ctrl + Tab` | 在最近会话间快速切换 |
| `Ctrl + L` | 聊天界面快速聚焦到输入框 |
| `Shift + Tab` | 聊天输入框内快速循环切换智能体模式 / 审批策略 |
| `Ctrl + Alt + Shift + Esc` | 硬件级紧急逃生舱（冻结沙箱并退回原生桌面） |

## 快速开始

环境要求：**Windows 11**、**Node.js >= 22**、**pnpm**，以及 **MinGW-w64 `gcc`** 或 **MSVC**（Visual Studio C++ Build Tools，用于编译 `out/native/sa-key-hook.exe`）。

```bash
pnpm install
pnpm dev        # 构建共享运行时、编译原生钩子并启动 Electron
pnpm build      # 完整生产构建
pnpm typecheck  # 类型检查（node & web）
pnpm test       # 运行 Vitest 测试
```

> 若修改了 `packages/host-kernel/native/key-hook.c`，请先退出正在运行的 `superagent` 实例再构建，避免 `sa-key-hook.exe` 被占用。

## 架构文档、目录与发版

架构与模块文档总入口：[`docs/README.md`](./docs/README.md)（含目录结构、模块依赖图、运行时拓扑与 9 篇模块参考文档）

专题设计文档索引（18 篇专题）：[`docs/设计方案.md`](./docs/设计方案.md)

```text
superagent/
├── docs/                # 架构与模块文档（README.md、modules/）、专题设计（01~18）与海报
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
