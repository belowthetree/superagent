# `packages/builtin-plugins` 骨架与桌面交互插件参考

[← 返回架构总览](../README.md)

## 一、模块定位与依赖

`@superagent/builtin-plugins`（源码目录：`packages/builtin-plugins`）集中承载官方内置的所有 **宿主能力服务插件**、**客户端 UI 组件** 及 **内置 Tier 1/2 示例挂件**。包内另外两大重型子系统分别拆分为独立文档：

- **LLM 路由、统一桌面智体、多路由编排与查看器**：详见 [`./agent-and-router.md`](./agent-and-router.md)。
- **PC 远程连接网桥（`plugin-remote-bridge`）**：详见 [`./remote-bridge-and-protocol.md`](./remote-bridge-and-protocol.md)。

- **Workspace 依赖**：`@superagent/shared`、`@superagent/remote-protocol`（开发/类型期引用 `@superagent/host-kernel` 契约）。
- **关键外部依赖**：`@deepseek-ai/cordis`、`ai` / `@ai-sdk/*`、`@agentclientprotocol/sdk`、`@modelcontextprotocol/sdk`、`ws`、`uqr`、`react`、`lucide-react`、`react-markdown` / `rehype-katex` / `katex` / `lowlight`。

---

## 二、包骨架与按角色拆包机制

```text
packages/builtin-plugins/
├── package.json              # 导出 "." / "./host" / "./client" / "./client/*"
└── src/
    ├── index.ts              # 聚合入口
    ├── host.ts               # registerBuiltinHostPlugins(ctx)：宿主端服务与示例挂件注册编排
    ├── client.ts             # 全量客户端导出（便于测试与类型引用）
    ├── i18n.tsx              # I18nProvider / useI18n（默认 zh-CN 保障 SSR 单测一致）
    ├── motion.ts             # MOTION_EXIT_MS (140ms) 与 usePresence / usePrefersReducedMotion
    ├── client/               # 13 个细粒度角色分包入口（供 client-shell React.lazy 按需加载）
    │   ├── core.ts           # motion + i18n 基础运行库
    │   ├── wallpaper.ts
    │   ├── statusbar.ts
    │   ├── deck-hud.ts
    │   ├── launcher.ts
    │   ├── launchpad.ts
    │   ├── window-switcher.ts
    │   ├── snap-preview.ts
    │   ├── focus-border.ts
    │   ├── file-explorer.ts
    │   ├── agent-home.ts     # 按需引入 katex/dist/katex.min.css
    │   ├── agent-panel.ts    # 按需引入 katex/dist/katex.min.css
    │   └── agent-settings.ts
    ├── plugin-window-manager/
    ├── plugin-window-switcher/
    ├── plugin-file-explorer/
    ├── plugin-launcher/
    ├── plugin-launchpad/
    ├── plugin-statusbar/
    ├── plugin-wallpaper/
    ├── plugin-deck-hud/
    ├── plugin-focus-border/
    ├── plugin-snap-preview/
    ├── plugin-clock-note/    # 内置 Tier 1 示例挂件（builtin.clock-note）
    ├── plugin-tier2-demo/    # 内置 Tier 2 示例挂件（builtin.tier2-monitor）
    ├── plugin-llm-router/    # 见 ./agent-and-router.md
    ├── plugin-agent/         # 见 ./agent-and-router.md
    └── plugin-remote-bridge/ # 见 ./remote-bridge-and-protocol.md
```

### 宿主端装配（`src/host.ts`）

`registerBuiltinHostPlugins(ctx)` 读取合并后的配置（`ctx.configPatch.getMerged()`），严格按依赖顺序并遵循 `plugins.<id>.enabled` 开关注册：

1. `plugin-llm-router` → 提供 `ctx.llm`。
2. `plugin-agent`（依赖 `ctx.llm`）→ 提供 `ctx.agent`，并连带挂载 `AgentRouterService`（`ctx.agentRouter`）与 `RemoteBridgeService`（`ctx.remoteBridge`，默认关闭）。
3. `plugin-window-manager`（依赖 `ctx.osBridge`）→ 提供 `ctx.wm`。
4. `plugin-window-switcher`（依赖 `ctx.osBridge`）→ 提供 `ctx.switcher`。
5. `plugin-file-explorer`（依赖 `ctx.osBridge`）→ 提供 `ctx.explorer`。
6. 调用 `ctx.sandboxHost.registerPlugin()` 注册内置示例挂件：`builtin.clock-note`（Tier 1，默认启用）与 `builtin.tier2-monitor`（Tier 2，默认禁用）。

> **说明**：原顶部下拉演示插件 `builtin.edge-drawer-demo` 已从代码中移除，顶部下拉演示能力已由内置通知中心槽位（`builtin.router-notifications`）取代。

---

## 三、桌面交互与窗口插件清单

| 插件目录 | 端归属 | 宿主服务 / RPC | 核心文件与职责 |
| :--- | :--- | :--- | :--- |
| `plugin-window-manager` | Host | `ctx.wm` / `wm.*` | `host.ts`：封装 `WindowLayoutManager`、可插拔布局策略（`wm.listStrategies`）、Dwindle/Deck 配置、窗口规则、跨屏移窗、`Win+Q` 循环置底切换（`wm.cycleWindowToBottom`）、挂起小窗聚焦/切换、桌面图层模式（`wm.setDesktopLayerMode` / `cycleDesktopLayer`）与焦点高亮框状态节流广播。 |
| `plugin-window-switcher` | Host + Client | `ctx.switcher` / `switcher.*` | `host.ts`：封装 `WindowSwitcherController`（4 列、`showDelayMs = 95ms`、异步图标补全、平铺模式遵循 Alt+Tab 抑制）。`WindowSwitcherPlugin.tsx`：切换器卡片网格 UI。 |
| `plugin-file-explorer` | Host + Client | `ctx.explorer` / `explorer.*` | `host.ts`：磁盘枚举、带 TTL/LRU（上限 64、5s）的目录列表缓存、文本/Markdown/图片/音视频预览（媒体走 `sa-preview://`）、打开/定位/新建文件夹与文件/重命名/移至回收站、系统文件剪贴板剪切复制粘贴、ZIP 压缩/解压、打开方式、在终端打开、属性、原生右键菜单（经 `sa-shell-context.exe`）与首帧揭幕握手（`explorer.notifyReady`）。UI：`FileExplorerWindow.tsx`（支持 `deferUntilInitialized` 预水合与 `onReady` 回调）、`DriveTreePane.tsx`、`MillerColumn.tsx`、`FilePreviewPane.tsx`、`ExplorerContextMenu.tsx`、`explorer.css`。 |
| `plugin-launcher` | Client | 调用 `os.*`、`wm.*`、`agent.*`、`router.*` | `LauncherPlugin.tsx` 与 `providers.ts`：macOS 风格 Spotlight 搜索框，聚合安全计算器、应用检索（含原生图标）、已开窗口、文件搜索与快捷系统命令；支持 `Ctrl + Enter` 直达默认搜索路由。 |
| `plugin-launchpad` | Client | 调用 `os.scanApps` / `launchApp` / `wm.*` | `LaunchpadPanel.tsx` 与 `navigation.ts`：分页应用启动台（默认每页 28 项，按视口宽度自适应 4/5/7 列）及完整方向键跨页导航纯函数 `stepLaunchpadGridNavigation`，底部复用 `DeckDockBar` 胶囊。 |
| `plugin-statusbar` | Client | 订阅 `wm` / `notifications` / `shell` | `StatusBarPlugin.tsx`：每屏顶栏状态栏（支持 `full \| minimal \| none`），展示工作区/布局切换、活跃窗口、系统状态与主屏通知铃铛历史入口。 |
| `plugin-wallpaper` | Client | 订阅主题与场景配置 | `WallpaperPlugin.tsx`：桌面壁纸与背景图层渲染。 |
| `plugin-deck-hud` | Client | 订阅 `wm` Deck 状态 | `DeckHudOverlay.tsx`：智能优先模式翻页/阶段 HUD 提示层，导出共用 `DeckDockBar` 底栏胶囊组件（供 `DeckHudOverlay` 与 `LaunchpadPanel` 复用）。 |
| `plugin-focus-border` | Client | 订阅 `wm` 焦点框事件 | `FocusBorderOverlay.tsx`：平铺/活动窗口高亮边框覆盖层。 |
| `plugin-snap-preview` | Client | 订阅拖拽吸附状态 | `SnapPreviewOverlay.tsx`：拖拽窗口到屏幕边缘时的半透明吸附分区预览。 |
| `plugin-clock-note` | Builtin Tier 1 | 经 `sandbox:rpc` | `index.ts`：定义 `builtin.clock-note` 清单与 TSX 源码，经 `JitCompilerService` 内存编译并在 `plugin://` `iframe` 中挂载。 |
| `plugin-tier2-demo` | Builtin Tier 2 | 经 `sandbox:rpc` + `utilityProcess` | `index.ts`：定义 `builtin.tier2-monitor` 清单、TSX 前端与 `hostJs` 后台脚本，用于验证 `WebContentsView` + `utilityProcess` 隔离与卡死熔断。 |

---

## 四、与上下游模块交互

- **宿主接口契约**：[`./host-kernel.md`](./host-kernel.md)（实现 `WindowManagerServiceContract`、`WindowSwitcherServiceContract`、`FileExplorerServiceContract`、`LlmServiceContract`、`AgentServiceContract`、`AgentRouterServiceContract`、`RemoteBridgeServiceContract`）。
- **渲染器按需加载**：[`./client-shell.md`](./client-shell.md)（通过 `@superagent/builtin-plugins/client/*` 动态 `import()`，仅聊天入口加载 KaTeX CSS）。
- **跨插件共享契约**：[`./shared.md`](./shared.md)。

---

## 五、相关设计文档与测试

- [`../02-插件体系与预构建Bundle.md`](../02-插件体系与预构建Bundle.md)
- [`../03-桌面合成器与交互体验.md`](../03-桌面合成器与交互体验.md)
- [`../04-窗口管理与OS底层接管.md`](../04-窗口管理与OS底层接管.md)
- [`../08-智能优先模式.md`](../08-智能优先模式.md)
- [`../09-文件浏览器插件.md`](../09-文件浏览器插件.md)
- [`../../tests/phase6-pluginization.test.ts`](../../tests/phase6-pluginization.test.ts)
- [`../../tests/phase10-agent-deck.test.ts`](../../tests/phase10-agent-deck.test.ts)
- [`../../tests/phase11-file-explorer.test.ts`](../../tests/phase11-file-explorer.test.ts)
- [`../../tests/launchpad-navigation.test.ts`](../../tests/launchpad-navigation.test.ts)
- [`../../tests/window-switcher.test.ts`](../../tests/window-switcher.test.ts)
