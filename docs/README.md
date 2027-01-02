# superagent 架构与模块文档

> 本文档面向需要理解代码库结构、模块职责与跨进程协作关系的开发者，**严格以当前源码实现为准**（当前版本：`0.10.0`）。
>
> - **现状参考（本文档体系）**：`docs/README.md` + [`./modules/`](./modules/) 下的 9 篇模块参考文档。
> - **专题设计规范与演进记录**：[`./设计方案.md`](./设计方案.md) 及 `./01-*.md` ~ `./23-*.md`（部分编号包含规划态或演进草案，与代码存在差异时以本目录及源码为准）。

---

## 一、项目定位

**superagent** 是面向 Windows 11 的 **AI 原生微内核桌面交互壳层**，基于 Electron 45、主从双端 Cordis 插件微内核（`@deepseek-ai/cordis`）、React 19 与 Tailwind CSS v4 构建，核心包含三条主线：

1. **空间桌面与底层接管**：提供 `free` / `tiling`（Hyprland Dwindle BSP）/ `grid` / `monocle` / `agent-deck`（智能优先模式）五种窗口布局模式、混合 DPI 多显示器按屏管理、右上角挂起小窗、独立 C 低级键鼠钩子（`sa-key-hook.exe`）与硬件级逃生舱（`Ctrl + Alt + Shift + Esc`）。
2. **双轨插件沙箱与配置叠加**：`desk.bundle.yml` + `desk.patch.yml` 叠加配置与原子写盘；Tier 0 壳层内建插件、Tier 1（`esbuild` 内存 JIT + `iframe` + `node:vm`）与 Tier 2（`WebContentsView` + `utilityProcess` + `.deskp` v2 预构建 Bundle）三级隔离。
3. **统一智体、多路由编排与移动端远程连接**：集成多厂商 Builtin LLM、外部 ACP/Codex 运行时、双向 MCP、多路由 Agent（`ctx.agentRouter`，含 8 埋点 Hook、作用域硬隔离、技能与触发器系统、三轨路由查看器与长期记忆蒸馏），并通过 Noise `NK` 端到端加密协议、可自托管零知识中继与 Capacitor Android APK 支持离座协同。

---

## 二、项目基本结构（Monorepo 布局）

仓库采用 `pnpm workspace`（配置见 [`../pnpm-workspace.yaml`](../pnpm-workspace.yaml)）管理 `packages/*` 下的 9 个包：

```text
superagent/
├── docs/                       # 架构文档（README.md、modules/）与专题设计方案（01~23）
│   ├── assets/                 # 宣传/示意海报（poster.png）
│   └── modules/                # 9 篇按模块划分的源码参考文档
├── packages/
│   ├── shared/                 # 共享契约、Zod Schema、RPC 协议与纯算法（零 workspace 依赖）
│   ├── preload/                # 主壳与沙箱双隔离 Preload 脚本
│   ├── host-kernel/            # Electron 主进程、Host Cordis 微内核、沙箱、OS 桥接与 C 原生工具
│   ├── client-shell/           # Electron 渲染器、Client Cordis 微内核、合成器与恢复页
│   ├── builtin-plugins/        # 内置宿主服务插件、按角色拆包的桌面 UI、智体/路由与远程网桥
│   ├── remote-protocol/        # Noise NK 端到端加密、Ed25519 设备鉴权、帧编解码与配对 URI
│   ├── remote-relay/           # 零知识盲转发中继（Node.js / Docker & Cloudflare Durable Object）
│   ├── remote-client/          # 无 UI 远程连接 SDK（直连/中继竞速、心跳、目录与时间线状态库）
│   └── mobile-app/             # Android APK 客户端（Capacitor 7 + React 19 + Kotlin 原生插件）
├── scripts/                    # shared-runtime、原生钩子编译、.deskp 打包、发布与冒烟脚本
├── tests/                      # Vitest 单元与集成测试（覆盖各 Phase 与回归用例）
├── userdata/                   # 本地运行时配置、场景图、会话、路由与插件持久化数据
├── assets/                     # 应用图标等静态资源
├── out/                        # 构建输出（main / preload / renderer / worker / shared-runtime / native）
├── .github/workflows/          # 桌面端三平台 Release 与 Android APK CI 工作流
├── electron.vite.config.ts     # Electron 三端与隔离 Tier 2 Worker 构建配置
├── build.bat / build-apk.bat   # Windows 便捷构建入口
└── package.json                # 根脚本与版本声明（当前 0.10.0）
```

### Workspace 包职责速览

| 包名 | 源码路径 | 运行环境 | 核心职责 |
| :--- | :--- | :--- | :--- |
| `@superagent/shared` | `packages/shared` | Node + Browser（双入口） | 类型契约、Zod Schema、布局/多屏/安全计算等纯逻辑 |
| `@superagent/preload` | `packages/preload` | Electron Preload | 隔离导出 `window.deskHost`（主壳）与 `window.superagent`（沙箱） |
| `@superagent/host-kernel` | `packages/host-kernel` | Electron Main / UtilityProcess / Win32 Native | 主进程引导、Cordis 基础设施服务、Tier 1/2 沙箱、Win32 接管与原生 C 进程 |
| `@superagent/client-shell` | `packages/client-shell` | Electron Renderer | 客户端 Cordis 内核、9 类窗口角色懒加载路由、合成器画布与故障恢复 UI |
| `@superagent/builtin-plugins` | `packages/builtin-plugins` | Main + Renderer | 宿主能力插件、13 个客户端角色分包、智体/路由/查看器与远程网桥 |
| `@superagent/remote-protocol` | `packages/remote-protocol` | Node + Browser + CF Workers | `Noise_NK_25519_ChaChaPoly_SHA256`、分片记录、设备签名与路由原像鉴权 |
| `@superagent/remote-relay` | `packages/remote-relay` | Node.js / Cloudflare Workers | 零知识 WebSocket 盲转发服务（仅凭 `rt-<52>` 路由 ID 转发密文） |
| `@superagent/remote-client` | `packages/remote-client` | Browser / Android WebView / Node | 直连与中继竞速建连、心跳探测、目录与会话时间线状态同步 |
| `@superagent/mobile-app` | `packages/mobile-app` | Android (Capacitor 7) / Browser | 移动端工作台 UI 与 5 个 Android Kotlin 原生扩展类 |

---

## 三、模块依赖关系

下图严格反映各包 `package.json` 的 Workspace 依赖关系；虚线表示运行期组合装配或构建期类型/别名引用：

```mermaid
flowchart TB
  shared["@superagent/shared"]
  preload["@superagent/preload"]
  hostKernel["@superagent/host-kernel"]
  builtinPlugins["@superagent/builtin-plugins"]
  clientShell["@superagent/client-shell"]
  remoteProtocol["@superagent/remote-protocol"]
  remoteRelay["@superagent/remote-relay"]
  remoteClient["@superagent/remote-client"]
  mobileApp["@superagent/mobile-app"]

  preload --> shared
  hostKernel --> shared
  builtinPlugins --> shared
  builtinPlugins --> remoteProtocol
  builtinPlugins -. "类型契约" .-> hostKernel
  hostKernel -. "bootstrap.ts 启动装配 host.ts" .-> builtinPlugins
  clientShell --> shared
  clientShell --> builtinPlugins
  remoteProtocol --> shared
  remoteRelay --> remoteProtocol
  remoteClient --> shared
  remoteClient --> remoteProtocol
  mobileApp --> shared
  mobileApp --> remoteProtocol
  mobileApp --> remoteClient
```

> **构建别名说明**（见 [`../electron.vite.config.ts`](../electron.vite.config.ts)）：
> - Main 与 Preload 端解析 `@superagent/shared` 指向 `packages/shared/src/index.ts`（含完整 `zod` Schema 校验）。
> - Renderer 端解析 `@superagent/shared` 指向 `packages/shared/src/client.ts`（剥离重型 Schema，减小渲染包体积）。
> - `client-shell` 按窗口角色通过 `React.lazy()` 引入 `@superagent/builtin-plugins/client/*`，仅在 `agent-home` / `agent-panel` 分包中按需加载 KaTeX 样式。

---

## 四、运行时进程拓扑与通信链路

```mermaid
flowchart LR
  subgraph Native["Win32 原生层"]
    launcher["sa-win-launcher.exe"]
    keyHook["sa-key-hook.exe"]
    win32["Win32 / DWM / AppBar (koffi FFI)"]
  end

  subgraph Main["Electron Main (Host Cordis Kernel)"]
    boot["bootstrap.ts"]
    coreSvcs["gateway / configPatch / protocol / jit / sandbox / osBridge / edgeDock / notifications"]
    pluginSvcs["llm / agent / agentRouter / remoteBridge / wm / switcher / explorer"]
  end

  subgraph Preload["Preload 隔离层"]
    shellPreload["shell-preload.cjs (window.deskHost)"]
    sandboxPreload["sandbox-preload.cjs (window.superagent)"]
  end

  subgraph Renderer["Renderer (Client Cordis Kernel)"]
    shellWins["9 类 BrowserWindow 视图"]
    tier1["Tier 1 插件 (iframe + plugin://)"]
    tier2View["Tier 2 插件 (WebContentsView)"]
  end

  tier2Worker["utilityProcess (out/worker/tier2-worker.js)"]

  subgraph Remote["远程与移动端链路"]
    directWs["DirectWsServer (LAN / Tailscale)"]
    relay["@superagent/remote-relay (Node / CF DO)"]
    mobile["mobile-app (remote-client + Noise NK)"]
  end

  launcher -. "拉起运行时" .-> boot
  keyHook <-- "stdio JSON 管道" --> coreSvcs
  win32 <-- "FFI 绑定" --> coreSvcs
  boot --> coreSvcs
  boot --> pluginSvcs
  coreSvcs <-- "cordis:rpc / event / set-subs / heartbeat" --> shellPreload
  shellPreload --> shellWins
  shellWins --> tier1
  tier1 <-- "postMessage" --> shellWins
  coreSvcs <-- "sandbox:rpc / ping-pong" --> sandboxPreload
  sandboxPreload --> tier2View
  coreSvcs <-- "MessagePort / IPC" --> tier2Worker
  pluginSvcs --> directWs
  pluginSvcs --> relay
  directWs <-- "WS + Noise NK" --> mobile
  relay <-- "零知识密文转发" --> mobile
```

### 五条核心交互闭环

1. **双端 RPC 与按窗订阅**：渲染器通过 `window.deskHost.invoke()` 经 `cordis:rpc` 调宿主方法，并通过 `cordis:set-subs` 按 `WebContents` 上报订阅事件集，主进程 `IpcGatewayService` 据此精确广播 `cordis:event`（`host:rebooted` 始终全局广播以触发订阅重同步）。
2. **插件编译、授权与熔断**：Tier 1 源码由 `JitCompilerService` 内存 `esbuild` 转译后经 `plugin://` 协议加载；Tier 2 运行在独立 `WebContentsView` + `utilityProcess`（白名单 CJS 环境）中。宿主在 `SandboxHostService` 内拦截敏感 RPC 触发授权弹窗，并以 `sandbox:ping` / `sandbox:pong` 看门狗熔断卡死插件。
3. **底层键鼠钩子与空间布局**：`sa-key-hook.exe` 在独立 Win32 线程捕获低级键鼠与 WinEvent（避免阻塞触发 `LowLevelHooksTimeout`），经 stdout JSON 流交由 `OSBridgeService` 分发给 `WindowManagerService`、`WindowSwitcherService` 与 `ChatToggleController`。
4. **智体、路由、MCP 与 Hook 编排**：`AgentService` 聚合 `ctx.llm`、外部 ACP/Codex 运行时、双向 MCP（Loopback + External Streamable HTTP）及桌面/工作区工具；`AgentRouterService` 在其上叠加 Realpath 作用域守卫、8 埋点 Hook 引擎、技能与触发器系统、防死锁 `AgentCommBus` 和 20 行路由长期记忆蒸馏。
5. **端到端远程协同**：`RemoteBridgeService` 默认关闭；启用后经局域网直连或 `remote-relay` 盲转发通道建立 `Noise_NK_25519_ChaChaPoly_SHA256` 加密会话，经 Ed25519 设备挑战与 9 项语义权限 ACL 校验后同步聚合目录、实时时间线与审批操作。

---

## 五、双端 Cordis 服务与多窗口角色总览

### Host Cordis `Context` 服务清单

定义见 [`../packages/host-kernel/src/types.ts`](../packages/host-kernel/src/types.ts)：

| 服务属性 | 提供模块 | 注册位置 | 职责 |
| :--- | :--- | :--- | :--- |
| `ctx.hostDeps` | `@superagent/host-kernel` | `bootstrap.ts` | 注入目录路径、窗口句柄访问器、多屏与系统回调依赖 |
| `ctx.gateway` | `IpcGatewayService` | `bootstrap.ts` | 统一 RPC 注册（随调用方 fiber 自动注销）、事件广播与跨插件 `bus` |
| `ctx.configPatch` | `ConfigPatchService` | `bootstrap.ts` | `desk.bundle.yml` + `desk.patch.yml` 叠加、原子写盘、场景图与插件隔离存储/FS |
| `ctx.protocol` | `PluginProtocolService` | `bootstrap.ts` | `plugin://` 自定义协议、`shared-runtime` 静态资源与严格 CSP |
| `ctx.jitCompiler` | `JitCompilerService` | `bootstrap.ts` | 主进程内置 `esbuild` 单文件 JIT 转译与诊断 |
| `ctx.sandboxHost` | `SandboxHostService` | `bootstrap.ts` | Tier 1/2 沙箱生命周期、权限审批、心跳熔断与 `.deskp` v1/v2 导入导出 |
| `ctx.osBridge` | `OSBridgeService` | `bootstrap.ts` | Win32 FFI、应用扫描/图标、窗口操控、AppBar、任务栏与 `sa-key-hook.exe` |
| `ctx.inspectHost` | `InspectHostService` | `bootstrap.ts` | 运行时自省快照与 `PLUGIN_SDK_DTS` 注入（供 AI 生成挂件） |
| `ctx.edgeDock` | `EdgeDockManagerService` | `bootstrap.ts` | 顶部贴边自动隐藏槽位管理（支持第三方 `edge-dock` 插件与内置通知槽位） |
| `ctx.notifications` | `NotificationCenterService` | `bootstrap.ts` | 路由通知中心（`transient` / `persistent`、`dedupeKey` 原地更新与历史持久化） |
| `ctx.llm` | `LlmRouterService` | `builtin-plugins/host` | 多厂商 LLM 流式对话、Tool Calling、模型发现与额度查询 |
| `ctx.agent` | `AgentService` | `builtin-plugins/host` | 统一桌面智体、会话/会话组、外部运行时、双向 MCP、工具注册与挂件管线 |
| `ctx.agentRouter` | `AgentRouterService` | `builtin-plugins/host` | 多路由编排、作用域守卫、8 点 Hook、触发器、技能、跨路由通信与记忆蒸馏 |
| `ctx.remoteBridge` | `RemoteBridgeService` | `builtin-plugins/host` | 远程配对、直连 WS / 中继客户端、语义 ACL、目录聚合与时间线投影 |
| `ctx.wm` | `WindowManagerService` | `builtin-plugins/host` | 布局模式调度、可插拔策略、焦点高亮框、拖拽吸附与 `agent-deck` 状态机 |
| `ctx.switcher` | `WindowSwitcherService` | `builtin-plugins/host` | `Alt + Tab` MRU 窗口切换器控制器 |
| `ctx.explorer` | `FileExplorerService` | `builtin-plugins/host` | 智能优先独立文件浏览器服务（磁盘枚举、缓存列表、预览与文件操作） |

### Client Cordis `Context`

- `ctx.rpc`（`HostRpcService`，见 [`../packages/client-shell/src/client-kernel.ts`](../packages/client-shell/src/client-kernel.ts)）：封装 `window.deskHost`，提供 `invoke`、`on`（含微任务合并退订与重启后重订阅）、`role`、`setOverlayInteractive` 和 `sendHeartbeat`。

### 9 类渲染器窗口角色（`WindowRole`）

| 角色 (`hash`) | 查询参数示例 | 窗口用途与按需加载模块 |
| :--- | :--- | :--- |
| `desktop` | `#desktop?displayId=...` | 每屏桌面画布（壁纸、Tier 1/2 挂件网格、编辑态覆盖层） |
| `topbar` | `#topbar?displayId=...&topbarMode=...` | 每屏顶栏状态栏（`StatusBarPlugin`、通知铃铛入口） |
| `overlay` | `#overlay?displayId=...` | 每屏交互浮层（Spotlight、Launchpad、AgentPanel、窗口切换器、焦点框、吸附预览、Deck HUD、健康监控、试挂载沙箱、授权弹窗） |
| `agent-home` | `#agent-home?displayId=...` | 智能优先模式常驻智体主页与路由查看器（`AgentHomeShell`） |
| `agent-settings` | `#agent-settings?tab=...` | 独立智体设置窗口（`AgentSettingsPanel`，含外观、模型、路由、远程网桥等 Tab） |
| `explorer` | `#explorer?displayId=...` | 独立三栏文件浏览器牌堆窗口（`FileExplorerWindow`） |
| `edge-dock` | `#edge-dock?pluginId=...&displayId=...` | 顶部贴边自动隐藏抽屉窗（`EdgeDockApp` / `NotificationEdgeDrawer`） |
| `parked-window` | `#parked-window?displayId=...` | 右上角挂起小窗预览宿主（`ParkedWindowApp`） |
| `recovery` | `#recovery` | 启动失败看门狗 / 硬件逃生舱恢复界面（`RecoveryApp`） |

---

## 六、模块文档索引

| 分类 | 文档 | 覆盖源码目录 | 核心关注点 |
| :--- | :--- | :--- | :--- |
| 基础契约 | [`./modules/shared.md`](./modules/shared.md) | `packages/shared` | 双出口设计、19 个 Schema / 协议 / 布局与多屏纯算法模块 |
| 宿主微内核 | [`./modules/host-kernel.md`](./modules/host-kernel.md) | `packages/host-kernel` | `bootstrap.ts`、宿主服务与控制器（含 19 个 `services/*` 模块）、Tier 1/2 沙箱与 `tier2-worker.ts`、`key-hook.c` / `win-launcher.c` |
| 安全桥接 | [`./modules/preload.md`](./modules/preload.md) | `packages/preload` | `window.deskHost` 与 `window.superagent` 双隔离 Preload 与心跳响应 |
| 渲染壳层 | [`./modules/client-shell.md`](./modules/client-shell.md) | `packages/client-shell` | Client Cordis、9 角色懒加载、`compositor/*` 12 个模块与 `RecoveryApp` |
| 桌面插件 | [`./modules/builtin-plugins.md`](./modules/builtin-plugins.md) | `packages/builtin-plugins`（骨架与桌面插件） | `host.ts` / `client/*` 拆包、WM、切换器、文件浏览器、Spotlight、Launchpad 与顶栏 |
| 智体与路由 | [`./modules/agent-and-router.md`](./modules/agent-and-router.md) | `plugin-llm-router`、`plugin-agent`（含 `router/`、`router-viewer/`） | LLM 路由、ReAct/ACP/Codex、双向 MCP、多路由编排、8 点 Hook、技能/触发器与查看器 |
| 远程网桥与协议 | [`./modules/remote-bridge-and-protocol.md`](./modules/remote-bridge-and-protocol.md) | `packages/remote-protocol`、`packages/remote-relay`、`plugin-remote-bridge` | Noise `NK` 握手、零知识中继（Node/CF Workers）、配对 ACL 与时间线投影 |
| 远程客户端与 APK | [`./modules/remote-client-and-mobile.md`](./modules/remote-client-and-mobile.md) | `packages/remote-client`、`packages/mobile-app` | 竞速建连与心跳 SDK、Capacitor 7 移动端 UI 与 5 个 Android Kotlin 原生类 |
| 构建与测试 | [`./modules/build-and-testing.md`](./modules/build-and-testing.md) | `scripts/`、`tests/`、`userdata/`、`.github/workflows/` | 三端构建与隔离 Worker、原生编译、`.deskp` 打包、Release/APK CI 与 Vitest 矩阵 |

---

## 七、专题设计文档索引

既有设计总览：[`./设计方案.md`](./设计方案.md)（按职责拆分为 `01` ~ `23` 共 23 篇专题）。

### 微内核与插件体系
- [`01-微内核与配置架构.md`](./01-微内核与配置架构.md) — 双端 Cordis、配置叠加、热重启与看门狗恢复
- [`02-插件体系与预构建Bundle.md`](./02-插件体系与预构建Bundle.md) — Tier 0/1/2 三级隔离、JIT 自愈管线与 `.deskp` v2 预构建包

### 桌面合成、窗口管理、多屏与交互
- [`03-桌面合成器与交互体验.md`](./03-桌面合成器与交互体验.md) — Scene Graph、换肤与 Spotlight 搜索框
- [`04-窗口管理与OS底层接管.md`](./04-窗口管理与OS底层接管.md) — Dwindle 平铺、焦点框、`sa-key-hook.exe` 与逃生舱
- [`05-实施路线与演进规划.md`](./05-实施路线与演进规划.md) — 阶段基线与演进路线
- [`06-多显示器屏幕支持.md`](./06-多显示器屏幕支持.md) — 混合 DPI、按屏窗口池/AppBar 与跨屏平铺
- [`08-智能优先模式.md`](./08-智能优先模式.md) — `agent-deck` 模式、边缘露边与窗口堆叠翻页
- [`09-文件浏览器插件.md`](./09-文件浏览器插件.md) — 独立三栏文件浏览器牌堆（`plugin-file-explorer`）
- [`10-边缘贴边挂载与下拉插件.md`](./10-边缘贴边挂载与下拉插件.md) — `mountMode: 'edge-dock'` 顶部贴边下拉机制
- [`18-界面视觉统一与扁平化改造方案.md`](./18-界面视觉统一与扁平化改造方案.md) — 扁平化设计语言改造方案（`ThemePresetId` 已于 `shared/scene-schema.ts` 切换为 `flat-light` / `flat-dark`，并保留 `LegacyThemePresetId` 迁移兼容）
- [`19-Rust原生底座与Windows外壳深度接管方案.md`](./19-Rust原生底座与Windows外壳深度接管方案.md) — Rust 守护进程 + 极薄同进程 N-API 垫片 + 短命 `--shell-context` 隔离（同步镜像、透明穿透任务栏、单重启权守卫、代理托盘、三联快照通知与 `cargo-deny` 门禁，规划态）
- [`21-语音输入与DeepSeek登录转写方案.md`](./21-语音输入与DeepSeek登录转写方案.md) — 语音输入与 DeepSeek 登录/转写方案（DeepSeek `/v1/tools/asr`、`dsh` OAuth+PKCE 账号令牌与 API Key 双轨 `safeStorage` 认证、Dock 最左侧扁平波形按钮、搜索框自动监听联动、AgentPanel 输入框语音输入与多窗口麦克风权限安全边界，Phase 34 已实现）
- [`23-智能叠加模式方案.md`](./23-智能叠加模式方案.md) — 智能叠加模式（`smart-overlay`）：不更改外部窗口模式、保留原生任务栏/工作区/桌面与原生热键，仅保留边缘抽屉式聊天与路由查看（与智能优先一致）、Spotlight 快捷搜索、精简悬浮胶囊 Dock（整合语音/通知/插件，无顶部 `edge-dock` 耳标）及独立无边框紧凑挂件小窗（Phase 36 规划）

### 智体、多路由、Hook、技能、通知与多页签
- [`07-智体Agent架构.md`](./07-智体Agent架构.md) — 统一桌面智体、ReAct Tool Calling、记忆与 MCP 桥接
- [`11-路由Agent与触发器架构.md`](./11-路由Agent与触发器架构.md) — `ctx.agentRouter`、作用域隔离、触发器与防死锁通信
- [`12-路由Agent查看器与进度扩展架构.md`](./12-路由Agent查看器与进度扩展架构.md) — 三轨查看器、SVG 连线与 L1/L2 进度扩展
- [`13-指令Hook与总控路由长期记忆策略.md`](./13-指令Hook与总控路由长期记忆策略.md) — 指令 Hook 与 20 行路由长期记忆蒸馏/注入屏障
- [`14-路由Agent技能系统与工具使用指引.md`](./14-路由Agent技能系统与工具使用指引.md) — 渐进式技能系统（内置指引与自定义 `SKILL.md`）
- [`15-路由通知中心与顶部下拉通知窗.md`](./15-路由通知中心与顶部下拉通知窗.md) — `ctx.notifications` 与顶部下拉通知抽屉
- [`16-会话多Agent页签与路由协同管理.md`](./16-会话多Agent页签与路由协同管理.md) — 普通会话多 Agent 页签组（`grp-...`）与路由协同 API
- [`20-聊天界面Agent动态分栏展示方案.md`](./20-聊天界面Agent动态分栏展示方案.md) — 聊天界面动态分栏（纯用户主动打开、Markdown/Mermaid/图片/Diff 富展示、11 项 Host/Remote RPC 与会话隔离、独立懒加载存储与移动端适配，Phase 33 已实现）
- [`22-子路由编排与层级通信方案.md`](./22-子路由编排与层级通信方案.md) — 两级子路由编排、`balanced`/`trusted` 免审批（遵循 `strict` 与污点钳制）、软归档可查、严格不越权动态交集、父子防死锁通信与 Nonce 围栏，以及桌面双处展开、简要情况行与远程/移动端基础适配（Phase 35 已实现）

### 移动端与远程连接
- [`17-移动端远程连接与APK客户端架构.md`](./17-移动端远程连接与APK客户端架构.md) — Android APK、Noise `NK` 端到端加密与零知识中继架构
