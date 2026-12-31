# `packages/host-kernel` 模块参考

[← 返回架构总览](../README.md)

## 一、模块定位与依赖

`@superagent/host-kernel`（源码目录：`packages/host-kernel`）是 **Electron 主进程宿主微内核**，负责应用生命周期引导、双端 Cordis 服务注册、多显示器窗口池调度、Tier 1/2 插件编译与沙箱隔离、Win32 底层窗口/AppBar/任务栏接管、边缘下拉槽位、通知中心与原生 C 辅助进程管理。

- **Workspace 依赖**：`@superagent/shared`。
- **关键外部依赖**：`@deepseek-ai/cordis`、`esbuild`（Tier 1 内存 JIT）、`koffi`（Win32 FFI）、`yaml`。
- **运行期组合装配**：`src/bootstrap.ts` 在 `bootHostKernel()` 中创建核心基础设施服务后，动态调用 `@superagent/builtin-plugins/host` 的 `registerBuiltinHostPlugins(ctx)` 装配 `llm`、`agent`、`agentRouter`、`remoteBridge`、`wm`、`switcher`、`explorer` 及官方内置示例挂件。

---

## 二、目录与文件结构

```text
packages/host-kernel/
├── package.json
├── native/
│   ├── key-hook.c                # 独立高优先级低级键鼠 + WinEvent C 钩子进程（sa-key-hook.exe）
│   ├── shell-context.c           # Windows 原生 Shell 剪贴板、属性与右键菜单辅助进程（sa-shell-context.exe）
│   ├── tray-bridge.c             # Windows 11 系统托盘枚举与原生左/右键桥接进程（sa-tray-bridge.exe）
│   └── win-launcher.c            # Windows 启动包装器（sa-win-launcher.exe）
└── src/
    ├── index.ts                  # 包导出入口（types + 全部 19 个 services/* 模块）
    ├── types.ts                  # Cordis Context / Events 模块扩充与全部服务契约接口
    ├── bootstrap.ts              # Electron 主进程入口、窗口池管理、热重启、看门狗与逃生舱
    ├── workers/
    │   └── tier2-worker.ts       # Tier 2 utilityProcess 独立打包的受控 CJS 执行宿主
    └── services/
        ├── ipc-gateway.ts        # IpcGatewayService：RPC 网关、按窗订阅与跨插件总线
        ├── config-patch.ts       # ConfigPatchService：bundle/patch 叠加、原子写盘与隔离存储
        ├── inspect-host.ts       # InspectHostService：运行时自省与 PLUGIN_SDK_DTS
        ├── asar-path.ts          # app.asar -> app.asar.unpacked 路径改写工具
        ├── protocol.ts           # PluginProtocolService：plugin:// 自定义协议与 CSP
        ├── jit-compiler.ts       # JitCompilerService：主进程内存 esbuild JIT 转译
        ├── bundle-security.ts    # .deskp v2 bundleJs / hostCjs 静态词法安全扫描
        ├── sandbox-host.ts       # SandboxHostService：Tier 1/2 生命周期、权限闸门与心跳熔断
        ├── os-win32-ffi.ts       # koffi Win32 / DWM / AppBar / 图标提取绑定与缓存
        ├── os-bridge.ts          # OSBridgeService：系统能力桥接与 sa-key-hook.exe 管道管理
        ├── display-registry.ts   # DisplayRegistry：Electron 与 Win32 混合 DPI 显示器拓扑对齐
        ├── window-layout-manager.ts  # WindowLayoutManager：5 种布局模式、可插拔策略与进程组
        ├── window-switcher.ts    # WindowSwitcherController：Alt+Tab MRU 纯状态机
        ├── parked-window-manager.ts  # ParkedWindowManager：右上角挂起小窗与 DWM 缩略图
        ├── dock-activity-tracker.ts  # DockActivityTracker：多屏活跃显示器追踪与空闲退避
        ├── chat-toggle-controller.ts # ChatToggleController：Win+S 切聊天与返回目标状态机
        ├── overlay-focus-controller.ts # OverlayFocusController：浮层开关前后跨表面焦点归还
        ├── edge-dock-manager.ts  # EdgeDockManagerService：顶部贴边自动隐藏槽位管理
        ├── external-edge-drawer-controller.ts # ExternalEdgeDrawerController：外部贴边抽屉识别与顶置 Z 序协调
        ├── system-tray-matcher.ts # matchAndNormalizeTrayItems：系统托盘图标匹配与归一化纯函数
        ├── notification-center.ts    # NotificationCenterService：路由通知中心与历史持久化
        └── explorer-preview.ts   # sa-preview:// 只读本地媒体预览注册表与 CSP
```

---

## 三、主进程引导与容错机制（`src/bootstrap.ts`）

`bootstrap.ts` 是 `package.json` `main` 入口（编译至 `out/main/bootstrap.js`）：

1. **特权协议预注册**：在 `app.whenReady()` 之前注册 `plugin://` 与只读媒体预览流 `sa-preview://`。
2. **多屏窗口池创建**：
   - `createShellForDisplay(display)` 为每块受管显示器创建 `DisplayShellBundle`，包含 `createDesktopWindow`（`#desktop`）、`createTopbarWindow`（`#topbar`）、`ensureOverlayWindow`（`#overlay`）与主屏 `ensureAgentHomeWindow`（`#agent-home`）。
   - 独立辅助窗口：`openExplorerDeck`（`#explorer`）、`openAgentSettingsWindow`（`#agent-settings`）、`openRecoveryWindow`（`#recovery`），以及系统托盘 `createTray()`。
   - 挂起小窗（`ParkedWindowManager`）与顶部贴边抽屉（`EdgeDockManagerService`）分别管理 `#parked-window` 与 `#edge-dock`。
3. **`bootHostKernel()` 初始化顺序**：
   - 构建 `HostRuntimeDeps`（`createHostDeps()`）并挂载至 `ctx.hostDeps`。
   - 依次实例化 `IpcGatewayService`、`ConfigPatchService`、`PluginProtocolService`、`JitCompilerService`、`SandboxHostService`、`OSBridgeService`、`InspectHostService`、`EdgeDockManagerService`、`NotificationCenterService`。
   - 注册 `os.setTaskbarMode` / `os.toggleTaskbarMode` 与 `shell.*` 系统级 RPC。
   - 调用 `await registerBuiltinHostPlugins(ctx)` 装配内置插件服务与示例挂件。
4. **看门狗与进程内热重启**：
   - `startHeartbeatWatchdog` / `handleWatchdogTimeout` 监听渲染器心跳，超时自动回滚最近一次 `desk.patch.yml` 并打开 `RecoveryApp`。
   - `shell.rebootHost` 支持进程内销毁并重建 Cordis 根上下文，完成后广播 `host:rebooted` 促使所有渲染器重报事件订阅。
5. **硬件逃生舱（`Ctrl + Alt + Shift + Esc`）**：
   - `activatePanicHatch()` 立即置 `panicActive = true`、暂停 `edgeDock` 与 `parkedWindowManager`、冻结沙箱、解除键鼠钩子并恢复原生 Windows 桌面与任务栏；支持通过 `exitPanicMode()`（`shell.exitPanicMode`）恢复。

---

## 四、服务与控制器清单（19 个 `src/services/*` 模块）

### 1. 核心平台与配置

| 文件 | 核心导出 | 职责说明 |
| :--- | :--- | :--- |
| `ipc-gateway.ts` | `IpcGatewayService`（`ctx.gateway`） | 挂载 `cordis:rpc` 与 `cordis:set-subs`；所有 `expose()` / `subscribeBus()` 绑定调用方 Cordis fiber 自动注销；按 `WebContents` ID 过滤 `cordis:event` 广播（`host:rebooted` 始终全局发送）；提供跨插件 `bus`。 |
| `config-patch.ts` | `ConfigPatchService`（`ctx.configPatch`） | 合并 `desk.bundle.yml` + `desk.patch.yml`（监听外部变更 180ms 防抖）；原子写盘（临时文件 + `rename`）并保留 `.bak` 供回滚；管理 `layout.scene.json` 及按插件隔离的 `storage/` 与 `fs/`。 |
| `inspect-host.ts` | `InspectHostService`（`ctx.inspectHost`） | 收集实时 Cordis 服务、RPC、总线主题、主题 Token、插件列表与空闲画布坐标，并内嵌 `PLUGIN_SDK_DTS` 供 AI 造挂件注入上下文。 |
| `asar-path.ts` | `rewriteAsarToUnpackedPath`、`resolveUnpackedPath` | 在打包态下将 `app.asar` 路径改写为 `app.asar.unpacked`，供 `esbuild` 二进制与 `tier2-worker.js` 访问。 |

### 2. 插件编译、安全与沙箱

| 文件 | 核心导出 | 职责说明 |
| :--- | :--- | :--- |
| `protocol.ts` | `PluginProtocolService`（`ctx.protocol`） | 处理 `plugin://<pluginId>/*` 与 `plugin://shared-runtime/*` 请求，下发严格 `BASE_CSP` 与 `buildPluginIndexHtml()` 宿主壳。 |
| `jit-compiler.ts` | `JitCompilerService`（`ctx.jitCompiler`） | 调用主进程内置 `esbuild` 内存转译 Tier 1 TSX，将裸导入（React / `lucide-react`）重写至 `plugin://shared-runtime/*`，输出结构化 `CompileDiagnostic`。 |
| `bundle-security.ts` | `scanBundleJsSecurity`、`scanHostCjsSecurity` | 零依赖 JS/ESM 词法扫描器，拦截 `.node` 原生模块路径、`process.dlopen`、动态 `import()`/`require()`、越界相对导入及非白名单 Node 内建模块。 |
| `sandbox-host.ts` | `SandboxHostService`（`ctx.sandboxHost`） | 统一管理 Tier 1（`iframe` + `node:vm`）与 Tier 2（`WebContentsView` + `utilityProcess`）插件；维护 `METHOD_PERMISSION_MAP` 权限拦截与交互授权弹窗、`sandbox:ping`/`sandbox:pong` 看门狗熔断、沙箱触发器命令桥接及 `.deskp` v1/v2 导入导出。 |

### 3. 系统桥接、窗口管理与焦点控制

| 文件 | 核心导出 | 职责说明 |
| :--- | :--- | :--- |
| `os-win32-ffi.ts` | `loadCachedWin32Bindings`、`convertHiconToPngDataUrl`、`encodeRgbaToPng` | 模块级缓存 `koffi` 加载的 `user32` / `kernel32` / `shell32` / `dwmapi` / `shcore` / `gdi32` 绑定，避免测试或 `rebootHost()` 重复注册结构体；提供 HICON 转 PNG Data URL 与带超时的 `statfsWithTimeout`。 |
| `os-bridge.ts` | `OSBridgeService`（`ctx.osBridge`） | 封装应用扫描、图标缓存、窗口枚举与操控、AppBar 空间预留、任务栏隐藏/自动隐藏与退出精准还原、WorkerW 桌面挂载、DWM 圆角/缩略图，以及启动并管理 `sa-key-hook.exe` 子进程通信。 |
| `display-registry.ts` | `DisplayRegistry` | 纯逻辑显示器拓扑协调器；以主屏为锚点对 Electron 显示器列表与权威 Win32 物理边界进行评分对齐，防止混合 DPI 下错算物理原点。 |
| `window-layout-manager.ts` | `WindowLayoutManager` | 支持可插拔 `LayoutStrategy`、`free` / `tiling`（Dwindle）/ `grid` / `monocle` / `agent-deck` 五模式状态机、拖拽吸附预览、窗口规则匹配、多窗口主从进程组归并及防抢焦保护。 |
| `window-switcher.ts` | `WindowSwitcherController` | 驱动 `Alt + Tab`（`alt-hold`）、粘滞 `Ctrl + Alt + Tab` 与手动窗口切换的纯状态机，抵御枚举完成前松开 Alt 的竞态，支持 `showDelayMs` 防闪烁。 |
| `parked-window-manager.ts` | `ParkedWindowManager` | 管理每屏右上角 `#parked-window` 独立悬浮预览窗及 Win32 DWM 实时缩略图注册/更新/堆叠 Z 序与 panic 销毁。 |
| `dock-activity-tracker.ts` | `DockActivityTracker` | 通过指针移动与焦点事件追踪多屏活跃显示器，内置空闲退避轮询，避免低频闲置时浪费 CPU。 |
| `chat-toggle-controller.ts` | `ChatToggleController` | 驱动 `Win + S` 快速切入智体聊天界面，记录进入前表面（`explorer`、`parked`、`router-viewer`、`desktop`、`agent-settings`、`deck-page`、`window`）以便再次触发精准返回。 |
| `overlay-focus-controller.ts` | `OverlayFocusController` | 记录浮层（Spotlight、Launchpad、Agent 等）开启前的精确焦点表面快照（包含 `edge-dock`、`agent-home`、`desktop`、外部窗口及 `rootOwnerHwnd` 回退链），关闭时安全归还焦点。 |

### 4. 贴边抽屉、通知与只读预览

| 文件 | 核心导出 | 职责说明 |
| :--- | :--- | :--- |
| `edge-dock-manager.ts` | `EdgeDockManagerService`（`ctx.edgeDock`） | 通用顶部贴边自动隐藏槽位管理器（兼容第三方 `edge-dock` 插件与内置槽位注册 `registerBuiltinSlot`），支持悬停防抖展开、外部顶边抽屉横向避让（`setExternalOccupiedSpans`）、动态高度、图钉锁定、输入聚焦防收起、全屏抑制与外点击收起。 |
| `external-edge-drawer-controller.ts` | `ExternalEdgeDrawerController` | 外部贴边自动隐藏抽屉控制器：按物理像素识别顶边/侧边置顶抽屉、维持 `topbarWindow` 高于收起态抽屉、UIPI 抬升回退、防抢层退避冷却、多屏内边保护，并向顶栏与 `edgeDock` 推送局部 DIP 占用区间。 |
| `system-tray-matcher.ts` | `matchAndNormalizeTrayItems` | 纯函数托盘图标匹配器：将 `sa-tray-bridge.exe list` 输出的 `pinned`/`overflow`/`system` UIA 节点与 `NotifyIconSettings` `IconSnapshot`、已知 GUID、运行进程列表做多轮打分匹配，输出可直接渲染的 `SystemTrayItem[]`。 |
| `notification-center.ts` | `NotificationCenterService`（`ctx.notifications`） | 依托 `edgeDock` 注册 `builtin.router-notifications` 内置槽位；支持 `transient` 倒计时与 `persistent` 常驻、`dedupeKey` 原地更新、每分钟速率限制、最近 50 条历史及 `userdata/notifications.json` 原子持久化。 |
| `explorer-preview.ts` | `createExplorerPreviewRegistry`、`EXPLORER_PREVIEW_CSP` | 为文件浏览器生成 16 字节随机令牌 `sa-preview://media/<token>`（LRU 上限 64），仅转发 `range`/`if-range` 头并强制严格 CSP 与 `nosniff`。 |

---

## 五、Tier 2 隔离 Worker 与原生 C 组件

### 1. `src/workers/tier2-worker.ts`

由 [`../../electron.vite.config.ts`](../../electron.vite.config.ts) 单独打包为自包含单文件 `out/worker/tier2-worker.js`，运行在 Electron `utilityProcess` 中：
- 通过 `node:vm` 与受控 `createSafeRequire()` 仅开放 `SAFE_TIER2_HOST_BUILTINS` 中的模块（`buffer`、`events`、`stream`、`string_decoder`、`url`、`util`、`crypto`、`zlib`、`querystring`、`path`）。
- 明确拒绝任何 `.node` 原生插件与未授权内置模块。
- 向上桥接 `emitBus`、`emitTrigger`、`reportTriggerProgress` 与 `replyTriggerCommand`。

### 2. `native/key-hook.c`（`sa-key-hook.exe`）

- 独立于 Electron JS 线程运行，将低级键鼠钩子线程与 WinEvent/任务栏 IPC 线程物理隔离，避免 `explorer.exe` 卡顿触发 `LowLevelHooksTimeout`。
- 接受可选 `argv[1]` 父进程 PID，父进程崩溃时自动退出并清理钩子与任务栏状态。
- **stdout**：换行分隔 JSON 事件（`EV_READY`、`EV_ALT_TAB`、`EV_ALT_SHIFT_TAB`、`EV_ALT_RELEASE`、`EV_NAV_*`、`EV_WIN_FOREGROUND`、`EV_WIN_DRAG_*` 等）。
- **stdin**：按行指令（`pause`/`resume`/`reset`、`wind-pause`/`wind-resume`、`tiling-pause`/`tiling-resume`、`winarrow-pause`/`winarrow-resume`、`overlay-arm`/`overlay-disarm`、`appbar-track`/`appbar-untrack`/`appbar-clear`、`taskbar-hide`/`taskbar-autohide`/`taskbar-restore`、`tray-overflow-toggle`、`quit`）。沉浸隐藏任务栏期间，`sa-key-hook.exe` 仅保留轻量右下角热区驻留检测并上报 `tray-corner-hover` 事件，不再裁剪 `Shell_TrayWnd`；自制扁平 `#tray-popup` 与原生左/右键菜单调用交由 `sa-tray-bridge.exe` 承接。

### 3. `native/win-launcher.c`（`sa-win-launcher.exe`）

- Windows 便携包入口启动器，负责定位并拉起同目录下的 `superagent-runtime.exe`。
- 通过命名事件 `Local\SuperagentLauncherReady_<pid>_<tick>` 等待主进程就绪；若发生断点/非法指令异常退出则自动带 `--no-sandbox` 重试一次，并在异常时写出启动日志并弹窗提示。

### 4. `native/shell-context.c`（`sa-shell-context.exe`）

- 面向文件浏览器的 Windows 原生 Shell 辅助进程（启用 Per-Monitor DPI v2），供 `FileExplorerService` 按需调用。
- 子命令：`clip-set <copy|cut> <paths...>` / `clip-get` / `clip-clear`（读写 `CF_HDROP` 与 `CFSTR_PREFERREDDROPEFFECT`）、`properties <path>`（弹出原生属性窗）、`menu <x> <y> <path>` / `bgmenu <x> <y> <dir>`（`IContextMenu2/3` 物理像素坐标原生右键菜单）。
- `menu` / `bgmenu` 在 `InvokeCommand` 后立即向 stdout 输出结果 JSON 并关闭管道，随后通过 `MsgWaitForMultipleObjects` 非阻塞托管非模态子窗口，避免宿主 RPC 阻塞或强杀属性对话框。

---

## 六、宿主核心 RPC 命名空间汇总

| 命名空间 | 注册模块 | 代表方法 |
| :--- | :--- | :--- |
| `gateway.*` / `bus.*` | `ipc-gateway.ts` | `gateway.listMethods`、`bus.publish`、`bus.listTopics` |
| `config.*` / `scene.*` / `storage.*` / `fs.*` | `config-patch.ts` | `config.getMerged`、`config.setPluginEnabled`、`config.rollbackPatch`、`scene.load/save`、`storage.*`、`fs.*` |
| `inspect.*` | `inspect-host.ts` | 运行时自省快照查询 |
| `sandbox.*` / `permission.*` / `bundleImport.*` / `plugin.*` | `sandbox-host.ts` | `sandbox.listPlugins`、`sandbox.killPlugin/restartPlugin/destroyPlugin`、`sandbox.tier2.*`、`permission.respond`、`bundleImport.respond`、`plugin.exportDeskp/exportDeskpV2/importDeskp` |
| `os.*` / `clipboard.*` | `os-bridge.ts`、`bootstrap.ts` | `os.scanApps`、`os.getAppIcons`、`os.launchApp`、`os.searchFiles`、`os.listWindowsEnriched`、`os.focusWindow/closeWindow/moveWindow`、`os.attachDesktop/detachDesktop`、`os.setTaskbarMode`、`clipboard.readText/writeText` |
| `edgeDock.*` | `edge-dock-manager.ts` | `edgeDock.list/getState/open/collapse/setPinned/pointerEnter/pointerLeave/updateDynamicHeight` |
| `notifications.*` | `notification-center.ts` | `notifications.getState/dismiss/dismissAll/clearHistory/setFolded/toggleDrawer/openHistory/triggerAction` |
| `shell.*` | `bootstrap.ts` | `shell.syncTheme`、`shell.getAppearance/setAppearance`、`shell.openAgentSettings`、`shell.toggleEditMode`、`shell.getExternalEdgeDrawers`、`shell.rebootHost`、`shell.openRecovery`、`shell.exitPanicMode`、`shell.quit` |

---

## 七、相关设计文档与测试

- [`../01-微内核与配置架构.md`](../01-微内核与配置架构.md)
- [`../02-插件体系与预构建Bundle.md`](../02-插件体系与预构建Bundle.md)
- [`../04-窗口管理与OS底层接管.md`](../04-窗口管理与OS底层接管.md)
- [`../06-多显示器屏幕支持.md`](../06-多显示器屏幕支持.md)
- [`../10-边缘贴边挂载与下拉插件.md`](../10-边缘贴边挂载与下拉插件.md)
- [`../15-路由通知中心与顶部下拉通知窗.md`](../15-路由通知中心与顶部下拉通知窗.md)
- [`../../tests/host-cordis-kernel.test.ts`](../../tests/host-cordis-kernel.test.ts)
- [`../../tests/sandbox-and-os-bridge.test.ts`](../../tests/sandbox-and-os-bridge.test.ts)
- [`../../tests/phase7-prebuilt-bundle.test.ts`](../../tests/phase7-prebuilt-bundle.test.ts)
- [`../../tests/phase30-router-notifications.test.ts`](../../tests/phase30-router-notifications.test.ts)
