# `packages/shared` 模块参考

[← 返回架构总览](../README.md)

## 一、模块定位与依赖

`@superagent/shared`（源码目录：`packages/shared`）是整个 Monorepo 的**零 Workspace 依赖底层契约与纯算法库**。它集中维护所有跨进程共享的类型定义、Zod 校验 Schema、插件清单规范、桌面布局算法、多显示器坐标计算、智能优先模式状态机、智体/路由/远程协议常量及国际化辅助函数。

- **Workspace 依赖**：无。
- **外部依赖**：`zod`（用于主进程/测试侧运行时校验）。
- **双出口设计**：
  - `src/index.ts`（`.`）— 导出 `./client` 与 `./schemas`，供主进程（`host-kernel`）、Preload、测试脚本与工具链使用。
  - `src/client.ts`（`./client`）— 仅导出类型与纯算法模块，**不包含 `zod` Schema 实现**。[`../../electron.vite.config.ts`](../../electron.vite.config.ts) 的 `rendererAliases` 将渲染端 `@superagent/shared` 映射到此入口，以缩减渲染包体积。
  - 同时支持按子路径导入（`"./*": "./src/*.ts"`）。

---

## 二、目录与文件结构

```text
packages/shared/
├── package.json
└── src/
    ├── index.ts              # 完整出口（client.ts + schemas.ts）
    ├── client.ts             # 渲染端轻量出口（不含 schemas.ts）
    ├── manifest.ts           # 插件分级、MountMode、权限枚举与 shared-runtime 映射
    ├── deskp-bundle.ts       # .deskp v1/v2 包结构、签名哈希规范化与安全白名单
    ├── schemas.ts            # 全量 Zod 运行时校验 Schema
    ├── rpc-protocol.ts       # 12 类 WindowRole、DeskHostBridge、SandboxBridge 与 iframe 消息帧
    ├── scene-schema.ts       # 布局模式（含 smart-overlay）、扁平主题预设（flat-light/flat-dark）、Appearance 与 SceneGraph
    ├── smart-overlay.ts      # 智能叠加模式纯类型、常量、抽屉镜像状态机与 Dock/小窗几何算法（零 zod）
    ├── icon-colors.ts        # 桌面与渲染端统一语义图标色映射
    ├── i18n.ts               # zh-CN / en-US 语言模式与系统语言解析
    ├── dwindle-tree.ts       # Hyprland Dwindle BSP 平铺树、网格/单窗与吸附区域计算
    ├── deck-layout.ts        # 智能优先模式（agent-deck）5 阶段状态机、镜像方向与挂起槽位计算
    ├── display.ts            # 混合 DPI 多显示器指标、稳定键、工作区换算与跨屏导航
    ├── focus-border.ts       # 焦点高亮框物理/DIP 矩形与裁切布局计算
    ├── window-rules.ts       # 窗口匹配规则与多窗口主从进程组 leader 评分
    ├── edge-dock.ts          # 顶部贴边自动隐藏槽位尺寸常量与几何布局函数
    ├── notification.ts       # 通知中心常量、限流、状态结构与最高等级计算
    ├── explorer.ts           # 文件浏览器磁盘、目录项、排序与预览数据结构
    ├── fuzzy-match.ts        # 零依赖统一模糊匹配评分（精确/前缀/边界/子串/DP子序列/单拼写容错）
    ├── spotlight-math.ts     # Spotlight 安全数学表达式求值器
    ├── agent.ts              # 统一智体运行时、会话、会话组、工具风险、审批、图片附件、用量与 openPaneCount 契约
    ├── session-pane.ts       # 会话动态分栏纯类型、常量、ID 正则、文件链接解析、外链图剥离与布局阈值辅助（零 zod / node:* / DOM）
    ├── session-pane-diff.ts  # 零依赖多文件 Unified/Split Diff 解析、LCS 行对齐与词级高亮（桌面与移动端复用）
    ├── voice.ts              # 语音输入与 DeepSeek 登录/转写纯契约、WAV 编码/校验与配置规范化（零 zod / node:* / DOM）
    ├── router.ts             # 多路由 Agent、8 埋点 Hook、作用域、触发器、技能与查看器契约
    └── remote.ts             # 远程权限白名单（9 项）、预设、端点类型与中继配置契约
```

---

## 三、分组机制说明

### 1. 协议、清单与校验

| 文件 | 关键导出与职责 |
| :--- | :--- |
| `manifest.ts` | 定义 `PluginTier`（`0 \| 1 \| 2`）、`PluginBuildMode`（`'source-jit' \| 'prebuilt-bundle'`）、`MountMode`（`'canvas-widget' \| 'edge-dock' \| 'floating-window' \| 'overlay' \| 'headless'`）、`HOST_SDK_PROTOCOL_VERSION = 1`、`DEFAULT_HOST_VERSION = '0.10.0'`、`SHARED_RUNTIME_EXTERNALS`（映射 `react`、`react/jsx-runtime`、`react-dom/client`、`lucide-react` 至 `plugin://shared-runtime/*`），以及 `PLUGIN_PERMISSIONS`（11 项，含 `router.trigger.emit` / `router.read` / `router.manage`）和 `SENSITIVE_PERMISSIONS`。 |
| `deskp-bundle.ts` | 定义 `.deskp` v2 `DeskpBundleV2` 与 `DeskpSignature`，导出 `SAFE_TIER2_HOST_BUILTINS`（Tier 2 `utilityProcess` 白名单 Node 内建模块）、`canonicalStringify`、`buildDeskpV2HashInput` 与 `isValidAssetRelPath` / `normalizeAssetRelPath` 防路径穿越辅助函数。 |
| `schemas.ts` | 集中提供 `DeskPluginManifestSchema`、`DeskpPackageSchema`、`DeskpBundleV2Schema`、`SceneGraphSchema`、`EdgeDockConfigSchema`、`WindowRuleListSchema`、`DesktopNotificationSchema`、`SafeHttpUrlSchema`、`GitLocalTriggerConfigSchema`、`GithubRepoTriggerConfigSchema`，以及语音与 DeepSeek Platform 双层信封 Schema（`VoiceConfigSchema`、`VoiceConfigPatchSchema`、`VoiceBeginSessionRequestSchema`、`VoiceTranscribeRequestSchema`、`VoiceDeliverRequestSchema`、`DeepSeekAsrResponseSchema`、`DeepSeekPlatformEnvelopeSchema`、`DeepSeekAuthInitBizDataSchema`、`DeepSeekAuthExchangeBizDataSchema`、`DeepSeekUserCurrentBizDataSchema`、`DeepSeekUserSummaryBizDataSchema`）等 Zod 校验器。 |
| `rpc-protocol.ts` | 定义 12 类 `WindowRole`（`desktop`、`topbar`、`overlay`、`recovery`、`agent-home`、`agent-settings`、`explorer`、`edge-dock`、`parked-window`、`tray-popup`、`overlay-dock`、`widget-window`）、RPC 帧（`RpcRequest` / `RpcResponse` / `RpcEventFrame`）、`DeskBundleConfig` / `DeskPatchConfig` / `MergedDeskConfig`（含 `voice` 与 `smartOverlay` 配置段）、Preload 桥契约 `DeskHostBridge` / `SandboxBridge`，以及 Tier 1 `iframe` 双向 `postMessage` 帧（`IframeToHostMessage` / `HostToIframeMessage`）。 |
| `smart-overlay.ts` | 定义智能叠加模式（`smart-overlay`）纯类型、默认常量（默认 `bottom-center` / `always-visible` / `size: 48` / `hideOnMaximized: true` 取代下方 Windows 任务栏）及零依赖算法：`normalizeSmartOverlayConfig`（支持 `pagerSide: null` 继承 `deck.pagerSide`）、`reduceOverlayDrawerNavigation`、`computeOverlayDockBoundsDip`、`computeOverlayBottomAppBarHeightDip`、`buildStableOverlayDockWindows`、`hasMaximizedWindowOnDisplay`、`isCursorInDockRevealZone`、`computeRetractedHandleRectDip` 与 `clampWidgetWindowRectDip`；经 `client.ts` 与 `index.ts` 双出口导出（不含 `zod`）。 |

### 2. 场景图、外观与国际化

| 文件 | 关键导出与职责 |
| :--- | :--- |
| `scene-schema.ts` | 定义 `CanvasLayoutMode`（`'grid' \| 'free' \| 'tiling' \| 'monocle'`）、`PerMonitorLayoutMode`（不含 `'smart-overlay'`）、`LayoutMode`（含 `'agent-deck'` 与 `'smart-overlay'`）及 `isSmartOverlayMode` / `isPerMonitorLayoutMode`；`SceneNode` 支持可选 `overlayPinned?: boolean`；`ThemePresetId` 当前为 `'flat-light' \| 'flat-dark'`（旧版 `'neumorph-light' \| 'neumorph-dark' \| 'glass-dark' \| 'glass-light'` 保留为 `LegacyThemePresetId` 仅用于场景迁移）；`THEME_PRESETS` 提供纯色表面、1px 描边与石墨近黑强调色的 CSS `--desk-*` 变量表；同时包含 `AppearanceConfig`、`DEFAULT_SCENE_GRAPH`、`findFreeRect`、`snapRectToGrid` 与多屏节点归属辅助函数。 |
| `i18n.ts` | 支持 `SupportedLocale = 'zh-CN' \| 'en-US'` 与 `LocaleMode = 'system' \| SupportedLocale`，提供 `normalizeLocaleMode` 与 `resolveSystemLocale`。 |

### 3. 窗口布局、多显示器与规则算法

| 文件 | 关键导出与职责 |
| :--- | :--- |
| `dwindle-tree.ts` | 实现纯逻辑 `DwindleTree` 二叉空间分割树（支持水平/垂直分割、旋转、比例调整与方向焦点导航），并导出网格/单窗/吸附区域计算函数。 |
| `deck-layout.ts` | 智能优先模式（`agent-deck`）核心算法：5 阶段 `DeckPhase`（`'home' \| 'router-viewer' \| 'deck' \| 'expanded' \| 'desktop'`）、`DeckPagerSide`（`'right' \| 'left'` 方向镜像）、`reduceDeckNavigation` 状态转移、`computeDeckLayoutPx` 阶梯牌堆坐标及 `computeDeckParkedSlotsDip` 右上角挂起小窗槽位布局。 |
| `display.ts` | 定义 `DisplayMetrics`（同时保存 DIP 与物理 px 边界、缩放因子与稳定 `displayKey`）、`MonitorMode`（`'all-managed' \| 'primary-only' \| 'custom'`）、`SecondaryTopbarMode`、`ShowDesktopScope`、跨屏相邻查找与坐标换算函数（含 `dipToPhysicalPoint`）。 |
| `focus-border.ts` | `computeFocusBorderOverlayLayout` 与 `computeFocusBorderDipRect`，用于将 Win32 物理焦点窗口框映射为覆盖层 DIP 坐标及顶栏裁切值。 |
| `window-rules.ts` | 定义 `WindowRule`、`DEFAULT_WINDOW_RULES`、`matchWindowRule`，并提供多窗口应用主从进程组归并函数 `resolveProcessGroupKey` 与 leader 评分 `scoreProcessGroupLeader`。 |

### 4. 桌面交互与工具模块

| 文件 | 关键导出与职责 |
| :--- | :--- |
| `edge-dock.ts` | 定义顶部贴边自动隐藏槽位尺寸常量（如 `EDGE_DOCK_DEFAULT_WIDTH = 400`、`EDGE_DOCK_DEFAULT_PEEK_WIDTH = 112`、`EDGE_DOCK_SLOT_GAP = 8`）、`normalizeEdgeDockConfig`、`computeTopEdgeDockLayout` 与 `isPointInRect`。 |
| `notification.ts` | 定义 `NOTIFICATION_SLOT_ID = 'builtin.router-notifications'`、`AGENT_SESSION_NOTIFICATION_ROUTER_ID = 'builtin:agent-session'`、默认/最小/最大倒计时、悬停宽限与历史上限（`50`）等常量及 `getHighestNotificationLevel`。 |
| `explorer.ts` | 定义 `ExplorerDriveInfo`、`ExplorerQuickPlace`、`ExplorerEntry`、`ExplorerDirListing`、`ExplorerSortBy` / `ExplorerSortDir` 与 `ExplorerPreviewResult`。 |
| `fuzzy-match.ts` | `fuzzyMatchScore` / `fuzzyMatchBestScore` / `fuzzyMatches` 纯算法模糊匹配与排序（含 `O(n)` 子序列预筛、词首/连续长间距兜底与受限单编辑距离拼写容错），供渲染端与主进程共享。 |
| `spotlight-math.ts` | `evaluateSpotlightMath` 纯安全表达式解析求值（不依赖 `eval` / `Function`）。 |

### 5. 智体、多路由与远程契约

| 文件 | 关键导出与职责 |
| :--- | :--- |
| `agent.ts` | 统一智体全量契约：工具风险等级（`'read' \| 'mutate' \| 'dangerous'`）、审批策略（`'strict' \| 'balanced' \| 'trusted'`）、运行时与外部 ACP/Codex 配置、会话与 `grp-...` 多 Agent 会话组、图片附件限制、上下文窗口估算、用量汇总、`AgentSettingsTab`（含 `'voice'`）、`LauncherOverlayContext` / `OverlayViewContext`（浮层打开传参防环）、`AgentSessionMeta.openPaneCount?`、`classifyToolGroup`（单一真源，已移除 `sessionUi` 分组与 `requiresUiSession`）与工具调用参数规范化。 |
| `voice.ts` | 语音输入与 DeepSeek 账号纯模块（经 `client.ts` / `index.ts` 双出口导出，零 `zod` / `node:*` / DOM）：定义 `DEFAULT_VOICE_CONFIG`、`normalizeVoiceConfig()`、`isSafeVoiceOrigin()`、`encodeWavePcm16()`、`validateWavePcm16()`（默认 `0.1s~120s`，传 `0` 支持 `46B` 纯协议边界）、`isValidBase64Audio()`，以及语音会话/凭据脱敏投影、`DeepSeekAccountState` 与 `VoiceTranscriptDeliveredEvent` 等契约。 |
| `session-pane.ts` | 会话动态分栏共享纯模块（经 `client.ts` / `index.ts` 双出口导出，零 `zod` / `node:*` / DOM）：定义分栏摘要/载荷/事件/错误码（含 `FILE_NOT_FOUND`）、Markdown 载荷 `filePath?`/`highlightLines?`/`snapshotted?`、`SessionPaneOpenFileInput`（含 `baseFilePath?`）、`SessionPaneOpenResult`、Markdown frontmatter/大纲/相对路径纯函数（`parseMarkdownFrontmatter`、`stripInlineMarkdownFormatting`、`extractMarkdownOutline`、`resolveRelativeWorkspacePath`）、聊天文件链接安全改写与解析（`CHAT_PANE_FILE_LINK_PREFIX`、`ChatFileLinkTarget`、`ChatTextFileRefSegment`、`parseChatFileLinkTarget`、`parseInlineCodeFileTarget`、`splitTextWithFileRefs`、`buildDeterministicFilePaneId`）、配额与布局阈值辅助（`resolvePaneLayoutMode`、`canUseDualPaneSplit`、`clampPaneWidthPx`）、Git Ref 正则、HTML 实体/平衡括号/引用块感知的 `stripExternalHttpImagesFromMarkdown`；配套 Zod Schema 集中于 `schemas.ts`（含 `SessionPaneOpenFileInputSchema`）。 |
| `session-pane-diff.ts` | 跨桌面与移动端复用的零依赖 Diff 与代码高亮辅助引擎：多文件 Unified Diff 解析、before/after 对比生成、Split 双侧 LCS 行对齐与词级差异高亮、`resolveLowlightLanguageName`（`lowlight.common` 扩展别名）及 `splitHastToLineTokens`（多行跨 `\n` 语法 token 切分）。 |
| `router.ts` | 定义 `DEFAULT_SEARCH_ROUTER_ID = 'router-search-default'`、`RouterTrustLevel`（`'trusted-user' \| 'untrusted-trigger'`）、5 种工作区作用域模式（`'all' \| 'explicit' \| 'tags' \| 'path-glob' \| 'owned'`）、3 种会话策略、3 种队列策略、**8 个 `RouterHookPoint`**（`router:before-trigger`、`router:before-route`、`router:before-dispatch`、`router:after-dispatch`、`router:after-run`、`router:on-error`、`router:before-command`、`router:after-command`）、技能与触发器进度契约（`DEFAULT_ROUTER_TOOL_POLICY` 与 `DEFAULT_SEARCH_ROUTER_TOOL_POLICY` 均为 `allow: ['router.*', 'widget.*', 'plugin.*']`、`includeDesktopTools: true`、`includePluginTools: true`、`includeMcpTools: false`，不含分栏工具）。 |
| `remote.ts` | 定义 **9 项 `REMOTE_PERMISSIONS`**（`host.read`、`sessions.read/write/delete`、`router.read/operate`、`notifications.read/operate`、`desktop.control`）、3 组 `REMOTE_PERMISSION_PRESETS`（`standard`、`full-sessions`、`readonly`）、默认关闭的 `DEFAULT_REMOTE_BRIDGE_CONFIG`（默认端口 `19390`）、端点分类与中继状态类型。 |

---

## 四、与上下游模块交互

- **上游依赖**：仅依赖 `zod`（仅通过 `src/index.ts` 与 `src/schemas.ts` 暴露）。
- **下游消费方**：几乎全部 Workspace 包均依赖 `@superagent/shared`（`remote-relay` 经 `@superagent/remote-protocol` 间接复用权限枚举）。

---

## 五、相关设计文档与测试

- [`../01-微内核与配置架构.md`](../01-微内核与配置架构.md)
- [`../02-插件体系与预构建Bundle.md`](../02-插件体系与预构建Bundle.md)
- [`../06-多显示器屏幕支持.md`](../06-多显示器屏幕支持.md)
- [`../08-智能优先模式.md`](../08-智能优先模式.md)
- [`../18-界面视觉统一与扁平化改造方案.md`](../18-界面视觉统一与扁平化改造方案.md)
- [`../21-语音输入与DeepSeek登录转写方案.md`](../21-语音输入与DeepSeek登录转写方案.md)
- [`../../tests/shared-scene.test.ts`](../../tests/shared-scene.test.ts)
- [`../../tests/phase34-voice-asr.test.ts`](../../tests/phase34-voice-asr.test.ts)
- [`../../tests/fuzzy-search.test.ts`](../../tests/fuzzy-search.test.ts)
- [`../../tests/multi-monitor-foundation.test.ts`](../../tests/multi-monitor-foundation.test.ts)
- [`../../tests/multi-window-process-groups.test.ts`](../../tests/multi-window-process-groups.test.ts)
