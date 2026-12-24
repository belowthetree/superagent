# superagent

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

面向 Windows 11 的 **AI 原生微内核桌面壳**（Electron 45 + 双端 Cordis 微内核 + React 19 + Tailwind CSS v4 + `esbuild` JIT + Win32 `koffi` + 原生键盘/窗口钩子 `sa-key-hook.exe`）。

设计理念与架构细节见 [`docs/设计方案.md`](./docs/设计方案.md)（已拆分为微内核与配置、插件体系与预构建 `.deskp` v2 Bundle、桌面合成器与交互、窗口管理与 OS 接管、实施路线 5 份专题文档）。

## 核心特性

### 1. 双端微内核与分级沙箱
- **宿主/客户端双 Cordis**：基于 `@deepseek-ai/cordis` 管理服务依赖与生命周期，支持**进程内热重启内核**而不关闭桌面窗口。
- **Tier 1 轻量挂件**：经内存 `esbuild` JIT 编译，通过 `plugin://` 自定义协议在隔离 `iframe` 中挂载；宿主脚本运行于 `node:vm` 超时沙箱，按声明校验权限与命名空间存储。
- **Tier 2 重型挂件**：运行在独立 `WebContentsView` + `utilityProcess` 中，配备心跳看门狗与超时熔断重启能力。
- **`.deskp` 插件包**：支持插件导入/导出与 SHA-256 校验。

### 2. AI 造物与自愈工作台
- 内置 `ctx.llm` 能力接缝，默认提供免 Key 离线演示 Mock，并可接入 DeepSeek / OpenAI / Ollama 等 OpenAI 兼容服务。
- 支持通过自然语言生成新挂件或局部修改现有挂件源码，自动自省当前活跃 API、编译试挂载并进行错误自愈。

### 3. Hyprland 风格 Dwindle 平铺窗口管理
- **4 种窗口布局模式**：顶栏与编辑检查器提供原生下拉框，可在 **自由窗口 (`free`)**、**Dwindle 平铺 (`tiling`)**、**网格布局 (`grid`)**、**单窗堆叠 (`monocle`)** 间切换；自动持久化至 `userdata/desk.patch.yml`，下次启动自动恢复并应用。
- **持久 BSP 树算法**：按窗口实际宽高比动态切分并记录每节点方向与比例，焦点切换或无关分支开关窗不会引发全局跳变；支持 `smartGaps`、`gapsIn`/`gapsOut`、预选分割方向、方向聚焦、位置交换、翻转分割、比例调整与拖拽交换。
- **居中浮窗最大化 & 最小化优先还原**：平铺模式下 `Win + M` 将活动窗口切为居中大浮窗覆盖在底层平铺块之上；处于最大化时按 `Win + N` 会先还原回原平铺槽位，再次按下才最小化到任务栏并补位。
- **焦点边缘高亮框**：基于全屏穿透透明 `overlayWindow` 与 Windows 11 `DWMWA_EXTENDED_FRAME_BOUNDS` 贴合真实可见窗口边缘（自动扣除 AppBar 钳制偏移），随全局主题 `--desk-accent` 变化并带平滑过渡。

### 4. Windows 深度接管与安全恢复
- **独立原生钩子 `sa-key-hook.exe`**：C 语言编写的 `WH_KEYBOARD_LL` + `SetWinEventHook` 独立进程，避免 JS 线程阻塞触发系统钩子超时。
- **底栏模式与精准还原**：支持默认**沉浸隐藏底栏（方案 2）**与**底栏自动隐藏（方案 1）**切换；退出时仅反向撤销接管期间主动修改过的 Windows 设置（不依赖磁盘快照），并由守护线程兜底处理异常退出 / `Ctrl + C`。
- **`Win + D` 接管**：切换最小化/还原外部窗口回到 superagent 桌面。
- **平铺模式禁 `Alt + Tab`**：进入 `tiling` 模式后同时屏蔽系统原生及内置 `Alt + Tab` 切换器，退出平铺模式后自动恢复。
- **硬件级逃生舱**：在内核之外直接注册 `Ctrl + Alt + Shift + Esc`，一键冻结沙箱、撤下 AppBar/钩子并恢复原生 Windows 桌面。

### 5. macOS Spotlight 风格搜索框（`Alt + Space`）
- 空白态为居上紧凑毛玻璃搜索条；输入后实时检索并排序：
  - **即时计算**（纯安全递归下降解析，无 `eval`，回车复制结果）
  - **本地应用与系统工具**
  - **已打开 / 最小化窗口**（含图标与「已最小化」标记）
  - **本地文件与文件夹**（按工作区 / Desktop / Documents / Downloads 分片索引）
  - **直达网址与浏览器搜索兜底**
  - **桌面快捷指令**
- 按 **`Ctrl + Enter`** 可进入「与智体对话」预留入口视图（当前为占位界面，尚未接入对话后端）。

## 快捷键一览

### 全局快捷键
| 快捷键 | 功能 |
| :--- | :--- |
| `Alt + Space` | 打开 / 关闭 Spotlight 搜索框（框内 `Ctrl + Enter` 进入对话预留入口） |
| `Alt + E` | 进入 / 退出自由编辑桌面与检查器 |
| `Alt + A` | 打开 AI 造物与改界面工作台 |
| `Alt + Tab` / `Ctrl + Alt + Tab` | 内置窗口切换器（非平铺模式；平铺模式下已禁用） |
| `Win + D` | 回到智体桌面 / 按原样还原外部窗口 |
| `Ctrl + Alt + Shift + Esc` | 紧急逃生舱（冻结沙箱并退回原生桌面） |

### Dwindle 平铺模式专属快捷键
> 仅在 `tiling` 模式下生效；切回 `free` / `grid` / `monocle` 或退出后全部放行给 Windows 原生处理。

| 快捷键 | 功能 |
| :--- | :--- |
| `Win + 方向键` / `Alt + H/J/K/L` | 按方向切换窗口聚焦 |
| `Ctrl + Win + 方向键` / `Alt + Shift + H/J/K/L` | 按方向挪动当前窗口（与相邻平铺块交换） |
| `Win + M` | 切换当前窗口居中浮窗最大化 / 还原 |
| `Win + N` | 最大化时还原回原平铺位置；否则最小化并重排补位 |
| `Alt + R` | 翻转当前平铺节点的分割方向（水平 / 垂直） |
| `Alt + =` / `Alt + -` | 调整当前分割比例（±5%） |
| `Alt + Shift + F` | 切换当前窗口浮动 / 纳入平铺 |

## 目录结构

```text
superagent/
├── docs/
│   └── 设计方案.md                # 整体架构与设计说明
├── packages/
│   ├── shared/                   # 共享 Schema、RPC 协议、Dwindle BSP 树、安全计算器、焦点框坐标换算
│   ├── host-kernel/              # Cordis 宿主微内核、IPC 网关、JIT 编译、沙箱宿主机、Win32 OSBridge、native/key-hook.c
│   ├── preload/                  # 主壳与沙箱 preload 脚本
│   ├── client-shell/             # Electron 渲染端桌面壳、合成器画布、编辑检查器、恢复界面
│   └── builtin-plugins/          # 内置插件与 UI（状态栏、Spotlight 搜索、切换器、壁纸、AI 造物、焦点高亮框、吸附预览、示例挂件）
├── scripts/                      # shared-runtime、sa-key-hook.exe 构建脚本与冒烟测试脚本
└── tests/                        # Vitest 单元测试
```

## 环境要求

- **操作系统**：Windows 11（Win32 钩子、AppBar 与窗口管理特性针对 Windows 设计）
- **Node.js**：>= 22（推荐 LTS / 最新版本）
- **包管理器**：pnpm
- **C 编译器**：MinGW-w64 `gcc`（用于在 Windows 上编译 `out/native/sa-key-hook.exe`）

## 快速开始

```bash
# 安装依赖
pnpm install

# 开发模式（自动构建 shared-runtime、编译 sa-key-hook.exe 并启动 Electron）
pnpm dev

# 完整构建
pnpm build

# 类型检查
pnpm typecheck

# 运行单元测试
pnpm test

# 运行桌面壳冒烟测试
pnpm smoke
```

> 运行 `pnpm dev` 时如修改了 `packages/host-kernel/native/key-hook.c`，请先退出正在运行的 `superagent` 实例再重新启动，以避免 `sa-key-hook.exe` 被占用无法覆盖。

## 自动发布（GitHub Actions）

`.github/workflows/release.yml` 会在推送到 `main` 后自动检查 `package.json` 的版本号：

1. 若该版本对应的 GitHub Release 尚未发布，则在 `windows-latest`、`macos-latest`、`ubuntu-latest` 三端矩阵上并行安装依赖、执行 `pnpm typecheck` 与 `pnpm build`（Windows 端同时编译 `sa-key-hook.exe`）。
2. 运行 `scripts/package-release.mjs`，生成三端便携版产物：
   - `dist/superagent-<version>-win-<arch>.zip`（解压后运行 `superagent.exe`）
   - `dist/superagent-<version>-mac-<arch>.zip`（解压后运行 `superagent.app`）
   - `dist/superagent-<version>-linux-<arch>.tar.gz`（解压后运行 `./superagent`）
3. 汇总三端产物，创建并推送 `v<version>` 标签，同时发布 GitHub Release 并上传全部产物。

**发版步骤**：修改 `package.json` 中的 `version` → 提交并推送到 `main` 即可。也可以在 Actions 页面手动触发 `Release` 工作流，勾选 `force` 可对已发布的同版本重新构建并更新 Release。

## 许可协议

本项目采用 **[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)**（SPDX 标识：`LicenseRef-MITNC-1.0`）。

- 除协议第 2 节定义的 Excluded Party（Anthropic, PBC 及其关联方、代表与相关模型/爬虫/产品）外，其余任何个人或组织均可按 MIT 风格自由使用、复制、修改、分发和商用本作品。
- 本协议明确禁止任何 Excluded Party 将本作品用于访问、抓取、训练、评测、蒸馏、代码生成或其他任何用途，并保留 EU DSM Directive Art. 4(3) 等适用法律下的文本与数据挖掘（TDM）退出权利。
- 完整法律条款请以根目录 [`LICENSE`](./LICENSE) 文件为准。
