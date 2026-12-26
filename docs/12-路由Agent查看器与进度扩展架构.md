# 12. 路由 Agent 查看器与可扩展进度详情架构

> 返回总览：[`设计方案.md`](./设计方案.md) ｜ 上游依赖：[`08-智能优先模式.md`](./08-智能优先模式.md)、[`11-路由Agent与触发器架构.md`](./11-路由Agent与触发器架构.md)

## 一、 架构定位与空间导航模型

在智能优先模式（`agent-deck`）下，现有常驻主页 `home` 向 `enterDir` 方向（默认 `Win + →`）展开应用窗口牌堆 `deck / expanded`。引入 **路由 Agent 查看器（Router Agent Viewer）** 后，扩展 [`DeckPhase`](../packages/shared/src/deck-layout.ts) 新增 `'router-viewer'` 阶段，以聊天主页为中心构建**三段横向空间轴**（随 `deck.pagerSide` 自动对称镜像）：

- **`pagerSide === 'right'`（默认：窗口牌堆在右侧）**
  ```text
  [ 路由 Agent 查看器 (router-viewer) ]  ← Win+← ──  [ 聊天主页 (home) ]  ── Win+→ →  [ 窗口卡片堆 (deck / expanded) ]
  ```
- **`pagerSide === 'left'`（镜像：窗口牌堆在左侧）**
  ```text
  [ 窗口卡片堆 (deck / expanded) ]  ← Win+← ──  [ 聊天主页 (home) ]  ── Win+→ →  [ 路由 Agent 查看器 (router-viewer) ]
  ```

```mermaid
stateDiagram-v2
  [*] --> home: 主屏启动
  home --> deck: "enterDir (默认 Win+→)"
  deck --> home: "returnDir 到达首张 (默认 Win+←)"
  deck --> expanded: "Win+↑ 放大"
  expanded --> deck: "Win+↓ / 还原"
  home --> router_viewer: "returnDir 且 hasHome=true (默认 Win+←)"
  router_viewer --> home: "enterDir / Alt+A / 点击露边条"
  router_viewer --> cross_display: "再次 returnDir 且有相邻物理副屏"
  router_viewer --> desktop: "Win+D (记录 lastPreDesktopPhase)"
  desktop --> router_viewer: "再次 Win+D 还原"
  note right of router_viewer: "state id: router-viewer"
```

### 核心导航与窗口载体规则

1. **载体复用常驻 `AgentHomeWindow`（`AgentHomeShell.tsx`）与两类 `48px` 露边隔离**：
   - 将 `RouterViewerPanel` 与 `AgentPanel` 作为同级水平视图挂载在现有常驻主页窗口 [`AgentHomeShell.tsx`](../packages/builtin-plugins/src/plugin-agent/AgentHomeShell.tsx) 内，通过 GPU 加速 `translate3d` 横向滑动切换。
   - **严格区分两类 `48px` 露边机制**：
     - `phase === 'deck' | 'desktop'` 时，由 [`bootstrap.ts`](../packages/host-kernel/src/bootstrap.ts) 的 `syncAgentHomeForDeckState` 将原生 `agentHomeWindow` 物理收缩至屏幕边缘 `48px` 窄条（`agentHomeBoundsMode = 'peek'`）；
     - `phase === 'router-viewer'` 时，`syncAgentHomeForDeckState` **必须保持 `agentHomeWindow` 全工作区尺寸（`agentHomeBoundsMode = 'full'`，与 `'home'` 一致抬升非 Topmost 层并 `focus()`）**；`enterDir` 边缘的 `48px` 磨砂「返回对话」露边条为窗口**内部 DOM 元素**，`RouterViewerPanel` 主体容器显式采用 `width: fullW - peekW`，防止边缘操作控件被内部露边条遮挡。
   - **外链窗口安全拦截**：在 `bootstrap.ts` 的 `ensureAgentHomeWindow` 中补齐 `webContents.setWindowOpenHandler` 与 `will-navigate` 拦截，仅对 `^https?://` 外链转交 `shell.openExternal` 并一律 `return { action: 'deny' }`，防止 Markdown 或进度详情中的 `target="_blank"` 在宿主内弹出裸 Electron 窗口。
   - 优点：零新建 `BrowserWindow` 内存开销、零首帧冷启白屏、零跨 HWND 焦点闪烁，切换时对话草稿与流式输出 100% 保活。
2. **`reduceDeckNavigation` 状态机与多屏跨屏约定**：
   - `phase === 'home'` 且 `hasHome === true` 时，按下 `returnDir` 进入 `'router-viewer'`（`changed: true`）。
   - `phase === 'router-viewer'` 时：
     - 按下 `enterDir` 返回 `'home'`；
     - 按下 `returnDir` 发出 `hitEdge: returnDir`，由 [`WindowLayoutManager`](../packages/host-kernel/src/services/window-layout-manager.ts) 尝试跨物理副屏聚焦（`allowCyclicFallback = false`，避免在单屏下误跳）；
     - **多屏去/回程约定**：去往 `returnDir` 侧相邻副屏时按两次 `Win + returnDir`（途经 `'router-viewer'`），而从副屏按 `Win + enterDir` 跨回主屏时保持 `focusDisplayFromDirection → deckFocusHome` 直达 `'home'`；跨屏离开主屏时立即解除查看器高频轮询租约。
   - **前端返回动作与宿主 `DeckPhase` 强同步**：查看器内按 `Esc` 退回主页、点击内部 `48px` 露边条、或按 `Enter` 跳转会话时，**必须调用 `wm.deckFocusHome(displayId)` RPC** 更新宿主权威 `DeckPhase`，严禁仅在前端本地切换 React 视图状态导致后续 `Win + enterDir` 阶段错位。
   - 无主页副屏（`hasHome === false`）永不进入 `'router-viewer'`。
3. **`WindowLayoutManager` 全屏主页态分支对齐、`Win + D` 与活跃态租约策略**：
   - 在 `WindowLayoutManager` 中明确区分「全屏主页容器态（`phase === 'home' || phase === 'router-viewer'`）」与「狭义对话态（`phase === 'home'`）」：
     - `applyDeckLayout` 中外部牌堆压后锚点 `insertAfter = getAgentHomeHwnd()` 须覆盖 `'router-viewer'`，且 `focusActive` 排除 `'router-viewer'`（改走 `focusAgentHome`），防止切入查看器时焦点被背后外部窗口抢走；
     - `captureParkedPreviousFocus` 将 `'router-viewer'` 识别为 `{ kind: 'agent-home', displayId }`；`deckJumpToPage`、`swapWindow` 及外部窗口 `win-foreground` 从 `'router-viewer'` 正常切入 `'deck'`；
     - 处于 `'router-viewer'` 时若后台新开外部窗口（`win-show`），无论 `onNewWindowInHome` 配置为何，均仅静默追加至 `deck.pageOrder`，不抢夺查看器焦点；当后台最后一个外部窗口关闭或最小化（`win-destroy` / `win-minimize`）时，保持 `phase === 'router-viewer'` 不把用户强踢回 `'home'`。
   - `deckToggleDesktop` 将 `'router-viewer'` 原样写入 `lastPreDesktopPhase`（扩展类型为 `'home' | 'router-viewer' | 'deck' | 'expanded'`），再次 `Win + D` 时准确还原回查看器。
   - **查看器活跃态 90s TTL 租约机制**：仅当 `deckState.phase === 'router-viewer' && document.visibilityState === 'visible' && document.hasFocus()` 时，前端向宿主发送 `router.setViewerActive(true, routerId)` 并每 `30s` 续租（宿主租约 TTL `90s`，超时自动失效）；一旦离开 `'router-viewer'`、窗口 `blur`（如点击副屏窗口、唤出 `Win + E` 文件牌堆、打开设置窗或进入 `desktop`）或卸载，立即调用 `router.setViewerActive(false)` 退回低频稳态，杜绝后台高频轮询泄漏。

---

## 二、 界面布局与左右镜像规范（对齐手绘草图）

查看器严格遵循项目统一的**扁平纯色不透明表面 + 柔和阴影 + 极细描边**视觉规范，复用 `--desk-bg-solid`、`--desk-bg-card-solid`、`--desk-border`、`--desk-accent` 与 `--desk-fs-*` 字号变量，自动适配浅色 / 深色 / 跟随系统主题。

**当 `pagerSide === 'left'` 时整体执行完整水平镜像**（不仅露边条换边，三轨区、SVG 贝塞尔连线方向、路由队列以及键盘左右语义全部对称翻转）。

### 2.1 默认布局（`pagerSide === 'right'`，按 `Win + ←` 唤出）

```text
┌───────────────────────────────────────────────────────────────────────────────┬────┐
│  ┌──────────────────────────────────────────┐       ┌──────────────────────┐  │    │
│  │ ① Hook（管线钩子与安全策略）              │───┐   │ ╔══════════════════╗ │  │ 返 │
│  │   • 6 阶段埋点 · 命中/丢弃/拦截 · 开关    │   │   │ ║ ● agent1 (选中)  ║ │  │ 回 │
│  └──────────────────────────────────────────┘   │   │ ║  3工作区 · 2运行 ║ │  │ 对 │
│                                                 ├──▶│ ╚══════════════════╝ │  │ 话 │
│  ┌──────────────────────────────────────────┐   │   │ ┌──────────────────┐ │  │    │
│  │ ② Working Agent（受管工作区与活跃会话）   │───┼───┤ │ ○ agent2         │ │  │Win │
│  │   • 作用域工作区 · 运行/待审批/排队会话   │   │   │ │  2工作区 · 空闲  │ │  │ +→ │
│  │   • 派发链路与未读 Mailbox 回执           │   │   │ └──────────────────┘ │  │    │
│  └──────────────────────────────────────────┘   │   │ ┌──────────────────┐ │  │    │
│                                                 │   │ │ ○ agent3         │ │  │    │
│  ┌──────────────────────────────────────────┐   │   │ │  1工作区 · 异常  │ │  │    │
│  │ ③ Progress（订阅触发器 & 外部工作进度）   │───┘   │ └──────────────────┘ │  │    │
│  │   • GitHub Actions CI Runs / Jobs 进度   │       │                      │  │    │
│  │   • 本地 Git 分支 / 改动计数 / 时间线     │       │ [+ 新建路由] [设置]  │  │    │
│  │   • 插件 L1 结构化详情 / L2 自定义槽位    │       └──────────────────────┘  │    │
│  └──────────────────────────────────────────┘                                 │    │
├───────────────────────────────────────────────────────────────────────────────┴────┤
│ ↑↓ 切换 · ← 进入详情 · 1/2/3 跳区 · Enter 展开/跳转 · r 刷新 · Esc 返回 · Win+→ 对话 │
└────────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 镜像布局（`pagerSide === 'left'`，按 `Win + →` 唤出）

```text
┌────┬───────────────────────────────────────────────────────────────────────────────┐
│    │  ┌──────────────────────┐       ┌──────────────────────────────────────────┐  │
│ 返 │  │ ╔══════════════════╗ │   ┌───│ ① Hook（管线钩子与安全策略）              │  │
│ 回 │  │ ║ agent1 (选中) ●  ║ │   │   │   • 6 阶段埋点 · 命中/丢弃/拦截 · 开关    │  │
│ 对 │  │ ║ 3工作区 · 2运行  ║ │◀──┼───┤                                          │  │
│ 话 │  │ ╚══════════════════╝ │   │   │ ② Working Agent（受管工作区与活跃会话）   │  │
│    │  │ ┌──────────────────┐ │   │   │   • 作用域工作区 · 运行/待审批/排队会话   │  │
│Win │  │ │ agent2 ○         │ │   │   │                                          │  │
│ +← │  │ │ 2工作区 · 空闲   │ │   └───│ ③ Progress（订阅触发器 & 外部工作进度）   │  │
│    │  │ └──────────────────┘ │       │   • GitHub CI / 本地 Git / 插件详情槽位   │  │
│    │  │ [+ 新建路由] [设置]  │       └──────────────────────────────────────────┘  │
├────┴───────────────────────────────────────────────────────────────────────────────┤
│ ↑↓ 切换 · → 进入详情 · 1/2/3 跳区 · Enter 展开/跳转 · r 刷新 · Esc 返回 · Win+← 对话 │
└────────────────────────────────────────────────────────────────────────────────────┘
```

### 2.3 动态 SVG 贝塞尔连线层与滚动裁剪保护

- 覆盖在三轨与路由列之间的中间通道，使用 `ResizeObserver` + 容器 `scroll` + 路由切换回调实时计算锚点坐标（不依赖硬编码像素）。
- **滚动越界裁剪与合帧渲染**：
  - 三轨区与路由队列均为独立垂直滚动容器；计算锚点 Y 坐标时将其 `clamp` 至对应滚动容器可视视口 `[containerTop + 8, containerBottom - 8]`，当目标卡片滚出视口时连线平滑收束于容器上下缘并将不透明度降至 `0.35`，防止贝塞尔曲线斜穿顶栏或底栏；
  - `scroll` 与 `ResizeObserver` 回调统一经 `requestAnimationFrame` 合帧计算并直接更新 SVG `<path d="...">`，避免滚动期间触发整棵 `RouterViewerPanel` React 组件树重渲染。
- **锚点定义**：
  - `pagerSide === 'right'`：起点为各轨卡片**右缘中点**，终点为当前选中路由卡片**左缘中点**；
  - `pagerSide === 'left'`：起点为各轨卡片**左缘中点**，终点为当前选中路由卡片**右缘中点**。
- **视觉状态映射**：
  - 空闲：`var(--desk-border)` 1.5px 实线；
  - 选中/聚焦所属轨道：`var(--desk-accent)` 2px 实线；
  - 运行中（存在活跃运行会话、触发器 `running` CI 或近期 3s 内命中 Hook）：`var(--desk-accent)` 虚线流动脉冲（尊重 `prefers-reduced-motion` 自动降级静态高亮）；
  - 异常（Hook 报错 / 触发器错误 / CI 失败 / 会话出错）：`var(--desk-danger)` 高亮连线。
- **路由列快捷管理入口衔接**：
  - 路由列底部的 `[+ 新建路由]` 与 `[设置]` 按钮统一复用 `rpc.invoke('shell.openAgentSettings', { tab: 'agents' })` 唤起独立 `AgentSettingsWindow` 对应标签页，不在查看器内重复维护一套复杂路由/触发器编辑表单；
  - 选中路由卡片提供「打开路由会话」动作（快捷键 `o` 或点击卡片会话按钮），直达该路由自身的持久化/近期调度会话（`router.persistentSessionId`）。

---

## 三、 键盘导航与交互状态机

将纯键盘导航逻辑抽离为独立无副作用 reducer：`packages/builtin-plugins/src/plugin-agent/router-viewer/keyboard-nav.ts`，确保可 100% 单元测试。

### 3.1 状态结构

```ts
export type ViewerFocusZone = 'routers' | 'lanes'
export type ViewerLaneId = 'hook' | 'working' | 'progress'

export interface ViewerCursorItem {
  key: string              // e.g. "hook:<hookId>" | "session:<sessionId>" | "trigger:<tid>" | "progress:<tid>:<itemId>"
  lane: ViewerLaneId
  kind: 'hook' | 'workspace' | 'session' | 'dispatch' | 'trigger' | 'progress-item'
  id: string
  triggerId?: string
  itemId?: string
}

export interface RouterViewerNavState {
  zone: ViewerFocusZone
  selectedRouterId: string | null
  activeItemKey: string | null
  expandedKeys: string[]   // 原地展开详情的 Hook / Trigger / ProgressItem
  drawerItem: { key: string; kind: 'progress-item' | 'hook' | 'trigger'; triggerId?: string; itemId?: string } | null
}
```

### 3.2 按键映射表（自动随 `pagerSide` 镜像）

| 焦区 | 按键 | `pagerSide = 'right'` | `pagerSide = 'left'` | 行为 |
| :--- | :--- | :--- | :--- | :--- |
| 任意 | `Win + enterDir` | `Win + →` | `Win + ←` | 由原生钩子/宿主切回聊天主页（`home`） |
| `routers` | `↑ / ↓`（或 `k / j`） | 相同 | 相同 | 上下切换路由 Agent，左侧三轨与 SVG 连线即时联动 |
| `routers` | 进入详情方向键 / `Enter` / `Tab` | `←` | `→` | 焦点进入 `lanes`（优先恢复上次高亮条目，否则选中第一条） |
| `routers` | `o` | 相同 | 相同 | 调用 `wm.deckFocusHome` 切回聊天主页并定位当前选中路由自身的调度会话 |
| `routers` | `Esc` | 相同 | 相同 | 调用 `wm.deckFocusHome` 返回聊天主页（`home`） |
| `lanes` | `↑ / ↓`（或 `k / j`） | 相同 | 相同 | 按 `Hook → Working Agent → Progress` 顺序跨区无缝上下移动，并触发 `scrollIntoView({ block: 'nearest' })` |
| `lanes` | `1 / 2 / 3` | 相同 | 相同 | 直接跳转至 `Hook` / `Working Agent` / `Progress` 轨首项 |
| `lanes` | `Tab` / `Shift+Tab` | 相同 | 相同 | 在三个轨道之间循环跳转 |
| `lanes` | `Enter` / `Space` | 相同 | 相同 | 执行主动作：Hook 展开/切换开关；工作区/会话调用 `wm.deckFocusHome` 跳回对话主页并加载对应会话；Trigger/Progress 条目展开详情并按需懒加载深度数据 |
| `lanes` | `r` | 相同 | 相同 | 手动刷新当前路由三轨数据与全部启用触发器的最新进度快照 |
| `lanes` | 退回列表方向键 | `→` | `←` | 若存在展开详情抽屉则先关闭抽屉；否则焦点退回 `routers` |
| `lanes` | `Esc` | 相同 | 相同 | 逐层退出：详情抽屉 → `routers` → 调用 `wm.deckFocusHome` 返回聊天主页 `home` |

### 3.3 输入安全与冲突隔离

- 当 `document.activeElement` 位于 `<input>`、`<textarea>`、`<select>` 或 `[contenteditable="true"]` 内时，忽略所有单键导航（`j/k/1/2/3/r/Space/↑↓←→`），避免干扰筛选输入框或行内表单。
- 仅在 `deckState.phase === 'router-viewer'` 且窗口未处于被遮挡模态状态时激活键盘监听器。
- 不拦截带 `Meta` / `Win` 修饰键的系统级组合，保证 `sa-key-hook.exe` 的 `Win + ←/→/↑/↓/D/E/S` 行为完全不受影响。

---

## 四、 三轨数据聚合与 Hook 可观测性设计

### 4.1 轨道 ①：Hook 管线与安全策略

对 [`packages/host-kernel/src/types.ts`](../packages/host-kernel/src/types.ts) 中的 `RouterHostHook` 做向后兼容元数据扩展：

```ts
export interface RouterHostHook {
  id: string
  point: RouterHookPoint
  priority?: number
  timeoutMs?: number
  /** 查看器可读名称（缺省回退为 id） */
  label?: string
  /** 查看器说明文案 */
  description?: string
  /** 来源宿主插件 ID（用于展示归属与排障） */
  pluginId?: string
  /** 若仅作用于指定路由则填写；缺省表示全局生效 */
  routerIds?: string[]
  /** 是否允许用户在查看器内动态启停（默认 true） */
  configurable?: boolean
  handler: (ctx: RouterHostHookContext) => Promise<RouterHostHookResult> | RouterHostHookResult
}
```

- **运行时统计、作用域匹配与持久化**（`RouterHookEngine` + `userdata/agent/router-hooks.json`）：
  - `registerHook` 强制按 `hook.id` 唯一索引（重复注册同 `id` 时替换旧实例并保留已累计统计或告警）；内存中为每个 Hook 维护 `{ hitCount, dropCount, blockCount, errorCount, lastTriggeredAt, lastDurationMs, lastError }`。
  - **全阶段 `routerIds` 精准过滤**：在 `Stage 1 (router:before-trigger)` 尚未加载 `ctx.router` 对象时，统一按 `ctx.router?.id ?? ctx.event?.routerId ?? ctx.trigger?.routerId` 解析目标路由 ID 与 `hook.routerIds` 比对，防止限定路由的 `before-trigger` Hook 被漏调或误调。
  - **不可禁用护栏硬保护**：将被用户禁用的 `hookId` 列表原子持久化至 `userdata/agent/router-hooks.json`；当 `hook.configurable === false` 时，`router.setHookEnabled` 必须在后端硬性拒绝，且启动加载 `router-hooks.json` 时自动忽略针对不可配置 Hook 的禁用标记。
  - **统计广播节流**：结构变更（注册/注销/启停切换）立即推送 `router:hooks-updated`；纯计数变更（`hitCount++` 等）仅在 `viewerActive === true` 时以 `500ms` 节流窗口合并推送，后台稳态零广播开销。
- **内置不可禁用护栏摘要**（`RouterBuiltinPipelineSummary`）：
  - 与 6 个动态埋点（`before-trigger` / `before-route` / `before-dispatch` / `after-dispatch` / `after-run` / `on-error`）并列展示当前路由的限流值（`maxTriggersPerMinute`）、并发上限（`maxConcurrentRuns`）、队列策略（`queuePolicy`）、最大委托深度（`maxDelegationDepth`）、审批策略（`approvalPolicy`）与不可信触发源降权状态（最高钳制至 `'balanced'`）。

### 4.2 轨道 ②：Working Agent（受管工作区与活跃会话）

由 `AgentRouterService.getViewerDetail(routerId)` 一次性聚合，避免渲染进程 N+1 请求：
- **受管工作区**：调用 `ScopeGuard` 过滤当前路由 `scope` 可见的工作区，附带名称、`rootPath`、`tags`、当前活跃会话数与最近活跃时间。
- **活跃与近期会话**：整合 `AgentService.listSessions()` 与 `AgentService.getStatus()`，展示状态徽章（`running` / `waiting-approval` / `queued` / `idle` / `error`）、当前运行时/模型（`builtin / opencode / agy / dsh`）、当前执行工具步骤摘要与运行时长（同时返回该路由自身的 `routerSession` 摘要供一键检视调度轨迹）。
- **近期派发与未读回执**：展示与该路由关联的 `AgentCommEnvelope`（模式 `sync-ask | async-send | broadcast | delegate`、状态、目标会话）以及未读 `RouterMailboxMessage` 计数。
- **核心动作**：
  - 按 `Enter` 或点击会话行（或按 `o` 打开路由自身会话）→ 在 [`packages/shared/src/agent.ts`](../packages/shared/src/agent.ts) 的 `AgentOverlayContext` 中扩展可选字段 `focusSessionId?: string`，调用 `wm.deckFocusHome(displayId)` 同步宿主阶段回 `'home'` 并向 `AgentPanel` 投递 `{ focusSessionId: sessionId, nonce: Date.now() }` 自动加载目标会话（兼容普通工作区会话与后台 `sessionKind === 'router'` 会话，待审批会话可直接处理审批卡片）。
  - 运行中会话提供行内「取消」按钮（调用 `agent.cancelRun`）。

### 4.3 轨道 ③：Progress（订阅触发器运行状态与外部工作进度）

- 按当前路由列出所有已绑定 `TriggerInstanceConfig`、运行态 `TriggerInstanceStatus`（`active | paused | error | stopped`、命中数、上次触发时间、下次轮询倒计时、最近错误）以及对应的 `TriggerProgressSnapshot`。
- 支持在查看器内直接切换触发器启停、手动触发一次「立即刷新/探测」、展开该触发器下的 `TriggerProgressItem[]` 查看进度条、步骤树、日志尾或自定义详情视图。

---

## 五、 双轨插件可扩展详情体系

为同时满足**「极低门槛接入 + 原生统一键盘导航」**与**「重型复杂可视化自定义」**，采用 **L1 声明式进度快照协议 + L2 自定义详情视图槽位**双轨设计。

### 5.1 轨道 L1：声明式进度快照协议（`TriggerProgressSnapshot`，默认推荐）

在 [`packages/shared/src/router.ts`](../packages/shared/src/router.ts) 新增状态型进度协议（与事件型 `TriggerEvent` 完全解耦，不产生噪音对话触发），并用 Zod 严格校验与截断：

```ts
export type ProgressStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'success'
  | 'warning'
  | 'failed'
  | 'cancelled'

export type ProgressTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface TriggerProgressMetric {
  label: string
  value: string
  tone?: ProgressTone
}

export interface TriggerProgressStep {
  id: string
  label: string
  status: ProgressStatus
  durationMs?: number
  detail?: string
}

export interface TriggerProgressAction {
  id: string
  label: string
  kind: 'open-url' | 'trigger-command' | 'copy' | 'dispatch-router'
  /** 仅允许 http:// 或 https:// */
  url?: string
  /** copy 模式复制文本 */
  copyText?: string
  /** 回传给触发器 Provider runProgressAction 的载荷 */
  actionPayload?: Record<string, unknown>
  /** dispatch-router 模式一键让所属路由 Agent 介入分析（固定标记 untrusted-trigger） */
  prompt?: string
}

export type TriggerDetailBlock =
  | {
      type: 'kv'
      title?: string
      rows: Array<{ label: string; value: string; mono?: boolean; url?: string }>
    }
  | { type: 'steps'; title?: string; steps: TriggerProgressStep[] }
  | { type: 'log-tail'; title?: string; lines: string[]; truncated?: boolean }
  | { type: 'markdown'; title?: string; content: string }
  | {
      type: 'timeline'
      title?: string
      events: Array<{ ts: number; label: string; status?: ProgressStatus; detail?: string }>
    }

export interface TriggerProgressItem {
  id: string
  title: string
  subtitle?: string
  status: ProgressStatus
  /** 0~100；缺省且 status === 'running' 时展示不定长流动进度条 */
  percent?: number
  steps?: TriggerProgressStep[]
  metrics?: TriggerProgressMetric[]
  url?: string
  actions?: TriggerProgressAction[]
  detailBlocks?: TriggerDetailBlock[]
  /** 标记支持按 Enter 展开时通过 fetchItemDetail 懒加载深度详情（如 GitHub Run Jobs） */
  hasLazyDetail?: boolean
  updatedAt: number
}

export interface TriggerCustomViewRef {
  pluginId: string
  viewId: string
  heightDip?: number
  props?: Record<string, unknown>
}

export interface TriggerProgressSnapshot {
  triggerId: string
  providerType: string
  overallStatus: ProgressStatus
  headline: string
  percent?: number
  badges?: TriggerProgressMetric[]
  items: TriggerProgressItem[]
  customView?: TriggerCustomViewRef
  updatedAt: number
  nextPollAt?: number
}
```

**Zod 体积与安全上限（`TriggerProgressSnapshotSchema`）**：
- `items`: 最多 `30` 条
- `steps`: 每项最多 `40` 个
- `detailBlocks`: 每项最多 `8` 个
- `log-tail.lines`: 最多 `120` 行（单行截断 500 字符）
- `markdown.content`: 最多 `8000` 字符（复用 [`MarkdownMessage.tsx`](../packages/builtin-plugins/src/plugin-agent/MarkdownMessage.tsx) 安全渲染，禁用原生 HTML；配合 `AgentHomeWindow` 的 `setWindowOpenHandler` 二次拦截，仅允许 `http://` / `https://` 经系统默认浏览器打开）
- `actions`: 每项最多 `6` 个
- `url`: 统一校验 `^https?://`

**宿主 Provider 契约扩展**（[`packages/host-kernel/src/types.ts`](../packages/host-kernel/src/types.ts)）：

```ts
export interface TriggerRuntimeHelpers {
  getState(): Promise<Record<string, unknown>>
  setState(next: Record<string, unknown>): Promise<void>
  resolveWorkspacePath(workspaceId: string): Promise<string | undefined>
  reportError(err: string): void
  /** 新增：上报最新外部工作进度快照（内存缓存 + 节流广播 router:progress-updated） */
  reportProgress(snapshot: TriggerProgressSnapshot): void
  /** 新增：查询所属路由当前是否处于查看器聚焦活跃租约内（用于按需提速或按需拉取进度端点） */
  isViewerActive(): boolean
}

export interface TriggerProviderRuntime {
  spec: TriggerProviderSpec
  validateConfig?(config: Record<string, unknown>): { ok: true; data: Record<string, unknown> } | { ok: false; error: string }
  startInstance(
    instance: TriggerInstanceConfig,
    emit: TriggerEmitFn,
    helpers: TriggerRuntimeHelpers
  ): Promise<void>
  stopInstance(triggerId: string): Promise<void>
  probe?(instance: TriggerInstanceConfig): Promise<TriggerProbeResult>
  /** 新增可选：查看器活跃租约切换通知（供 Provider 动态重排 setTimeout 轮询节拍） */
  onViewerActiveChange?(instance: TriggerInstanceConfig, active: boolean): void
  /** 新增可选：手动刷新当前快照 */
  getProgressSnapshot?(
    instance: TriggerInstanceConfig,
    helpers: TriggerRuntimeHelpers
  ): Promise<TriggerProgressSnapshot | null>
  /** 新增可选：展开条目时按需懒加载深度详情 */
  fetchItemDetail?(
    instance: TriggerInstanceConfig,
    itemId: string,
    helpers: TriggerRuntimeHelpers
  ): Promise<TriggerDetailBlock[] | null>
  /** 新增可选：响应 trigger-command 类型的进度条快捷动作 */
  runProgressAction?(
    instance: TriggerInstanceConfig,
    itemId: string,
    actionId: string,
    payload: Record<string, unknown> | undefined,
    helpers: TriggerRuntimeHelpers
  ): Promise<{ ok: boolean; message?: string; snapshot?: TriggerProgressSnapshot }>
}
```

### 5.2 轨道 L2：自定义插件详情视图槽位（`routerDetailViews`）

当插件需要展示 DAG 依赖图、自定义甘特图或专用交互面板时，开放双形态 L2 槽位：

1. **Tier 0 内置/宿主客户端插件**：
   - 新增客户端注册表 `packages/builtin-plugins/src/plugin-agent/router-viewer/detail-renderer-registry.ts`：
     `RouterDetailRendererRegistry.register(providerType, Component)`。
   - 渲染器接收 `{ routerId, trigger, snapshot, itemId, detailBlocks, onRefresh, onRunAction, onDispatchPrompt }`。
2. **Tier 1 / Tier 2 第三方沙箱插件**：
   - 在 [`packages/shared/src/manifest.ts`](../packages/shared/src/manifest.ts) 的 `DeskPluginManifest` / `DeskPluginManifestSchema` 中新增可选字段 `routerDetailViews`：
     ```ts
     export const PluginRouterDetailViewDeclarationSchema = z.object({
       id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
       target: z.enum(['trigger', 'hook', 'workspace', 'router']),
       providerTypes: z.array(z.string().min(1)).optional(),
       title: z.string().min(1).max(80),
       defaultHeightDip: z.number().int().min(120).max(720).optional(),
     })
     ```
   - **保持单向包依赖（`client-shell → builtin-plugins → shared`）**：
     由 `client-shell` 的 `AgentHomeApp`（[`App.tsx`](../packages/client-shell/src/App.tsx)）向 `AgentHomeShell → RouterViewerPanel` 注入回调 `renderPluginDetailSlot?: (req: PluginDetailSlotRequest) => React.ReactNode`，内部复用现有 [`IframeSlot`](../packages/client-shell/src/compositor/iframe-slot.tsx) 隔离渲染（Tier 2 插件在详情槽位中同样走 `protocol.ts` 的 `postMessage` shim，避免跨窗口叠加原生 `WebContentsView` 破坏滚动裁剪与层级）。
   - **与主挂件实例严格故障隔离约束**：
     为 `IframeSlot` 新增可选属性 `mode?: 'widget' | 'router-detail'`、`queryParams?: Record<string, string>` 与 `onDetailError?: (message: string) => void`：
     - 详情模式加载 URL 必须保留 `bundleNonce` 防旧缓存：`plugin://${pluginId}/index.html?v=${plugin.bundleNonce}&routerDetailView=${encodeURIComponent(viewId)}`；
     - 通过 `props:update` 注入 `{ routerId, triggerId, itemId, snapshot, theme }`；
     - **跳过** `sandbox.reportMounted` 与 `sandbox:trigger-command` 主触发器命令转发；
     - **本地拦截 `plugin:error`**：`mode === 'router-detail'` 下收到子 iframe 的 `plugin:error`（含未捕获异常）或挂载超时时，**严禁调用全局 `sandbox.reportError`**（防止详情视图渲染瑕疵把整个主插件打入 `error` 态进而误停后台触发器），仅触发 `onDetailError` 自动优雅降级回 L1 结构化详情卡片；
     - **屏蔽 `edge-dock` 焦点串扰**：在 [`protocol.ts`](../packages/host-kernel/src/services/protocol.ts) 的 `buildPluginIndexHtml` 内联脚本中，当 URL 含 `routerDetailView` 参数时跳过 `dock.setInputFocused` 自动上报，避免同时具有 `mountMode: 'edge-dock'` 的插件在查看器内交互时误锁/误收顶部下拉抽屉。

---

## 六、 内置触发器深度进度方案

### 6.1 `github.repo` — Actions CI 进度与按需 Jobs 详情

基于现有 [`github-repo.ts`](../packages/builtin-plugins/src/plugin-agent/router/triggers/github-repo.ts)：
- **按需端点门控与防漏报去重升级**：
  - **配额门控**：仅当 `subscribed('workflow-failed') || helpers.isViewerActive()`（或手动调用 `getProgressSnapshot`）时才请求 `GET /repos/{owner}/{repo}/actions/runs?per_page=10`（携带 `If-None-Match` ETag `304`）；未订阅 `workflow-failed` 的触发器在后台关闭查看器时维持零额外端点开销，打开查看器时即时呈现完整 Actions CI 进度。
  - **`seenFailedRunIds` 终态失败去重（防 `in_progress → failure` 漏报）**：
    - 全状态 `/actions/runs?per_page=10` 会返回 `queued` 与 `in_progress` 的运行中记录；**严禁**在首次看到非失败态 `run.id` 时将其写入失败去重集！
    - 将状态去重字段升级为 `seenFailedRunIds`（向后兼容读取旧 `seenRunIds`）：无论在 `isBaseline` 首启基线采集还是增量轮询中，**仅当 `run.conclusion === 'failure'` 时**才检查并记入 `seenFailedRunIds`、发射 `workflow-failed` 事件，确保轮询期间从 `queued / in_progress` 演进为 `failure` 的 Run 100% 准确触发告警。
    - 同时汇总 `queued` / `in_progress` / `completed` Runs 生成 `TriggerProgressSnapshot.items`（展示分支、Commit SHA、状态、执行结论、耗时与完成比例）。
  - 复用已有 `GET /repos/{owner}/{repo}/events` 响应，在 `snapshot.badges` 中附带近期 Push / PR / Issue 活动计数，不增加任何 API 请求。
- **按需懒加载 Jobs & Steps（`fetchItemDetail`）**：
  - 仅当用户在查看器内对某条 Run 按 `Enter` 展开且标记 `hasLazyDetail: true` 时，才调用 `GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs?per_page=30`。
  - 增加按 `(triggerId, runId)` 的 **10 秒 TTL + LRU 上限 100 条内存缓存**（在 `stopInstance` 时同步清理对应 `triggerId` 缓存），防止快速反复展开耗尽配额或长驻内存增长。
  - 将返回的 Jobs 与 Steps 映射为 `{ type: 'steps', title: 'Workflow Jobs', steps: [...] }` 与 `{ type: 'kv', ... }`。
- **内置快捷动作**：
  - `open-url`：「在 GitHub 打开」；
  - `dispatch-router`：「让路由分析失败原因」（仅在 `failed` 项展示，发往所属路由会话时强制走 `untrusted-trigger` 污点链路）。
- **查看器活跃态动态 `setTimeout` 节拍**：
  - 将内部固定 `setInterval` 重构为可由 `onViewerActiveChange` 即时重调度的动态 `setTimeout`：
  - 当 `helpers.isViewerActive() === true` 且存在 `queued / in_progress` Run 时：
    - 非 `anonymous` 鉴权模式临时缩短至 `20_000ms` 轮询；
    - `anonymous` 模式仍严格遵守 `>= 300_000ms` 配额保护底线；
  - 查看器租约结束或失焦时立即恢复常规 `pollIntervalMs`。

### 6.2 `git.local` — 低进程开销本地仓库状态与近期提交时间线

基于现有 [`git-local.ts`](../packages/builtin-plugins/src/plugin-agent/router/triggers/git-local.ts)（严格保留 `--no-optional-locks`、`GIT_OPTIONAL_LOCKS=0`、`windowsHide: true` 与 Worktree `git-dir / git-common-dir` 双目录兼容）：
- **双命令合并采集（降低 Windows `CreateProcess` 与大仓库扫盘开销）**：
  - 将原先串行 4~5 次 `git.exe` 调用收敛为 **2 条合并命令**（加 `tag --list` 仅在订阅 `tag-created` 时按需执行）：
    1. `git status --porcelain=v2 --branch`（当 `subscribed('status-dirty') || helpers.isViewerActive()` 时传 `--untracked-files=normal`，后台非活跃且未订阅脏状态时传 `--untracked-files=no` 避免大型仓库高频扫盘）：单次进程调用同时解析 `branch.oid`（HEAD SHA）、`branch.head`（分支名）、`branch.ab`（`↑ahead / ↓behind`，无 upstream 分支时自动缺省不报错）、暂存/修改/未跟踪文件计数及冲突条目；
    2. `git log -5 --format=%H%x1f%ct%x1f%an%x1f%s`：单次调用同时提取最新提交标题（供 `commit` 事件摘要使用）与最近 5 条提交记录。
- 每次轮询同步生成 `TriggerProgressSnapshot`：
  - `badges`：当前分支名、`↑ahead / ↓behind`、`+staged / ~modified / ?untracked`；
  - 冲突检测：存在 `MERGE_HEAD`、`REBASE_HEAD` 或 unmerged 条目时 `overallStatus` 置为 `'warning'` 并置顶告警条目；
  - `detailBlocks`：附带最近 5 条提交记录（`{ type: 'timeline', ... }`），以及工作区变更文件路径摘要（`{ type: 'kv', ... }`）。
- 快捷动作：支持 `copy` 复制分支名/最新 Commit SHA，以及 `dispatch-router` 让路由检查当前改动/协助解决冲突。

---

## 七、 沙箱插件双向桥接扩展与安全边界

### 7.1 双向桥接协议增量

扩展 [`packages/shared/src/router.ts`](../packages/shared/src/router.ts#L261-L287) 中的沙箱触发器命令结构：

```ts
export interface SandboxTriggerCommand {
  reqId: string
  triggerId: string
  providerType: string
  action: 'start' | 'stop' | 'probe' | 'snapshot' | 'detail' | 'action'
  config?: Record<string, unknown>
  events?: string[]
  itemId?: string
  actionId?: string
  actionPayload?: Record<string, unknown>
}

export interface SandboxTriggerCommandResult {
  ok: boolean
  summary?: string
  details?: unknown
  error?: string
  snapshot?: TriggerProgressSnapshot
  detailBlocks?: TriggerDetailBlock[]
  message?: string
}
```

- **沙箱 → 宿主推送通道**：
  - 在 `SandboxBridge.router`（[`rpc-protocol.ts`](../packages/shared/src/rpc-protocol.ts) + [`sandbox-preload.ts`](../packages/preload/src/sandbox-preload.ts) + [`protocol.ts`](../packages/host-kernel/src/services/protocol.ts) Tier 1 内联 shim）统一新增 `reportTriggerProgress(triggerId: string, snapshot: Omit<TriggerProgressSnapshot, 'triggerId'>): Promise<{ ok: boolean; error?: string }>`（`IframeSlot` 直接复用既有通用 `rpc:call → sandbox.pluginCall` 通道转发）；
  - 在 [`tier2-worker.ts`](../packages/host-kernel/src/workers/tier2-worker.ts) 暴露 `superagentHost.reportTriggerProgress`，经 `parentPort`（`type: 'router:reportTriggerProgress'`）转发至 [`SandboxHostService`](../packages/host-kernel/src/services/sandbox-host.ts)；
  - 在 [`inspect-host.ts`](../packages/host-kernel/src/services/inspect-host.ts) 的 `PLUGIN_SDK_DTS` 快照中同步补充 `router` 命名空间与进度上报类型说明，使内置 AI 插件生成管线可直接生成支持进度详情的插件。
- **宿主 → 沙箱拉取通道**：
  - `AgentRouterService` 响应 `refreshTriggerProgress` / `fetchTriggerItemDetail` / `runTriggerProgressAction` 时，经 [`TriggerProviderRegistry`](../packages/builtin-plugins/src/plugin-agent/router/trigger-registry.ts) 为沙箱插件 Provider 生成的 `getProgressSnapshot` / `fetchItemDetail` / `runProgressAction` 适配器向目标插件下发 `SandboxTriggerCommand`（`action: 'snapshot' | 'detail' | 'action'`），带超时保护并复用现有 `reqId` 回调匹配表；
  - **多端并发广播防抢答**：由于 `SandboxHostService.sendTriggerCommand` 会同时投递 `tier2.worker`、`tier2.view` 与活跃 `widget` 模式 `IframeSlot`，`resolveTriggerCommandReply` 忽略 `{ ok: false, error: 'UNHANDLED' }` 占位响应，仅采纳首个实际注册了命令处理器的沙箱端回执。

### 7.2 安全与故障隔离硬边界

1. **权限与不崩溃约束**：在 `SandboxHostService` 的 `METHOD_PERMISSION_MAP` 中将 `^router\.reportTriggerProgress$` 映射至敏感权限 `router.trigger.emit`；当用户拒绝权限或插件未声明该权限时，`handlePluginCall`（及 preload / shim 包装层）**必须返回结构化 `{ ok: false, error: 'PERMISSION_DENIED' }` 而非抛出未捕获异常**，防止触发前端沙箱 `window.onunhandledrejection → __reportError → markError` 或将 Tier 2 Worker 标为 `error` 崩溃态。
2. **服务端权威 `triggerId` 归属防伪造**：宿主处理插件 `reportTriggerProgress(triggerId, snapshot)` 时，**必须先按 `triggerId` 从 `RouterStore` 查询真实存在的 `TriggerInstanceConfig`**，校验其 `trigger.providerType` 以 `plugin.${pluginId}.` 开头且在插件 `manifest.routerTriggers` 中已声明，并强制以服务端权威 `trigger.id` 与 `trigger.providerType` 覆写快照同名字段，彻底封堵恶意插件传入内置或其他插件 `triggerId` 劫持进度卡片的路径。
3. **全量 Schema 校验与体积钳制**：所有插件上报或命令回传的 `TriggerProgressSnapshot` 与 `detailBlocks` 必须通过 `TriggerProgressSnapshotSchema` 校验，超出条数/长度或字段非法时截断或拒绝。
4. **服务端动作白名单反查与外链协议校验**：
   - `runTriggerProgressAction(triggerId, itemId, actionId, payload)` **严禁信任渲染端直接传入任意 `url` 或 `prompt`**，必须从宿主内存缓存的已校验 `TriggerProgressSnapshot` 中按 `(triggerId, itemId, actionId)` 反查已登记的 `TriggerProgressAction` 定义；
   - 所有 `open-url` 动作及 `kv.url` 仅放行 `http:` / `https:`，在宿主 `shell.openExternal` 调用前二次校验。
5. **不可信污点传播（Taint Clamping）与主动交互保达**：外部/插件进度项发起的 `dispatch-router` 动作必须写入 `trustLevel: 'untrusted-trigger'`，经随机 Nonce `<trigger_event>` 围栏包裹，并将运行审批策略上限钳制为 `'balanced'`；同时因该动作由用户在 UI 上显式点击触发，若目标路由当前满载且配置了 `queuePolicy: 'drop'`，应按 `'queue'` 入队执行而不静默丢弃，并返回目标 `{ sessionId, runId }` 供前端一键跳转跟踪。
6. **配额、CPU 与缓存卫生**：仅在 90s TTL `viewerActive` 租约有效且对应路由处于选中态时启用高频轮询加速与 `progress` 增量节流广播（合并窗 `250ms`）；在 `deleteTrigger`、`deleteRouter`、`stopInstance` 及插件禁用/熔断/卸载时，同步清理对应 `triggerId` 的进度快照缓存与懒加载详情缓存。

---

## 八、 后端聚合 RPC 与增量事件契约

### 8.1 新增 IPC / Gateway RPC

| RPC 方法 | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `router.getViewerOverview` | 无 | `RouterViewerOverview` | 全量路由队列及摘要计数（工作区数、运行数、异常数、未读回执） |
| `router.getViewerDetail` | `routerId: string` | `RouterViewerDetail` | 一次性返回当前路由的 `hooks` + `workspaces / sessions / dispatches / unreadMailbox` + `triggers / progressSnapshots` |
| `router.setViewerActive` | `active: boolean, routerId?: string` | `{ ok: true; expiresAt?: number }` | 刷新或释放查看器 90s TTL 活跃租约与当前选中路由，联动 Provider 动态轮询节拍与广播节流 |
| `router.refreshTriggerProgress` | `triggerId: string` | `TriggerProgressSnapshot \| null` | 立即拉取指定触发器最新进度快照 |
| `router.fetchTriggerItemDetail` | `triggerId: string, itemId: string` | `TriggerDetailBlock[] \| null` | 按需懒加载条目深度详情（如 GitHub Workflow Jobs） |
| `router.runTriggerProgressAction` | `triggerId: string, itemId: string, actionId: string, payload?: Record<string, unknown>` | `{ ok: boolean; message?: string; snapshot?: TriggerProgressSnapshot; sessionId?: string; runId?: string }` | 基于服务端快照白名单反查动作后执行（`trigger-command` / `dispatch-router`，返回派发会话 ID 便于前端一键跳转） |
| `router.listHooks` | `routerId?: string` | `{ builtin: RouterBuiltinPipelineSummary; hooks: RouterHookRuntimeRecord[] }` | 查询 Hook 列表、统计与启停状态 |
| `router.setHookEnabled` | `hookId: string, enabled: boolean` | `{ ok: boolean; error?: string }` | 动态启停 `configurable !== false` 的 Hook 并落盘至 `router-hooks.json`（不可配置护栏硬性拒绝禁用） |

### 8.2 新增广播事件

- `router:progress-updated`：`{ triggerId: string; routerId: string; snapshot: TriggerProgressSnapshot; ts: number }`（`250ms` 节流合并）。
- `router:hooks-updated`：`{ routerId?: string; ts: number }`（Hook 注册/注销或启停变更时立即推送；运行计数变化仅在 `viewerActive` 租约内按 `500ms` 节流推送）。
- 现有 `router:event`、`router:status`、`router:updated`、`agent:status` 继续复用，实现三轨局部无闪烁更新。

---

## 九、 文件变更清单（实施期）

### 新增文件
- `packages/builtin-plugins/src/plugin-agent/router-viewer/keyboard-nav.ts`：两级焦点与镜像键盘导航纯 reducer。
- `packages/builtin-plugins/src/plugin-agent/router-viewer/detail-renderer-registry.ts`：Tier 0 自定义详情渲染器注册表。
- `packages/builtin-plugins/src/plugin-agent/router-viewer/RouterConnectors.tsx`：基于 `ResizeObserver`、视口上下缘裁剪与 `rAF` 合帧的动态 SVG 贝塞尔连线层。
- `packages/builtin-plugins/src/plugin-agent/router-viewer/ProgressDetailBlocks.tsx`：L1 结构化详情块渲染器（`kv / steps / log-tail / markdown / timeline`）。
- `packages/builtin-plugins/src/plugin-agent/router-viewer/RouterViewerPanel.tsx`：三轨 + 路由队列主视图（扣除 `48px` 内部返回露边宽度，支持 `pagerSide` 完整左右镜像）。
- `tests/phase16-router-viewer.test.ts`：覆盖状态机、原生全宽/露边几何、镜像导航、Hook 观测/护栏保护、L1 校验与 `triggerId` 归属防劫持、GitHub `in_progress → failure` 不漏报与懒加载 Jobs、Git 双命令快照、L2 详情槽位错误隔离与自动降级。

### 修改文件
- `packages/shared/src/deck-layout.ts`：`DeckPhase` 新增 `'router-viewer'`，`reduceDeckNavigation` 支持双向进入与边缘跨屏透传。
- `packages/shared/src/agent.ts`：`AgentOverlayContext` 新增 `focusSessionId?: string` 支持从查看器直达指定工作区会话或路由自身会话。
- `packages/shared/src/router.ts`：新增 L1 进度快照类型与 `TriggerProgressSnapshotSchema`、`RouterHookRuntimeRecord`、`RouterViewerOverview/Detail`；扩展 `SandboxTriggerCommand` 与 `SandboxTriggerCommandResult`。
- `packages/shared/src/manifest.ts`：`DeskPluginManifest` / Schema 新增 `routerDetailViews`。
- `packages/shared/src/rpc-protocol.ts`：`SandboxBridge.router` 新增 `reportTriggerProgress`。
- `packages/host-kernel/src/types.ts`：扩展 `RouterHostHook`、`TriggerRuntimeHelpers`（含 `reportProgress` / `isViewerActive`）、`TriggerProviderRuntime`（含 `onViewerActiveChange` / `getProgressSnapshot` / `fetchItemDetail` / `runProgressAction`）、`AgentRouterServiceContract` 与新增事件类型。
- `packages/host-kernel/src/bootstrap.ts`：`syncAgentHomeForDeckState` 将 `'router-viewer'` 与 `'home'` 统一按全宽 `full` 模式展示聚焦（防止误缩为 `48px` 露边条）；`ensureAgentHomeWindow` 补齐 `setWindowOpenHandler` 与 `will-navigate` 外链白名单拦截。
- `packages/host-kernel/src/services/window-layout-manager.ts`：全面适配 `'router-viewer'` 在外部牌堆 Z 序锚点、焦点保持、挂起窗口恢复、`deckToggleDesktop`（`lastPreDesktopPhase`）、新窗静默入堆、末窗关闭保持及跨屏聚焦中的行为。
- `packages/host-kernel/src/services/protocol.ts`：在 `buildPluginIndexHtml` Tier 1 内联 shim 中补齐 `window.superagent.router.reportTriggerProgress`（异常兜底转 `{ ok: false, error }`），并在 `routerDetailView` 参数模式下跳过 `dock.setInputFocused`。
- `packages/host-kernel/src/services/sandbox-host.ts`、`packages/host-kernel/src/workers/tier2-worker.ts`、`packages/preload/src/sandbox-preload.ts`：补齐 `reportTriggerProgress`（权限拒绝返回 `{ ok: false, error: 'PERMISSION_DENIED' }` 不抛未捕获异常）与 `'snapshot' | 'detail' | 'action'` 双向桥接（忽略 `'UNHANDLED'` 多端占位回执）。
- `packages/host-kernel/src/services/inspect-host.ts`：在 `PLUGIN_SDK_DTS` 中同步更新 `router` 触发器与进度上报 SDK 类型声明。
- `packages/builtin-plugins/src/client.ts`：导出查看器相关客户端组件与 `PluginDetailSlotRequest` 等共享视图契约。
- `packages/builtin-plugins/src/plugin-agent/router/hook-engine.ts`：增加 Hook 唯一 ID 索引、全阶段 `routerIds` 解析（兼容 `before-trigger`）、`configurable === false` 硬保护、统计计数与 `router-hooks.json` 持久化禁用集。
- `packages/builtin-plugins/src/plugin-agent/router/trigger-registry.ts`：为沙箱插件触发器自动桥接 `getProgressSnapshot`、`fetchItemDetail` 与 `runProgressAction`。
- `packages/builtin-plugins/src/plugin-agent/router/service.ts`：维护进度缓存及销毁清理、90s TTL `viewerActive` 租约与 Provider 节拍通知、8 个聚合 RPC、服务端 `triggerId` 权威归属校验、服务端动作白名单反查、污点动作保达分发与节流事件广播。
- `packages/builtin-plugins/src/plugin-agent/router/triggers/github-repo.ts`：升级按需 `/actions/runs` 全状态拉取、`seenFailedRunIds` 终态失败去重、ETag 复用、按需懒加载 Jobs/Steps（10s TTL + LRU 100 缓存）、`dispatch-router` 失败分析动作与动态 `setTimeout` 活跃态轮询加速。
- `packages/builtin-plugins/src/plugin-agent/router/triggers/git-local.ts`：采用 `git status --porcelain=v2 --branch` + `git log -5` 双命令低开销采集分支/领先落后/改动/冲突/最近 5 条提交时间线快照（后台非活跃自动 `--untracked-files=no`）。
- `packages/builtin-plugins/src/plugin-agent/AgentHomeShell.tsx`、`packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx`：挂载水平滑动 `RouterViewerPanel`（窗口全宽内含 `48px` 返回条）、90s 租约续期/失焦即停与 `focusSessionId` 会话直达能力。
- `packages/client-shell/src/compositor/iframe-slot.tsx`：新增 `mode?: 'widget' | 'router-detail'`、`queryParams` 与 `onDetailError`（`router-detail` 模式保留 `bundleNonce`、跳过 `reportMounted` 与触发命令转发，并本地拦截 `plugin:error` 降级 L1 而不污染主插件状态）。
- `packages/client-shell/src/App.tsx`：`AgentHomeApp` 向 `AgentHomeShell` 注入基于 `IframeSlot`（`mode="router-detail"`）的 `renderPluginDetailSlot`。

---

## 十、 分阶段实施与验收标准（Phase 16.1–16.4）

| 阶段 | 核心交付 | 自动化验收标准 |
| :--- | :--- | :--- |
| **Phase 16.1** | `DeckPhase` 扩展（`'router-viewer'`）、`reduceDeckNavigation`、`WindowLayoutManager` 与 `bootstrap.ts` 全宽适配、`AgentHomeShell` 双视图滑动容器、`RouterViewerPanel`（默认/镜像双布局 + 裁剪合帧 SVG 连线 + 键盘纯 reducer） | 单测验证 `pagerSide: 'right' / 'left'` 进入/返回（同步 `wm.deckFocusHome`）/跨屏/Win+D 还原/新窗静默入堆/末窗关闭不跳出，且 `'router-viewer'` 下 `agentHomeWindow` 保持全宽 `full` 模式不误缩 `48px`；`keyboard-nav` 全键位（含输入聚焦屏蔽与镜像方向）100% 通过；SSR 验证两种 `pagerSide` 均正确镜像排列 |
| **Phase 16.2** | `shared/router.ts` L1 协议与 Zod 校验、`RouterHookEngine` 全阶段 `routerIds` 过滤/不可配置护栏保护/统计与 `router-hooks.json` 持久化、`AgentRouterService` 8 个新 RPC、90s TTL `viewerActive` 租约与节流广播事件 | 单测验证禁用 Hook 跳过执行且重启保留、`configurable: false` 拒绝禁用、`before-trigger` 按 `routerIds` 准确过滤、服务端动作白名单反查防伪造、租约超时/失焦自动回落低频、非法 URL 与超限 `detailBlocks` 被 Zod 拦截/截断 |
| **Phase 16.3** | `github.repo`（按需全状态 Actions Runs + `seenFailedRunIds` 防 `in_progress → failure` 漏报 + 懒加载 Jobs 10s/LRU 缓存 + `anonymous` 300s 底线 + 动态 `setTimeout` 加速 + AI 失败分析动作）、`git.local`（双命令分支/脏文件/冲突/提交时间线快照） | Mock fetch / real local git repo（含 worktree）集成测试验证：`github.repo` 中某 Run 从 `in_progress` 变为 `failure` 时 100% 触发 `workflow-failed` 不漏报、仅在展开条目时请求 `/jobs` 且命中缓存、分析失败动作带 `untrusted-trigger` 污点且返回 `sessionId`；`git.local` 双命令正确上报分支、领先落后与时间线 |
| **Phase 16.4** | `manifest.routerDetailViews`、`SandboxBridge.router.reportTriggerProgress`（含 `protocol.ts` Tier 1 shim 与 `PLUGIN_SDK_DTS`）、`'snapshot' \| 'detail' \| 'action'` 沙箱命令桥、`IframeSlot` 详情模式错误隔离、`AgentHomeApp` 槽位注入及自动降级 | 单测验证：跨插件/内置 `triggerId` 进度伪造被服务端权威查表拒绝、拒绝权限返回 `{ ok: false, error: 'PERMISSION_DENIED' }` 不触发插件 `error` 态、`router-detail` iframe 抛错仅本地回退 L1 而不停止后台触发器且不串扰 `edge-dock` 焦点锁；全量 `pnpm typecheck && pnpm build && pnpm test` 零错误通过 |
