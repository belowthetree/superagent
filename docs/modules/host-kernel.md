# `packages/host-kernel` 模块参考

[← 返回架构总览](../README.md)

## 一、模块定位与依赖

`@superagent/host-kernel`（源码目录：`packages/host-kernel`）是 **Electron 主进程宿主微内核**，负责应用生命周期引导、双端 Cordis 服务注册、多显示器窗口池调度、Tier 1/2 插件编译与沙箱隔离、Win32 底层窗口/AppBar/任务栏接管、边缘下拉槽位、通知中心与原生 C 辅助进程管理。

- **Workspace 依赖**：`@superagent/shared`。
- **关键外部依赖**：`@deepseek-ai/cordis`、`esbuild`（Tier 1 内存 JIT）、`yaml`（Phase B 已移除 `koffi` 运行时依赖，改由 `sa-native-core.exe` 与 `sa-inproc-shim.node` 承担原生 Win32 能力）。
- **运行期组合装配**：`src/bootstrap.ts` 在 `bootHostKernel()` 中创建核心基础设施服务后，动态调用 `@superagent/builtin-plugins/host` 的 `registerBuiltinHostPlugins(ctx)` 装配 `llm`、`agent`、`agentRouter`、`remoteBridge`、`wm`、`switcher`、`explorer` 及官方内置示例挂件。

---

## 二、目录与文件结构

```text
packages/host-kernel/
├── package.json
├── native/
│   ├── key-hook.c                # 独立高优先级低级键鼠 + WinEvent C 钩子进程（sa-key-hook.exe）
│   ├── shell-context.c           # Windows 原生 Shell 剪贴板、属性与右键菜单辅助进程（sa-shell-context.exe）
│   └── win-launcher.c            # Windows 启动包装器（sa-win-launcher.exe）
└── src/
    ├── index.ts                  # 包导出入口（types + 28 个对外导出 services/* 模块，共 29 个 src/services/*.ts 文件，含内部 os-bridge-io.ts）
    ├── types.ts                  # Cordis Context / Events 模块扩充与全部服务契约接口
    ├── bootstrap.ts              # Electron 主进程入口、窗口池管理、热重启、看门狗与逃生舱
    ├── workers/
    │   └── tier2-worker.ts       # Tier 2 utilityProcess 独立打包的受控 CJS 执行宿主
    └── services/
        ├── ipc-gateway.ts        # IpcGatewayService：RPC 网关、按窗订阅与跨插件总线
        ├── config-patch.ts       # ConfigPatchService：bundle/patch 叠加、原子写盘与隔离存储
        ├── secret-store.ts       # SecretStoreService：fail-closed 加密凭据存储（userdata/secrets.enc.json）
        ├── session-permissions.ts # 默认 Session 三联权限分流闸门与活跃智体输入框聚焦探测
        ├── inspect-host.ts       # InspectHostService：运行时自省与 PLUGIN_SDK_DTS
        ├── asar-path.ts          # app.asar -> app.asar.unpacked 路径改写工具
        ├── protocol.ts           # PluginProtocolService：plugin:// 自定义协议与 CSP
        ├── jit-compiler.ts       # JitCompilerService：主进程内存 esbuild JIT 转译
        ├── bundle-security.ts    # .deskp v2 bundleJs / hostCjs 静态词法安全扫描
        ├── sandbox-host.ts       # SandboxHostService：Tier 1/2 生命周期、权限闸门与心跳熔断
        ├── native-core-transport.ts # NativeCoreTransport（NamedPipe / Mock / Fallback）、BinaryBlobCollector、NativeReadMirror 与 RestartCircuitBreaker
        ├── win32-constants.ts    # 纯数值 Win32 常量与 statfsWithTimeout（零 FFI 依赖）
        ├── inproc-shim.ts        # 动态加载 out/native/sa-inproc-shim.node（createRequire + resolveUnpackedPath + 安全降级）
        ├── os-bridge-helpers.ts  # 纯 JS 窗口/桌面底锚/账本/回退扫描/托盘桥接辅助函数
        ├── os-bridge-io.ts       # 应用扫描、BinaryChunk 图标提取、文件搜索、驱动器与对话框异步适配器
        ├── os-bridge.ts          # OSBridgeService（< 800 行薄适配层）：同步镜像读、layoutEpoch 异步写与 5 组同进程垫片委托
        ├── display-registry.ts   # DisplayRegistry：Electron 与 Win32 混合 DPI 显示器拓扑对齐
        ├── window-layout-manager.ts  # WindowLayoutManager：5 种布局模式、可插拔策略与进程组
        ├── window-switcher.ts    # WindowSwitcherController：Alt+Tab MRU 纯状态机
        ├── parked-window-manager.ts  # ParkedWindowManager：右上角挂起小窗与 DWM 缩略图
        ├── dock-activity-tracker.ts  # DockActivityTracker：多屏活跃显示器追踪与空闲退避
        ├── chat-toggle-controller.ts # ChatToggleController：Win+S 切聊天与返回目标状态机
        ├── overlay-focus-controller.ts # OverlayFocusController：浮层开关前后跨表面焦点归还
        ├── edge-dock-manager.ts  # EdgeDockManagerService：顶部贴边自动隐藏槽位管理
        ├── external-edge-drawer-controller.ts # ExternalEdgeDrawerController：外部贴边抽屉识别与顶置 Z 序协调
        ├── native-system-services.ts # NativeSystemServices：Phase D 按需惰性 winrt-system RPC（默认全关）
        ├── notification-center.ts    # NotificationCenterService：路由/Windows 通知中心、清除掩码与历史持久化
        └── explorer-preview.ts       # sa-preview:// 只读本地媒体预览注册表与 CSP
```

---

## 三、主进程引导与容错机制（`src/bootstrap.ts`）

`bootstrap.ts` 是 `package.json` `main` 入口（编译至 `out/main/bootstrap.js`）：

1. **特权协议预注册**：在 `app.whenReady()` 之前注册 `plugin://` 与只读媒体预览流 `sa-preview://`。
2. **多屏窗口池创建**：
   - `createShellForDisplay(display)` 为每块受管显示器创建 `DisplayShellBundle`，包含 `createDesktopWindow`（`#desktop`）、`createTopbarWindow`（`#topbar`）、`ensureOverlayWindow`（`#overlay`）与主屏 `ensureAgentHomeWindow`（`#agent-home`）。
   - 独立辅助窗口：`openExplorerDeck`（`#explorer`）、`openAgentSettingsWindow`（`#agent-settings`）、`openRecoveryWindow`（`#recovery`），以及系统托盘 `createTray()`。设置窗口在本次运行内记住上次关闭时的位置与尺寸（`close` 时取 `getNormalBounds()`，最小 680×480；记忆矩形在任一显示器工作区内可见面积不足时回落到按工作区居中）。
   - 挂起小窗（`ParkedWindowManager`）与顶部贴边抽屉（`EdgeDockManagerService`）分别管理 `#parked-window` 与 `#edge-dock`。
3. **`bootHostKernel()` 初始化顺序**：
   - 构建 `HostRuntimeDeps`（`createHostDeps()`）并挂载至 `ctx.hostDeps`。
   - 依次实例化 `IpcGatewayService`、`ConfigPatchService`、`SecretStoreService`、`PluginProtocolService`、`JitCompilerService`、`SandboxHostService`、`OSBridgeService`、`InspectHostService`、`EdgeDockManagerService`、`NotificationCenterService`、`NativeSystemServices`。
   - 注册 `session.defaultSession` `setPermissionCheckHandler` / `setPermissionRequestHandler`（基于 `session-permissions.ts` 纯判定函数），并拓宽 `activeOverlayContext` / `toggleOverlayView` / `shell.toggleOverlay` / `shell.getOverlayState` 透传 `OverlayViewContext`。
   - 注册 `os.setTaskbarMode` / `os.toggleTaskbarMode` 与 `shell.*` 系统级 RPC。
   - 调用 `await registerBuiltinHostPlugins(ctx)` 装配内置插件服务与示例挂件。
4. **看门狗与进程内热重启**：
   - `startHeartbeatWatchdog` / `handleWatchdogTimeout` 监听渲染器心跳，超时自动回滚最近一次 `desk.patch.yml` 并打开 `RecoveryApp`。
   - `shell.rebootHost` 支持进程内销毁并重建 Cordis 根上下文，完成后广播 `host:rebooted` 促使所有渲染器重报事件订阅。
5. **硬件逃生舱（`Ctrl + Alt + Shift + Esc`）**：
   - `activatePanicHatch()` 立即置 `panicActive = true`、暂停 `edgeDock` 与 `parkedWindowManager`、冻结沙箱、解除键鼠钩子并恢复原生 Windows 桌面与任务栏；支持通过 `exitPanicMode()`（`shell.exitPanicMode`）恢复。

---

## 四、服务与控制器清单（29 个 `src/services/*.ts` 模块，其中 28 个由 `src/index.ts` 导出）

### 1. 核心平台与配置

| 文件 | 核心导出 | 职责说明 |
| :--- | :--- | :--- |
| `ipc-gateway.ts` | `IpcGatewayService`（`ctx.gateway`） | 挂载 `cordis:rpc` 与 `cordis:set-subs`；所有 `expose()` / `subscribeBus()` 绑定调用方 Cordis fiber 自动注销；按 `WebContents` ID 过滤 `cordis:event` 广播（`host:rebooted` 始终全局发送）；提供跨插件 `bus`。 |
| `config-patch.ts` | `ConfigPatchService`（`ctx.configPatch`） | 合并 `desk.bundle.yml` + `desk.patch.yml`（监听外部变更 180ms 防抖；`DEFAULT_BUNDLE.plugins` 默认启用 `'plugin-voice'`，合并校验 `voice` 配置段）；原子写盘（临时文件 + `rename`）并保留 `.bak` 供回滚；管理 `layout.scene.json`、默认工作区目录 `defaultWorkspaceDir`（`userdata/workspace`）及按插件隔离的 `storage/` 与 `fs/`。 |
| `secret-store.ts` | `SecretStoreService`（`ctx.secrets`） | 经 `HostRuntimeDeps.secretCipher` 注入（生产接 Electron `safeStorage`，单测注入内存 cipher），原子写盘 `userdata/secrets.enc.json`；严格 fail-closed（`!isAvailable` 拒绝写明文并返回存储错误），供 `plugin-voice` 存储专属 API Key 与账号令牌。 |
| `session-permissions.ts` | `evaluatePermissionCheck`、`evaluatePermissionRequest`、`evaluateCanDeliverToActiveAgentComposer` | 零 `electron` 纯判定模块：三联顶层帧权限校验（`getAllWindows` 主壳池 + `isMainFrame === true` 且空 `embeddingOrigin` + 非 `plugin:`/`sa-preview:` 源匹配；显式放行主壳 `'clipboard-sanitized-write'` 与 `'fullscreen'`，`'media'` 仅限 `desktop`/`overlay`/`agent-home`/`agent-settings` 纯音频并区分 `mediaType` 与 `mediaTypes`，阻断 Tier 1 子帧 / Tier 2 / 视频与高危权限）；同时提供 `evaluateCanDeliverToActiveAgentComposer` 探测聚焦且非最小化的 `#agent-home`（仅 `full`、`deckPhase === 'home'` 且无挂起滑出动画）或 `#overlay(agent)` 窗口。 |
| `inspect-host.ts` | `InspectHostService`（`ctx.inspectHost`） | 收集实时 Cordis 服务、RPC、总线主题、主题 Token、插件列表与空闲画布坐标，并内嵌 `PLUGIN_SDK_DTS` 供 AI 造挂件注入上下文。 |
| `asar-path.ts` | `rewriteAsarToUnpackedPath`、`resolveUnpackedPath` | 在打包态下将 `app.asar` 路径改写为 `app.asar.unpacked`，供 `esbuild` 二进制与 `tier2-worker.js` 访问。 |

### 2. 插件编译、安全与沙箱

| 文件 | 核心导出 | 职责说明 |
| :--- | :--- | :--- |
| `protocol.ts` | `PluginProtocolService`（`ctx.protocol`） | 处理 `plugin://<pluginId>/*` 与 `plugin://shared-runtime/*` 请求，下发严格 `BASE_CSP` 与 `buildPluginIndexHtml()` 宿主壳。 |
| `jit-compiler.ts` | `JitCompilerService`（`ctx.jitCompiler`） | 调用主进程内置 `esbuild` 内存转译 Tier 1 TSX，将裸导入（React / `lucide-react`）重写至 `plugin://shared-runtime/*`，输出结构化 `CompileDiagnostic`。 |
| `bundle-security.ts` | `scanBundleJsSecurity`、`scanHostCjsSecurity` | 零依赖 JS/ESM 词法扫描器，拦截 `.node` 原生模块路径、`process.dlopen`、动态 `import()`/`require()`、越界相对导入及非白名单 Node 内建模块。 |
| `sandbox-host.ts` | `SandboxHostService`（`ctx.sandboxHost`） | 统一管理 Tier 1（`iframe` + `node:vm`）与 Tier 2（`WebContentsView` + `utilityProcess`）插件；维护 `METHOD_PERMISSION_MAP` 权限拦截与交互授权弹窗（先入队后通知，`sandbox.getPendingModalPrompts` 快照与 `*:settled` 广播）、`sandbox:ping`/`sandbox:pong` 看门狗熔断、沙箱触发器命令桥接、`.deskp` v1/v2 导入导出，以及 `t2.hostWindow` 追踪以支持 Tier 2 在 `#desktop` ↔ `#widget-window` 间无损迁移（`detachTier2View` / `detachAllDesktopTier2Views`）。 |

### 3. 系统桥接、窗口管理与焦点控制

| 文件 | 核心导出 | 职责说明 |
| :--- | :--- | :--- |
| `native-core-transport.ts` | `NamedPipeTransport`、`MockNativeTransport`、`FallbackNativeTransport`、`BinaryBlobCollector`、`NativeReadMirror`、`RestartCircuitBreaker` | `docs/19` 跨进程 Named Pipe 传输层（stdin 引导、Overlapped 分帧、P0/P1/P2 优先级发送、`BinaryChunk` 先后到达乱序收敛、`layoutEpoch` 合并、唯一重启权 1 小时 3 次熔断、`shell.rebootHost` `detach()` 续接与 `before-quit` 限时握手），Phase B 起默认 `rust`（可通过 `SUPERAGENT_NATIVE_BACKEND=legacy` 回退）。 |
| `inproc-shim.ts` / `win32-constants.ts` | `loadInprocShim`、`packHwndArrayBuffer`、`statfsWithTimeout` | 经 `createRequire(__filename)` + `resolveUnpackedPath` 动态加载 `out/native/sa-inproc-shim.node`（5 组同进程强约束 Win32 API，缺失或失败安全降级）；纯数值 Win32 常量零 FFI 依赖。 |
| `os-bridge.ts` / `os-bridge-helpers.ts` / `os-bridge-io.ts` | `OSBridgeService`（`ctx.osBridge`，`< 800` 行） | 薄适配层：高频只读（窗口枚举、前台句柄、显示器、虚拟屏、顶置带、全屏覆盖、系统工作区）直读 `NativeReadMirror` 维持 O(1) 同步返回；写路径按 `layoutEpoch` 异步投递 FIFO 队列；提供原子 `setHookProfile()`（支持 `winTap`、`startMenuTakeover`、`winArrowHorizontalOnly`）与独立挂件小窗置底辅助 `pinWidgetWindowToBottom` / `unpinWidgetWindowFromBottom`（不污染 `desktopAttachStatus`）；应用扫描/图标提取/驱动器/文件搜索走 `shell-io` + P2 `BinaryChunk`（无连接时安全回退）；`os-bridge-helpers.ts` 承接钩子状态映射与 `computeTrayPopupDimensions`；Phase D 已退役 `sa-tray-bridge.exe` 与 `system-tray-matcher.ts`。 |
| `overlay-drawer-controller.ts` | `OverlayDrawerController` | 管理 `smart-overlay` 下 `#agent-home` 边缘抽屉（`retracted ↔ home ↔ router-viewer`）、两阶段透明清空展开握手（`overlayDrawer.notifyOpenPrepared` 防扩窗旧贴图跳移/拉伸）、`thin-handle`/`hidden`/`peek` 三档几何、失焦自动收起（豁免原生对话框）、动态水平 `Win+←/→` 钩子门控与受管副屏迁移；`buildSmartOverlayHookProfile` 默认开启 `winTapEnabled` / `startMenuTakeover` 以支持单按 `Win` 键唤出自定义 `Launchpad`。 |
| `overlay-dock-manager.ts` | `OverlayDockManager` | 管理单实例 `#overlay-dock` 底部统一任务栏 Dock 窗口（默认 `bottom-center` + `always-visible` + `size: 48` + `hideOnMaximized: true`：开启时不注册 Bottom AppBar，最大化外部窗口覆盖时 `win.hide()` 并在鼠标移至停靠边缘时弹出，主屏 `immersive` 下避开右下角 `TrayPopup` 热区；关闭时联动 Bottom AppBar `ABE_BOTTOM` 预留 `60px` 工作区；零全屏透明遮挡、四方位停靠、悬停防抖、全屏抑制、`lastCapsuleSize`/`lastPopoverSize` 分离防首帧裁切与 `PluginsPopover` 外部点击捕捉）。 |
| `smart-overlay-coordinator.ts` | `SmartOverlayModeCoordinator` | 协调 `smart-overlay` 冷启动、热切入/热切回、热重启与逃生舱（保留任务栏隐藏/`TrayProxy` 并按 `hideOnMaximized` 策略注册/注销底部 AppBar，仅关闭 `#desktop`/`#topbar`/OSD）；导出纯函数 `shouldKeepOverlayInteractiveOnViewClose` 与 `buildSmartOverlayTrayMenuSpec`（驱动托盘「运行模式」6 项单选子菜单，叠加态保留启动台、任务栏模式与文件浏览器入口）。 |
| `widget-window-manager.ts` | `WidgetWindowManagerService`（`ctx.widgetWindows`） | 管理 `smart-overlay` 独立无边框紧凑挂件小窗（`widgetWindow.list/setPinned/setVisible/setAllVisible/previewBounds/updateBounds/resetPosition/createForPlugin` 与 `widgetWindow:updated`），拖拽/缩放帧内走纯内存 `previewBounds`（或 `updateBounds(..., { persist: false })`）且结束帧一次落盘，缓存 `hwnd: bigint` 可靠清理置底集合，支持 `overlayPinned` 置底/置顶持久化、并发上限（默认 `16`）、跨屏 `workAreaDip` 钳制及与 `SceneGraph` 双向同步。 |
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
| `edge-dock-manager.ts` | `EdgeDockManagerService`（`ctx.edgeDock`） | 通用顶部贴边自动隐藏槽位管理器（兼容第三方 `edge-dock` 插件与内置槽位注册 `registerBuiltinSlot`），支持 `setSuppressIdlePeek(suppress)`（`smart-overlay` 空闲隐藏零耳标、展开 `hasTopbar: false`、190ms 收起后 `win.hide()`）、悬停防抖展开、外部顶边抽屉横向避让（`setExternalOccupiedSpans`）、动态高度、图钉锁定、输入聚焦防收起、全屏抑制与外点击收起。 |
| `external-edge-drawer-controller.ts` | `ExternalEdgeDrawerController` | 外部贴边自动隐藏抽屉控制器：按物理像素识别顶边/侧边置顶抽屉、维持 `topbarWindow` 高于收起态抽屉、UIPI 抬升回退、防抢层退避冷却、多屏内边保护，并向顶栏与 `edgeDock` 推送局部 DIP 占用区间。 |
| `native-system-services.ts` | `NativeSystemServices`（`ctx.nativeSystem`） | Phase D 宿主适配服务：按 `nativeSystem` 五项独立开关（默认全部 `false`）惰性启停 `sysNotify.*`、`media.*`、`audio.*`、`quickSettings.*` 与 `clipboardHistory.*`；未启用时直接返回 `subsystem_disabled` 且零管道流量；断线重连仅重推已启用子系统。 |
| `notification-center.ts` | `NotificationCenterService`（`ctx.notifications`） | 依托 `edgeDock` 注册 `builtin.router-notifications` 内置槽位；支持 `transient` 倒计时与 `persistent` 常驻、`dedupeKey` 原地更新、每分钟速率限制、最近 50 条历史、Windows Toast 融合（`source: 'router' \| 'windows'` + `dismissedWindowsNotifications` `id -> arrivalTimeMs` 清除掩码与自动 GC）及 `userdata/notifications.json` 原子持久化；`getStateForRemote()` 默认剥离 `source === 'windows'`。 |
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
- **stdin**：按行指令（`pause`/`resume`/`reset`、`wind-pause`/`wind-resume`、`tiling-pause`/`tiling-resume`、`winarrow-pause`/`winarrow-resume`、`overlay-arm`/`overlay-disarm`、`appbar-track`/`appbar-untrack`/`appbar-clear`、`taskbar-hide`/`taskbar-autohide`/`taskbar-restore`、`tray-overflow-toggle`、`quit`）。沉浸隐藏任务栏期间，`sa-key-hook.exe` 仅保留轻量右下角热区驻留检测并上报 `tray-corner-hover` 事件，不再裁剪 `Shell_TrayWnd`；自制扁平 `#tray-popup` 与原生左/右键菜单调用在 Phase D 已完全交由 `tray-proxy` 承接。

### 3. `native/win-launcher.c`（`sa-win-launcher.exe`）

- Windows 便携包入口启动器，负责定位并拉起同目录下的 `superagent-runtime.exe`。
- 通过命名事件 `Local\SuperagentLauncherReady_<pid>_<tick>` 等待主进程就绪；若发生断点/非法指令异常退出则自动带 `--no-sandbox` 重试一次，并在异常时写出启动日志并弹窗提示。

### 4. `native/shell-context.c`（`sa-shell-context.exe`）

- 面向文件浏览器的 Windows 原生 Shell 辅助进程（启用 Per-Monitor DPI v2），供 `FileExplorerService` 按需调用。
- 子命令：`clip-set <copy|cut> <paths...>` / `clip-get` / `clip-clear`（读写 `CF_HDROP` 与 `CFSTR_PREFERREDDROPEFFECT`）、`properties <path>`（弹出原生属性窗）、`menu <x> <y> <path>` / `bgmenu <x> <y> <dir>`（`IContextMenu2/3` 物理像素坐标原生右键菜单）。
- `menu` / `bgmenu` 在 `InvokeCommand` 后立即向 stdout 输出结果 JSON 并关闭管道，随后通过 `MsgWaitForMultipleObjects` 非阻塞托管非模态子窗口，避免宿主 RPC 阻塞或强杀属性对话框。

### 5. `native/` Rust 原生底座（Phase A–D 已完成 · `sa-native-core.exe` & `sa-inproc-shim.node`）

独立 Rust Workspace 位于仓库根 `native/`（`sa-core`、`sa-protocol`、`sa-win32`、`sa-inproc-shim`、`sa-daemon`），锁定 `windows = "=0.62.2"`，并通过 `native/deny.toml` 严拒 GPL/LGPL/AGPL/MPL 传递依赖：
- 双 Release Profile：`[profile.release]` 保留 `panic = "unwind"` 构建 `out/native/sa-inproc-shim.node`（`< 400` 行零额外 crate 的 N-API v8 同进程垫片，全部导出包 `catch_unwind`，承载 `clampWindowPosToBottom`、`DwmRegisterThumbnail*`、自身窗 `DwmSetWindowAttribute`、`signalLauncherReady`、`getPhysicalWindowRect`）；`[profile.release-daemon]` 使用 `lto = "fat"`、`opt-level = "z"`、`strip = true`、`panic = "abort"` 构建 `out/native/sa-native-core.exe`。
- Phase B 默认启用 `SUPERAGENT_NATIVE_BACKEND=rust`（支持 `legacy` / `fallback` 显式回退）：除 Phase A 的键鼠钩子、透明穿透任务栏保活、隐藏 `WS_POPUP` 顶层 AppBar、`--watch` 守卫与 `--shell-context` 外，新增 `winevent-wm`（全屏 UWP `ApplicationFrameWindow` 补扫、`IPropertyStore` 浏览器多 Profile、跨 DPI 双次 `SetWindowPos`、`WorkerW` 挂载、顶置带与全屏覆盖镜像）、`drives.rs`（逻辑盘超时保护）、`apps.rs`（`FOLDERID_AppsFolder` + 桌面 `.lnk`/`.url` + Steam + 卸载项，`REG_EXPAND_SZ` 展开环境变量）、`icons.rs`（MSIX `unplated` 深浅色图 + `IExtractIconW` / `SHDefExtractIconW` 无泄漏提取 + `WM_GETICON` 300ms 回退 + 512 LRU + P2 `BinaryChunk`）及 `files.rs`（Everything `QUERY2W` 500ms + `ChangeWindowMessageFilterEx` → WinRT `OnlyUseIndexer` → 受限遍历三级搜索，受 `searchBackend` 配置控制）。
- **Phase C 新增**：
  - `sa-core::tray_state`：零 panic `NOTIFYICONDATA`（32/64 位 V1–V4）与 `Shell_NotifyIconGetRect` 解析/打包、GUID/HWND 建键、稳定 `pin_key`、2.5s `>= 2` 次空帧交替闪烁检测、`MODIFY` adopt、`SETVERSION` v3/v4 与 `is_self` 判定。
  - `sa-win32::tray`（独立 `tray-proxy` 线程）：与 `explorer-queue` 仅经无锁 `ShellTrayAtomics` 通信、零共享锁、禁用 `FindWindowW("Shell_TrayWnd", NULL)`；`ChangeWindowMessageFilterEx` 放行提权消息；`dwData = 1` 过滤 `electronPid` 标记 `isSelf: true` 防自环、`dwData = 3` 响应 `#tray-popup` 上报物理矩形、`dwData = 0` 经 `shlwapi.dll`（序号 7–10）重封送 `APPBARDATA` 并屏蔽隐藏态 `ABM_GETAUTOHIDEBAR(EX)`；`TaskbandHWND` 代理（`SuperagentTasks` + `Superagent.RealTasks` 属性备份，退出/`--watch`/`--restore` 还原）；`[3s, 12s, 40s]` 定向补齐存量图标（每窗最多 8 次）。
  - `sa-win32::keys` 与 `sa-win32::indicator`：接入 `StartMenuExperienceHost` `SC_TASKLIST` 开始菜单拦截（上报 `start-menu-intercepted`）及可选 Band 18 OSD 指示器控制器（默认关闭，150ms 音量/亮度窗口期透明化，退出/`--watch`/`--restore` 还原）；`sa-daemon` `shell-io-*` 短命线程增加 6 并发信号量上限。
  - **Phase D 完结**：
    - `sa-core::notify_xml`（Toast XML 实体解码、模板变量替换、FILETIME 转换、过期/重启失效过滤）与 `sa-core::clipboard_filter`（三大密码管理器排除格式 + 线性时间密钥/Token 扫描二道防线 + 环形历史）。
    - `sa-win32` 按需惰性 `winrt-system` 模块（默认全部关闭、零常驻线程）：`notify.rs`（`wpndatabase.db`/`-wal`/`-shm` 三联共享拷贝 + `LOAD_LIBRARY_SEARCH_SYSTEM32` 动态加载系统内置 `winsqlite3.dll` + 150ms×2 重试 + 临时目录 RAII 清理 + `INotificationActivationCallback`；零 `rusqlite` / `libsqlite3-sys` 依赖）、`audio_media.rs`（SMTC 元数据/P2 `BinaryChunk` 封面/播放控制 + CoreAudio 混音/设备切换/应用音量/麦克风摄像头隐私占用）、`quick_settings.rs`（Wi-Fi/VPN/飞行模式/热点、蓝牙 Container ID 电量、DDC/CI + LCD 背光亮度、电源模式与安全弹出）、`clipboard.rs`（三大排除格式 + fail-closed `CanIncludeInClipboardHistory` + DPAPI 加密落盘 + 按需 `Windows.Media.Ocr`）。
    - **4 处沙箱权限同步**与远程隔离：新增敏感权限 `sys.notify`、`sys.media`、`sys.audio`、`sys.quickSettings`、`clipboard.history`（同步至 `manifest.ts`、`schemas.ts`、`sandbox-host.ts` `METHOD_PERMISSION_MAP` 与 `handlePluginCall()` 白名单，禁止插件调用 `*.configure` / `nativeSystem.*`）；`RemoteBridgeService` 禁止上述前缀并默认剥离 `source === 'windows'` 系统通知。
    - **退役遗留组件**：已删除 `packages/host-kernel/native/tray-bridge.c`、`out/native/sa-tray-bridge.exe` 与 `packages/host-kernel/src/services/system-tray-matcher.ts`；`trayBackend: 'uia-legacy'` 返回 `tray_bridge_retired`。
- **第三方插件安全黑名单**：`bundle-security.ts`、`jit-compiler.ts` 与 `scripts/superagent-pack.mjs` 中的 `'koffi'` 禁用项永久保留（`pnpm-workspace.yaml` 已移除残留 `koffi: true`）。

---

## 六、宿主核心 RPC 命名空间汇总

| 命名空间 | 注册模块 | 代表方法 |
| :--- | :--- | :--- |
| `gateway.*` / `bus.*` | `ipc-gateway.ts` | `gateway.listMethods`、`bus.publish`、`bus.listTopics` |
| `config.*` / `scene.*` / `storage.*` / `fs.*` | `config-patch.ts` | `config.getMerged`、`config.setPluginEnabled`、`config.rollbackPatch`、`scene.load/save`、`storage.*`、`fs.*` |
| `inspect.*` | `inspect-host.ts` | 运行时自省快照查询 |
| `sandbox.*` / `permission.*` / `bundleImport.*` / `plugin.*` | `sandbox-host.ts` | `sandbox.listPlugins`、`sandbox.killPlugin/restartPlugin/destroyPlugin`、`sandbox.tier2.*`、`permission.respond`、`bundleImport.respond`、`plugin.exportDeskp/exportDeskpV2/importDeskp` |
| `os.*` / `clipboard.*` | `os-bridge.ts`、`bootstrap.ts` | `os.scanApps`、`os.getAppIcons`、`os.launchApp`、`os.searchFiles`、`os.listWindowsEnriched`、`os.focusWindow/closeWindow/moveWindow`、`os.attachDesktop/detachDesktop`、`os.setTaskbarMode`、`os.listTrayItems/invokeTrayItem/openTrayItemContextMenu/reportTrayItemRects`、`clipboard.readText/writeText` |
| `edgeDock.*` | `edge-dock-manager.ts` | `edgeDock.list/getState/open/collapse/setPinned/pointerEnter/pointerLeave/updateDynamicHeight` |
| `notifications.*` | `notification-center.ts` | `notifications.getState/dismiss/dismissAll/clearHistory/setFolded/toggleDrawer/openHistory/triggerAction` |
| `nativeSystem.*` / `sysNotify.*` / `media.*` / `audio.*` / `quickSettings.*` / `clipboardHistory.*` | `native-system-services.ts` | 各子系统开关配置（仅宿主内部）、Windows 通知读取/激活/清除、SMTC 媒体控制、CoreAudio 混音、快速设置与加密剪贴板历史/OCR |
| `shell.*` | `bootstrap.ts` | `shell.syncTheme`、`shell.getAppearance/setAppearance`、`shell.openAgentSettings`、`shell.toggleEditMode`、`shell.getExternalEdgeDrawers`、`shell.rebootHost`、`shell.openRecovery`、`shell.exitPanicMode`、`shell.quit` |

- **宿主运行时依赖扩展（`types.ts` / `bootstrap.ts`）**：`AgentServiceContract` 新增 `openSessionPane` 与 `openSessionFilePane` 支撑用户主动打开动态分栏（已移除 `AgentTool.requiresUiSession?`）；`HostRuntimeDeps` 新增可选 `resizeImageForRemote`（`bootstrap.ts` 基于 Electron `nativeImage` 实现，PNG/WebP 优先 `toPNG()` 保透明通道，超预算回退 JPEG `[85, 72, 58]`），以及语音底座注入项 `secretCipher`、`openExternal`、`registerVoiceEscapeShortcut`、`unregisterVoiceEscapeShortcut`、`canDeliverToActiveAgentComposer`（接 `evaluateCanDeliverToActiveAgentComposer`），确保 `builtin-plugins` 零 `electron` 依赖并支撑单测 mock；`toggleOverlayView` 接受 `OverlayViewContext`（含 `LauncherOverlayContext`）。

---

## 七、相关设计文档与测试

- [`../01-微内核与配置架构.md`](../01-微内核与配置架构.md)
- [`../02-插件体系与预构建Bundle.md`](../02-插件体系与预构建Bundle.md)
- [`../04-窗口管理与OS底层接管.md`](../04-窗口管理与OS底层接管.md)
- [`../06-多显示器屏幕支持.md`](../06-多显示器屏幕支持.md)
- [`../10-边缘贴边挂载与下拉插件.md`](../10-边缘贴边挂载与下拉插件.md)
- [`../15-路由通知中心与顶部下拉通知窗.md`](../15-路由通知中心与顶部下拉通知窗.md)
- [`../19-Rust原生底座与Windows外壳深度接管方案.md`](../19-Rust原生底座与Windows外壳深度接管方案.md)
- [`../21-语音输入与DeepSeek登录转写方案.md`](../21-语音输入与DeepSeek登录转写方案.md)
- [`../../tests/host-cordis-kernel.test.ts`](../../tests/host-cordis-kernel.test.ts)
- [`../../tests/phase34-voice-asr.test.ts`](../../tests/phase34-voice-asr.test.ts)
- [`../../tests/native-core-transport.test.ts`](../../tests/native-core-transport.test.ts)
- [`../../tests/sandbox-and-os-bridge.test.ts`](../../tests/sandbox-and-os-bridge.test.ts)
- [`../../tests/phase7-prebuilt-bundle.test.ts`](../../tests/phase7-prebuilt-bundle.test.ts)
- [`../../tests/phase30-router-notifications.test.ts`](../../tests/phase30-router-notifications.test.ts)
