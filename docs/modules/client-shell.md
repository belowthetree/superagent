# `packages/client-shell` 模块参考

[← 返回架构总览](../README.md)

## 一、模块定位与依赖

`@superagent/client-shell`（源码目录：`packages/client-shell`）是 Electron 渲染进程主壳应用，基于 React 19、Tailwind CSS v4 与客户端 Cordis 微内核（`@deepseek-ai/cordis`）。单一渲染包通过 URL Hash 识别 12 类 `WindowRole`，并按角色动态懒加载 `@superagent/builtin-plugins/client/*` 与自身合成器组件，避免非聊天窗口加载 KaTeX 等重型依赖。

- **Workspace 依赖**：`@superagent/shared`（构建期经别名指向 `packages/shared/src/client.ts`）、`@superagent/builtin-plugins`。
- **关键外部依赖**：`@deepseek-ai/cordis`、`react`、`react-dom`、`lucide-react`、`katex`。

---

## 二、目录与文件结构

```text
packages/client-shell/
├── package.json
├── index.html
└── src/
    ├── main.tsx                        # React 根挂载、ClientKernel 初始化与卸载清理
    ├── styles.css                      # Tailwind CSS v4 入口与全局样式 Token 基础
    ├── client-kernel.ts                # HostRpcService 与 Client Cordis Context
    ├── window-hash.ts                  # Hash 查询参数解析器（displayId/topbarMode/pluginId/tab）
    ├── desktop-blank-click.ts          # 空白桌面点击显隐桌面防误触纯逻辑
    ├── App.tsx                         # 按 WindowRole 分发 12 类视图与合成器编排
    ├── recovery/
    │   └── RecoveryApp.tsx             # 紧急恢复模式界面（#recovery）
    └── compositor/
        ├── canvas-store.ts             # Scene Graph 状态、版本迁移、网格吸附与主题同步
        ├── shell-slots.ts              # 8 个 Tier 0 壳层 UI 插件动态开关注册表
        ├── theme-engine.ts             # CSS --desk-* Token 应用、View Transitions 切换与广播
        ├── iframe-slot.tsx             # Tier 1 iframe 沙箱宿主与 postMessage 分发
        ├── tier2-slot.tsx              # Tier 2 原生 WebContentsView 占位与几何同步
        ├── edit-overlay.tsx            # 桌面编辑态检视面板（属性 Schema 调参与主题）
        ├── health-monitor.tsx          # 插件健康状态、重启/熔断/挂起测试面板
        ├── permission-modal.tsx        # 插件敏感权限授权弹窗与 .deskp 导入确认框
        ├── edge-dock-app.tsx           # #edge-dock 窗口宿主（承载插件或内置通知抽屉）
        ├── notification-edge-drawer.tsx # 顶部下拉通知抽屉（倒计时、常驻、展开、历史与操作）
        ├── parked-window-app.tsx       # #parked-window 右上角挂起小窗预览宿主
        ├── tray-popup-app.tsx          # #tray-popup 系统托盘横排弹层与图标物理矩形上报
        └── trial-sandbox-runner.tsx    # AI 造挂件 1500ms 隐藏试挂载执行器
```

---

## 三、核心机制说明

### 1. 客户端 Cordis 微内核（`client-kernel.ts`）

`createClientKernel()` 创建浏览器端 `Context` 并挂载 `HostRpcService`（提供 `ctx.rpc`）：

- 封装 `window.deskHost`（缺失时提供抛出错误的回退桥，保证单元测试或异常加载不崩溃）。
- **按需事件订阅**：初始化时立即上报空订阅集阻止无关广播；新增事件监听时立即调用 `setSubscribedEvents()`，防止紧随其后的 `invoke` 触发事件漏收。
- **微任务合并退订**：监听器清空时通过 `queueMicrotask` 合并退订上报，避免 React `StrictMode` 挂载-卸载-重挂载产生多余 IPC 往返。
- **热重启自愈**：监听到宿主全局广播 `host:rebooted` 时，清空已同步标记并立即重新上报本窗口的当前订阅集。

### 2. 多角色窗口路由与懒加载（`App.tsx` + `window-hash.ts`）

`parseWindowHashParams()` 解析 `#<role>?displayId=...&topbarMode=...&pluginId=...&tab=...`，`App.tsx` 通过 `React.lazy()` 按需加载对应组件，并由 `LazyChunkErrorBoundary` 提供局部错误隔离与重试按钮：

| 窗口角色 | 懒加载主要模块 | 说明 |
| :--- | :--- | :--- |
| `desktop` | `WallpaperPlugin`、`IframeSlot`、`Tier2Slot`、`EditInspector` | 每屏桌面画布；`desktop-blank-click.ts` 判定空白左键单击显隐桌面并规避拖拽/刚关浮层误触 |
| `topbar` | `StatusBarPlugin` | 每屏顶栏状态栏（支持 `topbarMode`: `full \| minimal \| none`） |
| `overlay` | `LauncherPlugin`、`LaunchpadPanel`、`AgentPanel`、`WindowSwitcherPlugin`、`SnapPreviewOverlay`、`FocusBorderOverlay`、`DeckHudOverlay`、`HealthMonitor`、`TrialSandboxRunner`、`PermissionModal`、`BundleImportModal` | 透明覆盖层，按激活视图切换 `setOverlayInteractive` 鼠标穿透 |
| `agent-home` | `AgentHomeShell` | 智能优先模式常驻智体主页与路由查看器 |
| `agent-settings` | `AgentSettingsPanel` | 独立智体设置窗口，支持通过 `?tab=` 直达指定标签页；未带 `tab` 时由面板按 `localStorage`（`sa.agent.settings.lastTab`）恢复上次停留的页签 |
| `explorer` | `FileExplorerWindow` | 独立三栏文件浏览器牌堆窗口 |
| `edge-dock` | `EdgeDockApp`（内置槽位转入 `NotificationEdgeDrawer`） | 顶部贴边自动隐藏抽屉窗 |
| `parked-window` | `ParkedWindowApp` | 右上角挂起小窗预览宿主（配合宿主 Win32 DWM 实时缩略图） |
| `tray-popup` | `TrayPopupApp` | 系统托盘横排弹层（双源展示第三方代理图标与系统区图标，并经 `shell.reportTrayPopupItemRects` 上报图标物理矩形供 `Shell_NotifyIconGetRect` 使用） |
| `overlay-dock` | `OverlayDockApp` | 智能叠加模式底部统一任务栏 Dock（取代下方 Windows 任务栏，整合语音、设置、文件、聊天、路由、搜索、`PluginsPopover`、通知、稳定排序外部窗口列表、系统托盘溢出与退出按钮；无 `#desktop` 时主动发心跳并托管隐藏 `TrialSandboxRunner`） |
| `widget-window` | `WidgetWindowApp` | 智能叠加模式独立无边框紧凑挂件小窗（承载 Tier 1 `IframeSlot` / Tier 2 `Tier2Slot`、悬停标题条、图钉置顶与右下角缩放） |
| `recovery` | `RecoveryApp` | 紧急恢复中心 |

---

## 四、合成器组件清单（`compositor/*`）

| 文件 | 核心职责 |
| :--- | :--- |
| `canvas-store.ts` | 管理 `SceneGraph` 加载、防抖保存（`lastLocalSaveJsonRef` 跳过自身回显的 `scene:updated`）、旧版场景迁移（如 v2→v3 解除画布与窗口平铺耦合）、网格吸附及多屏节点归属过滤；拖拽期间在 `App.tsx` 中通过内联 `transform` 移动，仅释放时提交几何状态。 |
| `shell-slots.ts` | 维护 8 个 Tier 0 壳层插件插槽（`wallpaper`、`statusbar`、`launcher`、`window-switcher`、`focus-border`、`snap-preview`、`agent`、`file-explorer`），监听 `config:patch-changed` 与 `host:rebooted` 动态热重载开关与配置。 |
| `theme-engine.ts` | 将 `ThemeTokens` 的 `--desk-*` 变量与 `data-desk-theme` 写入 `document.documentElement`，支持 `View Transitions API` 交叉淡入（自动跳过重复 Token 与 `prefers-reduced-motion`），并向 `IframeSlot` 广播主题更新。 |
| `iframe-slot.tsx` | 挂载 `plugin://<pluginId>/` Tier 1 挂件及 L2 路由自定义详情槽位（`mode: 'router-detail'`），维护基于 `WeakMap<Window, handler>` 的全局 `postMessage` 路由，代理调用宿主 RPC 并提供 AI 修复/重启/销毁入口。 |
| `tier2-slot.tsx` | 为 Tier 2 原生 `WebContentsView` 提供 DOM 占位、遮挡隐藏（编辑态/弹窗/浮层开启时）与 `syncBounds()` 主动同步（弥补 `ResizeObserver` 无法感知 `transform` 位移的限制）。 |
| `edit-overlay.tsx` | 自由编辑态下的 `EditInspector` 属性与主题调参面板，根据插件 `propsSchema` 动态生成控件。 |
| `health-monitor.tsx` | 插件健康监控面板（心跳状态、错误诊断、重启、销毁、Tier 2 挂起测试）。 |
| `permission-modal.tsx` | `PermissionModal`（敏感权限单次/持久授权）与 `BundleImportModal`（`.deskp` 导入风险确认）。 |
| `edge-dock-app.tsx` | `#edge-dock` 窗口外壳：根据 `pluginId` 分发至 `NotificationEdgeDrawer` 或 Tier 1/2 贴边插件，动态同步鼠标穿透与图钉/收起操作。 |
| `notification-edge-drawer.tsx` | 路由通知顶部下拉抽屉：渲染短暂倒计时进度条、悬停暂停、常驻通知、多行展开、历史列表与通知按钮动作；通过 `ResizeObserver` 动态回传抽屉高度至宿主 `edgeDock`。 |
| `parked-window-app.tsx` | `#parked-window` 卡片框，接收 `parked:state` 事件并同步 DWM 实时缩略图占位区域与聚焦态高亮环。 |
| `tray-popup-app.tsx` | `#tray-popup` 横排托盘弹层，订阅 `tray-popup:state` / `os:tray-updated`，渲染 `flashing` / `isSelf` 标记并通过 `shell.reportTrayPopupItemRects` 回报图标物理屏幕矩形。 |
| `overlay-dock-app.tsx` | `#overlay-dock` 底部统一任务栏 Dock 与 `PluginsPopover`（沿用 `DeckDockBar` 度量，左侧固定功能区 + 中间外部/最小化窗口稳定图标栏 + 右侧 `⌃` 系统托盘溢出与退出按钮；含 `edge-dock` 展开态标记、`canvas-widget` 小窗总开关/显隐/置顶/重置居中/AI 魔改/新建小窗与上限提示），无 `#desktop` 时负责上报心跳与挂载隐藏 `TrialSandboxRunner`。 |
| `widget-window-app.tsx` | `#widget-window` 独立紧凑挂件小窗外壳（置底态 zero shadow，置顶态单层 `desk-popover`），悬停顶部拖拽标题条与缩放手柄回写 `widgetWindow.updateBounds`。 |
| `trial-sandbox-runner.tsx` | 在隐藏沙箱中试挂载 AI 新生成或修复的挂件源码并上报 `agent.reportTrialResult`。 |

---

## 五、恢复界面（`recovery/RecoveryApp.tsx`）

在看门狗超时自动回滚或用户按下 `Ctrl + Alt + Shift + Esc` 进入恢复态时展示，提供：
- 拉取并显示 `shell.getRecoverySnapshot` 与 `sandbox.listPlugins`。
- 一键回滚 `desk.patch.yml`（`config.rollbackPatch`）。
- 一键进程内热重启 Cordis 微内核（`shell.rebootHost`）。
- 逐插件排查、重启或销毁。

---

## 六、与上下游模块交互

- **Preload 桥接**：[`./preload.md`](./preload.md)（消费 `window.deskHost`）。
- **宿主网关与沙箱**：[`./host-kernel.md`](./host-kernel.md)（调用 `config.*`、`scene.*`、`sandbox.*`、`edgeDock.*`、`notifications.*`、`wm.*`、`shell.*` 等 RPC）。
- **UI 插件实现**：[`./builtin-plugins.md`](./builtin-plugins.md) 与 [`./agent-and-router.md`](./agent-and-router.md)（按角色懒加载）。

---

## 七、相关设计文档与测试

- [`../01-微内核与配置架构.md`](../01-微内核与配置架构.md)
- [`../03-桌面合成器与交互体验.md`](../03-桌面合成器与交互体验.md)
- [`../15-路由通知中心与顶部下拉通知窗.md`](../15-路由通知中心与顶部下拉通知窗.md)
- [`../../tests/perf-review-regressions.test.ts`](../../tests/perf-review-regressions.test.ts)
- [`../../tests/phase12-edge-dock.test.ts`](../../tests/phase12-edge-dock.test.ts)
- [`../../tests/phase30-router-notifications.test.ts`](../../tests/phase30-router-notifications.test.ts)
