# 20. 聊天界面 Agent 动态分栏展示方案

> 返回总览：[`设计方案.md`](./设计方案.md) ｜ 上游依赖：[`07-智体Agent架构.md`](./07-智体Agent架构.md)、[`16-会话多Agent页签与路由协同管理.md`](./16-会话多Agent页签与路由协同管理.md)、[`17-移动端远程连接与APK客户端架构.md`](./17-移动端远程连接与APK客户端架构.md)、[`18-界面视觉统一与扁平化改造方案.md`](./18-界面视觉统一与扁平化改造方案.md)
>
> **状态**：**已完成实施并按用户决策切换为「纯用户主动打开」模式**（详见文末 **§八、实施记录与用户主动模式转向**；原 Stage 1–Phase 33.5 的 Agent 工具 `session.pane.*`、`pane-tools.ts`、`sessionUi` 分组、`requiresUiSession` 与提示词引导均已彻底移除，仅保留底层瘦身存储、安全渲染、桌面/移动端分栏 UI 与 **11 项** Host/Remote RPC）。

---

## 一、 背景、目标、现状依据与系统边界

### 1.1 现状源码核实清单

| 领域 | 精确源码位置 | 当前实现现状 | 面向动态分栏的缺口 |
| :--- | :--- | :--- | :--- |
| **常驻主页壳层** | [`AgentHomeShell.tsx:125-171`](../packages/builtin-plugins/src/plugin-agent/AgentHomeShell.tsx) | `#agent-home` 窗口全宽承载 `<AgentPanel variant="home" />`（其余状态滑动至 `router-viewer` 或 48px 露边条） | 仅有单列对话流，缺少右侧/并排富内容展示槽位 |
| **聊天主布局与弹窗** | [`AgentPanel.tsx:4542-4638`](../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx)、[`:4641-4935`](../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx)、[`:6267-6289`](../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx) | 顶栏 `h-12` + `flex-1 min-h-0 flex` 两栏结构（左侧 `<WorkspaceSidebar>` + 右侧单列 `<section>` 含 `<SessionAgentTabBar>`、`keepAlivePool` 包裹 `<ConversationStream>`、审批与 Composer）；正文容器限宽 `max-w-[880px]`（`:4793,4940,5028`）；`variant="modal"` 限宽 `max-w-[1060px]` | 宽屏下右侧留白未充分利用；无分栏容器、无窄窗降级抽屉或最大化态 |
| **侧栏拖拽调宽范式** | [`WorkspaceSidebar.tsx:461-466,1536-1538`](../packages/builtin-plugins/src/plugin-agent/WorkspaceSidebar.tsx) | Pointer 事件拖拽调宽并持久化至 `localStorage['sa.agent.sidebarWidth']` | 可直接复用于主对话流与动态分栏间的分割条 |
| **Markdown 渲染** | [`MarkdownMessage.tsx:1-964`](../packages/builtin-plugins/src/plugin-agent/MarkdownMessage.tsx)、[`markdown-plugins.ts:1-1004`](../packages/builtin-plugins/src/plugin-agent/markdown-plugins.ts)、[`package.json`](../packages/builtin-plugins/package.json) | `react-markdown` + `remark-gfm` + `remark-math` + `remarkGfmAlerts` + `remarkBreaks` + `remarkSafeHtml` + `rehype-katex` + `rehype-highlight`（`lowlight.common`）；安全 URL 过滤 `safeMarkdownUrlTransform`（`markdown-plugins.ts:46-68`） | **尚未引入 `mermaid` 依赖**；长文档无目录大纲（TOC）、无增量 `append` / `patch` 独立展示区 |
| **图片附件与预览** | [`session-store.ts:893-1028`](../packages/builtin-plugins/src/plugin-agent/session-store.ts)、[`host.ts:1443,3017`](../packages/builtin-plugins/src/plugin-agent/host.ts)、[`ConversationStream.tsx:157-244`](../packages/builtin-plugins/src/plugin-agent/ConversationStream.tsx)、[`AgentPanel.tsx:6224-6261`](../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx) | 附件落盘于 `userdata/agent/attachments/<sessionId>/`，经 `agent.readImageAttachment` 懒加载并支持单图全屏灯箱；Markdown `<img>` 仅放行 `https://` 与受限 `data:image/*;base64,...` | 不支持受控工作区本地图片读取、缩放平移（25%–400%）、多图画廊及双图卷帘/并排对比 |
| **代码与 Diff 渲染** | [`tool-detail-parser.ts:144-243`](../packages/builtin-plugins/src/plugin-agent/tool-detail-parser.ts)、[`ToolCallDetailsView.tsx:96-247`](../packages/builtin-plugins/src/plugin-agent/ToolCallDetailsView.tsx) | 已有 LCS 行级 + 词级差异算法 `buildLineDiff` / `parseUnifiedDiff`；单列 `DiffViewer`（超 `MAX_DEFAULT_DIFF_LINES = 200` 折叠）与 `LineNumberCodeView` | 仅嵌套在对话流 300px 限高折叠卡（`TOOL_CALL_DETAIL_MAX_HEIGHT_PX = 300`）内，无 Split 并排对比、无 Diff 语法高亮、无多文件切换及工作区 Git Diff 直读 |
| **工具注册与会话绑定** | [`host.ts:496-540`](../packages/builtin-plugins/src/plugin-agent/host.ts)、[`types.ts:160-173`](../packages/host-kernel/src/types.ts)、[`loopback-mcp.ts:46-51,160-241`](../packages/builtin-plugins/src/plugin-agent/loopback-mcp.ts)、[`host.ts:273,4680-5016`](../packages/builtin-plugins/src/plugin-agent/host.ts)、[`tool-registry.ts:31-190`](../packages/builtin-plugins/src/plugin-agent/tool-registry.ts) | `session.report_to_router` 仅消费宿主注入的 `AgentToolContext.sessionId`；`HostToolMcpBridge`（`superagent-host`）按 `sessionId` 签发独立 `bindingId` + 24B 随机 Bearer Token 端点 `/mcp/<bindingId>`，`toMcpToolName()` 将 `.` 映射为 `__`；`executeHostToolForExternalRun` 闭包绑定 `run.sessionId`，`isMirroredHostMcpAcpTool`（`:273,4916`）抑制重复卡；`AgentToolRegistry.isToolAllowed` 管控可见性与分组开关 | 缺少 `session.pane.*` 工具集；且 [`host.ts:465-490`](../packages/builtin-plugins/src/plugin-agent/host.ts) 的 `ExternalMcpServer` 使用伪 `sessionId: 'external-mcp'` 与 `callerKind: 'router'`，**必须显式排除分栏工具** |
| **污点降权与审批** | [`host.ts:4137-4142,5268-5325`](../packages/builtin-plugins/src/plugin-agent/host.ts) | `requestApproval` 对 `untrusted-trigger` 执行污点降权（最高钳制在 `balanced`，ACP 侧设 `disallowUnattendedMode`）；且 `:4137-4142` 当前仅对非 `router` 会话继承 `isSessionUntrustedTainted(session.messages)` | 持久化路由会话跨轮执行存在污点未继承逃逸风险，动态分栏需在 `PaneStore` / `pane-tools.ts` 实施单向污点粘滞（禁自动抢焦点、禁本地读/刷新、禁外链图片） |
| **会话瘦身与按需加载** | [`session-store.ts:482-655,1309-1411`](../packages/builtin-plugins/src/plugin-agent/session-store.ts)、[`host.ts:1282`](../packages/builtin-plugins/src/plugin-agent/host.ts) | 已有落盘去重（`serializeSessionForDisk` / `hydrateSessionFromDisk`）与 UI 延迟详情投影（`UI_DEFER_THRESHOLD_BYTES = 2048`、`detailDeferred: true`）；`agent.getSessionView` 提供游标增量与尾窗切片，`agent.getSessionOlderMessages` 与 `agent.getToolCallDetail` 按需拉取 | 需延续同款「轻量索引 + 独立载荷 + 二进制资产 + 懒加载」范式，严禁把大 Diff / 长文 / 图片塞入主会话 JSON |
| **移动端与远程网桥** | [`acl.ts`](../packages/builtin-plugins/src/plugin-remote-bridge/acl.ts)、[`service.ts:53-65,912-965`](../packages/builtin-plugins/src/plugin-remote-bridge/service.ts)、[`timeline-projector.ts:14-20`](../packages/builtin-plugins/src/plugin-remote-bridge/timeline-projector.ts)、[`ChatScreen.tsx`](../packages/mobile-app/src/components/ChatScreen.tsx)、[`MobileMarkdown.tsx`](../packages/mobile-app/src/components/MobileMarkdown.tsx) | 9 项 `REMOTE_PERMISSIONS` 白名单 + 硬黑名单；`addEventSink` 旁路广播；`TOOL_CALL_BUDGET_BYTES = 64 KiB`、`MESSAGE_BUDGET_BYTES = 256 KiB`、`TIMELINE_FETCH_BUDGET_BYTES = 1 MiB`、`STREAM_COALESCE_MS = 48ms` | 尚未定义分栏 RPC 白名单、分栏事件推送、`<= 1.2 MiB` 远程资产帧预算及窄屏底部抽屉视图 |

### 1.2 核心目标

1. **会话自主富内容编排**：允许当前 Agent 会话自主打开、增量更新、关闭、查询多个动态分栏，将长文方案、Mermaid 架构图、受控图片/对比图、多文件代码 Diff 与源码快照脱离狭窄的消息气泡，与主对话流协同呈现。
2. **双端工具零差异**：提供精简高内聚的 4 工具契约 `session.pane.open / update / close / list`，同时兼容 Builtin LLM 运行时与外部 ACP/Codex 环回 MCP（`superagent-host`），强绑定当前 `sessionId`，严禁跨会话越权操作。
3. **瘦身持久化与向后兼容**：重内容（大 Diff、长文本、二进制图片）与 `sessions/index.json`、`sessions/<sessionId>.json` 彻底解耦，切签仅读取轻量清单并按需懒加载可见分栏；旧会话零迁移 100% 兼容。
4. **扁平视觉统一与多端适配**：严格遵守 `.agents/skills/ui-appearance/SKILL.md` 与 [`18-界面视觉统一与扁平化改造方案.md`](./18-界面视觉统一与扁平化改造方案.md)（`flat-light` / `flat-dark` 与 `--desk-*` 单一真源），并同步覆盖窄窗响应式降级与移动端抽屉 / `RemoteBridgeService` 白名单 ACL。

### 1.3 明确非目标

- 本期**不支持**在分栏内直接编辑源码并回写工作区磁盘（保持只读展示与对比定位）。
- 本期**不支持**在分栏内执行任意非受控 HTML、JavaScript 或挂载第三方 `iframe`（可交互微应用仍归 Tier 1/2 插件沙箱体系）。
- 本期**不支持**跨会话共享分栏实例，也不允许路由 Agent 直接跨会话操控子会话的 UI 分栏。
- 本期**不改动** `desktop.control` 远程权限默认关闭策略，也不新增高危远程权限枚举。

### 1.4 四类机制边界对照

| 维度 | 动态分栏（本文档 `session.pane.*`） | 工具调用折叠卡（`ConversationStream`） | 会话多 Agent 页签（[`docs/16`](./16-会话多Agent页签与路由协同管理.md)） | 桌面挂件（Tier 1/2 `canvas-widget` / `edge-dock`） |
| :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 当前会话的并行富内容阅览工作台（长文/图/Diff/代码） | 某轮工具调用的审计回溯与参数/输出快照 | 同一逻辑会话组内并行多个不同模型/运行时的对话成员 | 桌面画布或顶部贴边常驻的独立可交互微应用 |
| **生命周期** | 由当前 Agent 或用户显式 `open/close`，跨多轮持续存在与增量更新 | 随单条消息永久固化，不可跨轮原地 `patch` | 关闭即归档（`tabArchived`），整组删除才物理清理 | 由插件安装/卸载/熔断管理，独立于聊天会话 |
| **归属主键** | 单页签 `sessionId`（`panes/<sessionId>/`） | 单条 `message.id` + `toolCall.id` | 逻辑组 `groupId`（`grp-...`）聚合多个 `sessionId` | 全局 `pluginId` + `displayId` |
| **是否执行任意代码** | **否**（声明式数据 + 严格清洗的 Markdown/Mermaid/SVG） | **否** | —（各成员为独立 Agent 运行时） | **是**（受控沙箱 `iframe` / `WebContentsView` + `utilityProcess`） |
| **持久化方式** | 独立目录 `userdata/agent/panes/<sessionId>/`（manifest + item + asset） | 嵌入 `<sessionId>.json`，`> 2 KB` 走 `detailDeferred` | 各自独立的 `<sessionId>.json` + `index.json` | `userdata/dynamic-plugins/` 与 Scene Graph |
| **交互关系** | 与主对话流并排 / 双栏对比 / 最大化 / 窄屏抽屉 | 垂直穿插在消息时间线内，限高 `300px` | 顶部 `SessionAgentTabBar` 切换（`Alt + 1..9`） | 位于 `#desktop` 或 `#edge-dock` 独立窗口 |

---

## 二、 交互架构与扁平视觉布局规范

### 2.1 桌面整体布局拓扑

```mermaid
flowchart LR
  SB["WorkspaceSidebar (可收起 / Pointer 拖拽调宽)"]
  subgraph RIGHT["右侧会话工作台 (flex-1 min-w-0 flex flex-col)"]
    TAB["SessionAgentTabBar (普通会话常显 / 路由会话隐藏 · Alt+1..9)"]
    subgraph BODY["内容工作区 (flex-1 min-h-0 flex relative)"]
      CHAT["Main Chat 主对话流 (ConversationStream + 审批 + Composer · 最小宽 360px)"]
      SPLIT["可拖拽分割条 (1px --desk-separator / Pointer Capture)"]
      subgraph PANE["SessionPaneWorkspace 动态分栏区 (默认 46% · 钳制 320px..68%)"]
        PHEAD["分栏页签条 (1..8 栏 · 拖拽重排 · 图钉 · 双栏/最大化/折叠 · ×)"]
        PSLOT["内容展示槽 (单槽 或 双槽并排对比 · 每槽最小 280px)"]
      end
    end
  end
  SB --- RIGHT
  TAB --- BODY
  CHAT --- SPLIT --- PANE
```

- 动态分栏工作区挂载于 `<AgentPanel>` 右侧 `<section>` 内、`<SessionAgentTabBar>` 正下方（不侵入顶栏与侧栏层级）。
- 切换多 Agent 页签（`Alt + 1..9`）或切换左侧会话时，主对话流与分栏区作为该 `sessionId` 的整体上下文同步切换；当 `openPaneCount === 0` 时，主对话流保持现状占据 100% 宽度，无空栏占位或视觉跳动。
- **用户正文阅读宽度保护**：主对话流在分栏展开时仍保持 `max-w-[880px] mx-auto` 自适应收缩，最小可读宽度为 `360px`。

### 2.2 四种视图态与窄窗响应式降级矩阵

依据 `<BODY>` 容器通过 `ResizeObserver` 实测的可用宽度 `containerW` 自动切换：

| 视图态 | 触发条件 / 入口 | 布局形态 | 约束与交互 |
| :--- | :--- | :--- | :--- |
| **单分栏 + 顶部页签条（默认）** | `containerW >= 960px` | 左主对话流 + 右 `SessionPaneWorkspace` 并排，分栏区内顶部显示 `1..N` 页签条，主区渲染当前活跃分栏 | 最高阅读效率；无额外嵌套阴影 |
| **双分栏并排对比（Dual-Split）** | `containerW >= 1360px` 且用户点击「并排对比」 | 分栏区内纵向一分为二（同时并排最多 `2` 个槽位），如「左：代码 Diff / 右：预览图或方案」 | 每槽最小宽 `280px`，其余分栏留在页签条一键切入，避免多栏挤压；容器缩窄至 `< 1360px` 时自动折叠回单槽 |
| **最大化态（Maximized）** | 用户点击最大化或按 `Ctrl + Shift + M` | 分栏区覆盖主对话流区域（保留顶栏与 `SessionAgentTabBar`） | 按 `Esc` 或再次触发一键还原 |
| **窄窗抽屉降级（Drawer）** | `720px <= containerW < 960px`（如 `variant="modal"` 现 `max-w-[1060px]` 展开侧栏时） | 分栏区脱离文档流，作为右侧抽屉覆盖层（`desk-popover` / `--desk-shadow-1`），主对话流保留 `>= 360px` | 点击遮罩边缘或 `Esc` 收起，不挤压消息气泡；若视口充足且已打开分栏，`variant="modal"` 可自适应放宽至 `min(92vw, 1440px)` 以启用并排阅读 |
| **极窄分栏切换（Segmented）** | `containerW < 720px` | 内容区顶部出现 `desk-segmented` 分段切换：`对话` \| `分栏 (N)` | 与移动端信息架构语义一致 |

### 2.3 拖拽调宽、折叠、重排、关闭与尊重用户控制权

1. **拖拽调宽**：复用 [`WorkspaceSidebar.tsx:461-466,1536-1538`](../packages/builtin-plugins/src/plugin-agent/WorkspaceSidebar.tsx) 的 Pointer Capture 机制；默认宽占比 `46%`，钳制区间 `[320px, 68%]`（且保证主对话流 `>= 360px`）。分割条默认 `1px solid var(--desk-separator)`，悬停/拖拽态切为 `2px` `var(--desk-border-active)`（无彩色光晕、无 `width` CSS 过渡动画）。宽占比按窗口角色分别持久化至 `localStorage['sa.agent.paneWidthRatio.home']` / `localStorage['sa.agent.paneWidthRatio.modal']`。
2. **手动折叠与防打扰原则**：
   - 折叠后分栏区收起为顶栏右侧紧凑胶囊按钮（展示分栏数量 `tabular-nums` 与 `--desk-info` 更新圆点）。
   - **关键 UX 约束**：Agent 在本会话中**首次**打开分栏（且用户未主动折叠）时自动展开；一旦用户**主动手动折叠**该会话的分栏区，后续 Agent 的 `open` / `update`（含 `focus: true`）**严禁强行弹开打断阅读**，仅点亮胶囊徽标与提示圆点；若系 `untrusted-trigger` 触发源，即使首次打开也强制 `focus = false` 不自动展开。
3. **页签交互**：
   - 每个页签包含：类型中性图标、单行截断标题（`hover` 显示完整标题）、更新/流式 `--desk-info` 6px 圆点（或不可信源 `--desk-warning` 圆点）、图钉固定按钮（图钉态不参与自动 LRU 淘汰提示）、`×` 关闭按钮。
   - 支持拖拽重排页签顺序（同步调 `agent.reorderSessionPanes`）；`×` 关闭同步调 `agent.closeSessionPane`，保证 Agent 下次调用 `session.pane.list` 感知一致。
   - 更多菜单提供：「关闭其他」「全部关闭」「恢复最近关闭」（软保留栈上限 `5` 条，其引用 `assets/*` **计入**单会话 `64 MiB` 配额；条目被淘汰或执行 `closeAll` 时由串行写队列触发孤儿资产 GC）。
4. **快捷键规划**（已核对 `Alt + 1..9` 归 `SessionAgentTabBar`、`Ctrl + Tab` 归 `SessionSwitcherModal`）：
   - `Ctrl + \`：折叠 / 展开当前会话分栏工作区（仅 `active && !exiting` 且分栏数 `> 0` 时生效）；为兼容中文输入法，精确匹配 `(e.key === '\\' || e.code === 'Backslash') && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey`。
   - `Ctrl + Shift + M`：切换分栏最大化 / 还原（避开 `Ctrl + M` 与文本输入冲突）。
   - `Esc`：分层响应——插入点位于 [`AgentPanel.tsx:2842`](../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx)（`lightboxImage` / `memoryModalOpen` / `reasoningPopoverOpen` / `policyPopoverOpen` / `slashMenu` / `fileMentionMenu` 之后、`if (modelPickerOpen) return; if (isHome) return; onClose()` 之前），依次处理「退出分栏最大化 / 收起窄窗抽屉」，最后才放行关闭外层 modal。

### 2.4 扁平视觉与主题 Token 规范（严格遵循 `ui-appearance` 技能与 `docs/18`）

1. **表面与层级（零模糊、零渐变、零多重阴影）**：
   - 分栏正文主底：`--desk-bg-surface`；页签条/工具条底：`--desk-bg-sunken`（或 `--desk-bg-control` 控件底）；内嵌卡片：`--desk-bg-card-solid`；代码/Diff/日志底：`--desk-code-bg`。
   - 并排态：`box-shadow: var(--desk-shadow-none)` + `1px solid var(--desk-border)` 描边区分层级。
   - 仅窄窗抽屉 / 下拉菜单使用 `desk-popover`（`--desk-shadow-1`）；仅图片全屏灯箱 / 对比模态使用 `desk-modal`（`--desk-shadow-2`）+ `desk-scrim`。
   - 语义色仅用「`-soft` 底 + 语义深字」：流式更新/信息统一 `--desk-info`；Diff 新增 `--desk-success-soft` + `--desk-success`；Diff 删除 `--desk-danger-soft` + `--desk-danger`；不可信触发源警示 `--desk-warning-soft` + `--desk-warning`。
2. **守护测试 `tests/flat-ui-guard.test.ts` 防踩坑清单（7 条红线 + 5 项专防）**：
   - 禁止裸 `#hex` / `rgb()` / `rgba()` / `hsl()`、Tailwind 调色板类（`bg-slate-*`、`text-sky-*` 等）、`backdrop-filter` / `backdrop-blur-*`、任意值 `rounded-[Npx]`、内联硬编码 `boxShadow`、明暗硬判 `presetId === 'glass-*' / 'neumorph-*'`。
   - **专防 1（透明图背景禁用棋盘格渐变）**：透明 PNG / WebP 预览底**严禁**使用 CSS `repeating-conic-gradient` / `linear-gradient` 棋盘格（会直接触发 `flat-ui-guard` 渐变规则报错），统一改为纯色表面切换按钮（`--desk-bg-sunken` 默认 / `--desk-bg-surface` 浅底 / `--desk-bg-field-solid` 中性底 / `--desk-text-primary` 反差底）。
   - **专防 2（不存在 `--desk-radius-md`）**：圆角严格走 4 档（`--desk-radius-xs` 6px / `--desk-radius-sm` 8px / `--desk-radius` 10px / `--desk-radius-lg` 14px，以及 `@theme` 桥接后的 `rounded-xs/sm/md/lg/xl`），严禁引用未定义的 `--desk-radius-md`。
   - **专防 3（Tailwind v4 字号语法）**：字号任意值必须写成 `text-[length:var(--desk-fs-xs)]` 等形式，禁止裸 `text-[var(--desk-fs-*)]`；所有行号、`+N -M`、缩放 `%`、尺寸 `W×H`、分栏计数一律加 `tabular-nums`。
   - **专防 4（动效约束）**：只允许对 `opacity`、`transform`、`background-color`、`border-color`、`color` 过渡（使用 `--desk-duration-fast/base` 与 `--desk-ease-out`），**严禁对 `width` 做 CSS transition**，并尊重 `prefers-reduced-motion`。
   - **专防 5（图标语义配色单一真源）**：遵循 [`packages/shared/src/icon-colors.ts`](../packages/shared/src/icon-colors.ts) 规则，折叠/最大化/关闭/拖拽/缩放等结构性字形保持中性 `currentColor`；如新增语义图标 class，补入 `ICON_COLOR_GROUPS`，不在 JSX 内写内联色值。

---

## 三、 富内容类型与安全渲染架构

前端通过轻量 `PaneRendererRegistry`（按 `payload.kind` 分发至 `React.lazy()` 子视图）支持 4 类内置主类型与 1 类结构化扩展点：

```text
packages/shared/src/
├── session-pane.ts            # 纯 TS 类型、配额常量、ID 正则与辅助函数（零 zod / 零 node:*，由 client.ts 导出）
└── session-pane-diff.ts       # 纯逻辑多文件 Unified/Split Diff 解析与行对齐（零 zod / 零 node:* / 零 DOM，桌面与移动共享）

packages/builtin-plugins/src/plugin-agent/panes/
├── SessionPaneWorkspace.tsx   # 分栏容器、页签条、拖拽调宽、双槽/最大化/窄窗降级、未读/折叠态
├── MarkdownPaneView.tsx       # 复用 MarkdownMessage + 自定义代码块 prop 注入懒加载 Mermaid + TOC 大纲
├── MermaidBlockView.tsx       # 独立 lazy chunk：mermaid strict + DOMParser 白名单 React SVG 映射 + 源码降级
├── ImagePaneView.tsx          # 单图缩放平移 / 多图画廊 / 双图并排与滑块卷帘对比（纯色背景切换）
├── DiffCodePaneView.tsx       # 多文件侧条 + Unified/Split 切换 + lowlight HAST 安全高亮 + 代码聚焦
└── StructuredPaneView.tsx     # 可扩展 JSON 树 / 表格 / 分级日志纯文本渲染器
```

### 3.1 文本 / Markdown（`kind: 'markdown'`）

- **复用渲染管线**：直接复用 [`MarkdownMessage.tsx`](../packages/builtin-plugins/src/plugin-agent/MarkdownMessage.tsx) 与 [`markdown-plugins.ts`](../packages/builtin-plugins/src/plugin-agent/markdown-plugins.ts)（GFM 表格/任务列表、KaTeX 公式、GFM Alerts、`remarkSafeHtml`、`safeMarkdownUrlTransform`、`lowlight.common` 语法高亮）；严禁开启 `rehype-raw` 或任何未消毒 HTML 透传。
- **长文档大纲（TOC）**：解析标题层级生成可收起侧边/顶部锚点目录，点击平滑滚动定位。
- **Mermaid 按需安全渲染（引入 `mermaid` 依赖时硬约束）**：
  1. **拆包隔离（10 类 `WindowRole`）**：仓库 [`packages/shared/src/rpc-protocol.ts:20`](../packages/shared/src/rpc-protocol.ts) 定义了 **10 类** `WindowRole`（`desktop`、`topbar`、`overlay`、`recovery`、`agent-home`、`agent-settings`、`explorer`、`edge-dock`、`parked-window`、`tray-popup`）。**严禁在通用 `MarkdownMessage.tsx` 中静态或默认挂载 `MermaidBlockView`**（避免污染复用该组件的 `agent-settings` 等窗口）；仅在 `MarkdownPaneView.tsx` 中通过自定义代码块渲染器 prop 动态 `React.lazy(() => import('./MermaidBlockView'))`，确保其余 **8 类非聊天角色**（含 `agent-settings` 与 `tray-popup`）、`client-shell` 入口包及 `mobile-app` 首屏包零引入 `mermaid`。
  2. **双层 XSS 防护（零 `dompurify` / 零 `dangerouslySetInnerHTML`）**：初始化强制 `{ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true }`；渲染产出的 SVG 字符串采用**零外部依赖 `DOMParser.parseFromString(svg, 'image/svg+xml')` + 显式 SVG 元素/属性白名单递归映射为 React 元素**，硬剥离 `<script>`、`<foreignObject>`、`<iframe>`、`<object>`、`<embed>`、所有 `on*` 事件属性、非 `#id` 页内锚点的 `href`/`xlink:href`、外部 `<image>` 以及 `<style>` 中的 `@import` 与外部 `url(...)`。
  3. **主题同步（零硬编码 `#hex` 兜底）**：通过 `getComputedStyle(document.documentElement)` 读取 `--desk-bg-surface`、`--desk-bg-control`、`--desk-border`、`--desk-text-primary`、`--desk-text-secondary`、`--desk-accent`、`--desk-info` 生成 `themeVariables`，监听 `data-desk-theme` 变更自动重绘；`MermaidBlockView` **严禁**在源码中写 `#hex` 兜底，SSR 或计算样式不可用时统一从 `@superagent/shared` 的 `THEME_PRESETS[presetId]` 读取对应预设值。
  4. **流式容错与交互**：内容仍处于流式更新且 fenced `mermaid` 块尚未闭合、或语法解析报错时，自动降级显示带行号的源码 + 可折叠错误提示，绝不闪现 Mermaid 默认炸弹图标；支持「图表 / 源码」一键切换与缩放适应。
- **三种增量更新语义**（`session.pane.update`）：
  - `replace`：全量替换正文内容。
  - `append`：尾部追加增量（支持可选 `separator`，如 `'\n'` 或 `'\n\n'`），适合流式长报告分块输出。
  - `patch`：精确文本替换 `{ oldText, newText, replaceAll? }`；未命中返回 `PATCH_TARGET_NOT_FOUND`，多处命中且 `replaceAll !== true` 返回 `PATCH_TARGET_AMBIGUOUS`。
  - 支持单调递增 `revision` 与可选 `expectedRevision` 乐观并发检查，冲突时返回 `REVISION_CONFLICT` 及当前最新 `revision`。

### 3.2 图片（`kind: 'image'`）

- **三种受控来源**：
  - `workspace-file`：当前会话绑定工作区内的相对路径或工作区内绝对路径（未绑定工作区时回落至默认工作区 `userdata/workspace`，严禁读取任意宿主机路径）。
  - `session-attachment`：引用当前会话 `userdata/agent/attachments/<sessionId>/` 已有图片附件 ID。
  - `pane-asset`：Agent 直接传入 `dataBase64`，落盘为 `userdata/agent/panes/<sessionId>/assets/<assetId>.<ext>` 二进制文件。
- **路径白名单与防穿越闭环（服务端硬校验）**：
  1. **允许根目录白名单仅限三处**：① 当前会话 `workspace.rootPath`（或未绑定时的 `userdata/workspace`）；② `userdata/agent/panes/<sessionId>/assets/`；③ `userdata/agent/attachments/<sessionId>/`。
  2. **规范路径与防 symlink / junction 逃逸**：`path.resolve` → 复用 [`router/scope-guard.ts:19-41`](../packages/builtin-plugins/src/plugin-agent/router/scope-guard.ts) 的 `resolveRealNormalizedPath` + [`:43-55`](../packages/builtin-plugins/src/plugin-agent/router/scope-guard.ts) 的 `isPathWithinBase`（兼容 Windows 大小写、`\`/`/`、盘符不一致、symlink 与 NTFS junction）。
  3. **二进制魔数嗅探与格式白名单**：复用 [`session-store.ts:119-166`](../packages/builtin-plugins/src/plugin-agent/session-store.ts) 的 `detectImageFormatFromBuffer`，**仅放行位图 `image/png`、`image/jpeg`、`image/webp`、`image/gif`**，明确拒绝不可信 SVG 文件作为 `<img>`/内联 DOM 渲染（避免 SVG 内嵌脚本/XXE/外部追踪）。
  4. **体积上限**：单张 `<= 10 MiB`（`MAX_PANE_IMAGE_BYTES`），单栏 `<= 12` 张（`MAX_PANE_IMAGES`），单栏总计 `<= 24 MiB`（`MAX_PANE_IMAGES_TOTAL_BYTES`）。
- **受控读取通道与快照策略**：
  - 统一通过宿主 RPC `agent.readPaneAsset(sessionId, paneId, assetId, opts?)` 读取（不新增/放宽 `file://` 或 `plugin://` 任意本地路径协议，天然同时兼容桌面端与移动端 `RemoteBridgeService`）。
  - 渲染端将返回字节转为 `URL.createObjectURL(blob)` 展示，并在组件卸载或切出 LRU 时显式调用 `URL.revokeObjectURL` 释放内存（小缩略图亦支持 `dataUrl` 缓存）。
  - **默认快照策略与孤儿资产 GC**：工作区来源图片 `<= 4 MiB` 且未显式指定 `snapshot: false` 时，打开瞬间默认拷贝快照至 `userdata/agent/panes/<sessionId>/assets/`（保证后续工作区改图/删图后历史会话仍可回溯）；`> 4 MiB` 或 `snapshot: false` 时仅记录受控工作区相对路径并提供「刷新」按钮。每次覆盖 `open`、替换图片 `update`、软保留栈溢出淘汰或 `closeAll` 后，`PaneStore` 在串行写队列内按「活跃分栏 ∪ 最近关闭软保留栈」引用集合自动 `unlink` 无引用孤儿 `assets/*`。
- **交互模式**：
  - `single`：滚轮 / 工具栏 `25%–400%` 缩放、按住拖拽平移、「适应窗口 / 1:1 原始尺寸」切换、纯色底切换、元信息栏（文件名、`W×H`、体积、来源）。
  - `gallery`：底部/顶部缩略图条切换与等宽网格总览，键盘左右方向键翻页。
  - `compare`：支持 2 张图片（`before` / `after` 或前两张）在「左右并排同步缩放平移」与「滑块卷帘对比（Curtain Slider）」两种模式间切换。

### 3.3 代码变化与代码浏览（`kind: 'diff'` & `kind: 'code'`）

- **Diff 三种输入形态**：
  1. `unifiedDiff`：标准单文件或多文件 Unified Diff 字符串。
  2. `before` / `after`：前后文本快照，由纯逻辑模块自动计算行级 + 词级差异。
  3. `source: 'git'`：由宿主直接读取当前会话绑定工作区的 Git Diff（支持 `scope: 'working-tree' | 'staged' | 'range'`、`baseRef?`、`headRef?`、`paths?`），大幅减少 Agent 把大段 Diff 塞入工具参数导致的 Token 消耗。
     - **防注入执行规范**：复用 [`router/triggers/git-local.ts:62-75`](../packages/builtin-plugins/src/plugin-agent/router/triggers/git-local.ts) 范式，使用 `execFile('git', ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--', ...safePaths])`（禁用 shell、`GIT_OPTIONAL_LOCKS=0`、`windowsHide: true`、`timeout: 5000ms`、`maxBuffer: 2 MiB`）；`baseRef` / `headRef` 严格通过正则 `/^[a-zA-Z0-9._/^~@-]{1,128}$/` 且禁止以 `-` 开头（防选项注入）；`paths` 逐项经 `ScopeGuard` 校验落在工作区内。
- **共享纯逻辑模块 `packages/shared/src/session-pane-diff.ts`（零依赖跨包复用）**：
  - 因 `@superagent/mobile-app` 未依赖 `@superagent/builtin-plugins`（且 `tsconfig.web.json` 对 `plugin-agent` 仅默认包含 `**/*.tsx`），多文件 Diff 纯逻辑统一置于 **`packages/shared/src/session-pane-diff.ts`**（零 `zod`、零 `node:*`、零 DOM），经 `packages/shared/src/client.ts` 导出；桌面端与 `mobile-app` 均仅从 `@superagent/shared` 导入。
  - 复用/对齐现有 [`tool-detail-parser.ts:144-243`](../packages/builtin-plugins/src/plugin-agent/tool-detail-parser.ts) 的 LCS 差异算法，产出结构化 `ParsedDiffFile[]`（`path`、`oldPath?`、`status: 'added' | 'modified' | 'deleted' | 'renamed'`、`additions`、`deletions`、`hunks[]` 含双侧行号、`isBinary`、`truncated`）及 `SplitDiffRow[]` 左右对齐行对（保留 `DiffSegment[]` 词级高亮）。
- **视图与性能护栏**：
  - 多文件变更左侧/顶部文件列表显示文件状态徽标与 `+N / -M`（`tabular-nums`），支持按文件名筛选与一键刷新（Git 来源）。
  - 支持 **Unified 单列** 与 **Split 左右并排** 一键切换（桌面分栏槽宽 `< 560px` 或移动端竖屏默认回落 Unified）。
  - 语法高亮统一基于 `lowlight.common` 将 HAST 节点**直接映射为 React 元素**（零 `dangerouslySetInnerHTML`）；单个文件超过 `1500` 行差异时默认折叠尾部或降级纯文本渲染，防止主线程卡顿。
- **代码浏览（`kind: 'code'`）**：
  - 支持内联 `code` 或受控 `workspace-file` 快照（支持「刷新」重新读取最新文件内容）；复用行号 + `lowlight.common` React HAST 高亮、自动换行、`highlightLines: [start, end]` 高亮聚焦区间及一键复制。

### 3.4 结构化扩展点（`kind: 'structured'`）与安全基线汇总

预留 `format: 'json' | 'table' | 'log'`，全部使用 React 纯文本节点渲染（零 HTML 解析）：
- `json`：可折叠 JSON 节点树 + 键名搜索 + 复制子路径。
- `table`：列定义 + 纯文本单元格，支持客户端排序、关键词筛选与等宽数字对齐（`tabular-nums`）。
- `log`：分级日志流（`debug | info | warn | error`，语义色仅作用于等级徽标），支持级别筛选与关键字搜索。

| 安全维度 | 威胁场景 | 强制防线 |
| :--- | :--- | :--- |
| **XSS / 脚本执行** | Markdown 内联 HTML、Mermaid SVG、SVG 图片、高亮输出 | 禁 `rehype-raw` 与 `dangerouslySetInnerHTML`；Mermaid `securityLevel: 'strict'` + `htmlLabels: false` + `DOMParser` SVG 白名单递归映射为 React 元素（零 `dompurify`）；禁止不可信 SVG 位图渲染 |
| **路径穿越与越权读取** | `../`、NTFS junction、symlink、任意盘符读取 | `resolveRealNormalizedPath` + `isPathWithinBase` 校验白名单三目录；未绑定工作区回落 `userdata/workspace`；`untrusted-trigger` 禁用全部本地文件/Git 读取 |
| **命令与选项注入** | Git `baseRef` / `headRef` / `paths` 传入 `--upload-pack` 等参数 | 无 shell `execFile` + `--no-ext-diff --no-textconv --` 分隔 + Ref 正则禁止前导 `-` + `paths` 逐项白名单校验 |
| **外链追踪 / 数据外泄** | 不可信触发源借 Markdown / Image 发起外站 HTTP 请求 | `untrusted-trigger` 剥离全部外部 `http(s)://` 图片 URL |
| **DoS / 渲染卡死** | 超大 Diff、巨型 Base64、高频流式追加、超长 Mermaid | 配额硬上限 + 10s 滑动限频 + 48ms 合并节流 + `5000ms` Git 超时 + `> 1500` 行 Diff 折叠降级 |

---

> **注意（转向说明）**：本文档 §一–§七 保留 Phase 33 初版设计脉络；实际落地代码已按用户后续要求**移除 Agent 自主创建分栏的工具能力**，全部改为用户点击聊天文件/代码/Diff 或通过常驻启动器主动打开（具体最终契约以 §五.4 / §六.2 / §八 为准）。

## 四、 Agent 工具契约、作用域隔离与安全治理（已于转向后移除）

### 4.1 精简高内聚 4 工具契约（兼容 Builtin LLM & ACP/Codex 环回 MCP）

| 宿主工具名 | 环回 MCP 自动映射名 | 风险级别 | 超时 | 职责 |
| :--- | :--- | :---: | :---: | :--- |
| `session.pane.open` | `session__pane__open` | `read` | 15s | 创建新分栏或按 `paneId` 幂等覆盖打开，返回轻量摘要（含 `paneId` 与 `revision`） |
| `session.pane.update` | `session__pane__update` | `read` | 15s | 按 `paneId` 执行 `replace` / `append` / `patch` 增量更新、改标题/模式或刷新 Git/文件快照 |
| `session.pane.close` | `session__pane__close` | `read` | 10s | 关闭指定 `paneId` 或 `all: true` 关闭当前会话全部动态分栏 |
| `session.pane.list` | `session__pane__list` | `read` | 10s | 返回当前会话活跃分栏轻量清单（**绝不返回大正文/Diff 原文/Base64**，节省模型 Token） |

#### 核心 JSON Schema 入参要点

```ts
// 1. session.pane.open（严禁接受 sessionId 入参）
{
  type: 'object',
  required: ['title', 'kind'],
  properties: {
    paneId: { type: 'string', description: '可选自定义稳定 ID（同 ID 幂等替换），仅限 [a-zA-Z0-9._-]' },
    title: { type: 'string', description: '分栏标题（1..64 字）' },
    kind: { type: 'string', enum: ['markdown', 'image', 'diff', 'code', 'structured'] },
    placement: { type: 'string', enum: ['auto', 'tab', 'split-right', 'maximize'] },
    focus: { type: 'boolean', description: '是否切到该分栏（默认 true；untrusted-trigger 与用户手动折叠态强制忽略）' },
    pinned: { type: 'boolean' },
    // kind === 'markdown'
    content: { type: 'string' },
    // kind === 'code'
    code: { type: 'string' },
    language: { type: 'string' },
    filePath: { type: 'string', description: '工作区受控相对/绝对路径（code/image 来源）' },
    highlightLines: { type: 'array', items: { type: 'number' } },
    // kind === 'image'
    imageMode: { type: 'string', enum: ['single', 'gallery', 'compare'] },
    images: { type: 'array', description: '每项含 source(workspace-file|session-attachment|pane-asset)、path/attachmentId/dataBase64、name、caption、snapshot?' },
    // kind === 'diff'
    diffSource: { type: 'string', enum: ['inline', 'before-after', 'git'] },
    unifiedDiff: { type: 'string' },
    before: { type: 'string' },
    after: { type: 'string' },
    gitScope: { type: 'string', enum: ['working-tree', 'staged', 'range'] },
    baseRef: { type: 'string' },
    headRef: { type: 'string' },
    paths: { type: 'array', items: { type: 'string' } },
    diffViewMode: { type: 'string', enum: ['unified', 'split'] },
    // kind === 'structured'（省略顶层 type，避免 validateToolInput 拒绝 JSON 数组/标量，交由 schemas.ts 按 kind+format 校验）
    format: { type: 'string', enum: ['json', 'table', 'log'] },
    data: { description: '结构化载荷（JSON 任意值 / { columns, rows } / { entries }）' },
  },
}

// 2. session.pane.update
{
  type: 'object',
  required: ['paneId'],
  properties: {
    paneId: { type: 'string' },
    op: { type: 'string', enum: ['replace', 'append', 'patch', 'meta', 'refresh'], description: '默认 replace' },
    expectedRevision: { type: 'number', description: '可选乐观并发版本号' },
    title: { type: 'string' },
    pinned: { type: 'boolean' },
    focus: { type: 'boolean' },
    // markdown/code replace 或 append
    content: { type: 'string' },
    separator: { type: 'string' },
    // markdown/code patch
    oldText: { type: 'string' },
    newText: { type: 'string' },
    replaceAll: { type: 'boolean' },
    // 变更图片列表、Diff 内容、结构化数据或切换展示模式（同 open）
    imageMode: { type: 'string', enum: ['single', 'gallery', 'compare'] },
    images: { type: 'array' },
    diffViewMode: { type: 'string', enum: ['unified', 'split'] },
    unifiedDiff: { type: 'string' },
    before: { type: 'string' },
    after: { type: 'string' },
    data: { description: '结构化载荷（省略顶层 type，交由 schemas.ts 按 kind+format 精确校验）' },
  },
}

// 3. session.pane.close
{
  type: 'object',
  properties: {
    paneId: { type: 'string', description: '要关闭的分栏 ID（all !== true 时必填）' },
    all: { type: 'boolean', description: '为 true 时关闭当前会话全部动态分栏' },
  },
}

// 4. session.pane.list
{
  type: 'object',
  properties: {},
}
```

- **统一错误码**：`PANE_NOT_FOUND`、`MAX_OPEN_PANES_REACHED`、`PATCH_TARGET_NOT_FOUND`、`PATCH_TARGET_AMBIGUOUS`、`REVISION_CONFLICT`、`PATH_OUT_OF_WORKSPACE`、`UNSUPPORTED_IMAGE_FORMAT`、`UNTRUSTED_LOCAL_READ_FORBIDDEN`、`PANE_RATE_LIMITED`、`PAYLOAD_TOO_LARGE`、`INVALID_GIT_REF`、`GIT_DIFF_FAILED`。
- **提示词引导（Builtin / ACP / Router 三路径精确注入，`< 200` 字）**：
  - **普通会话 Builtin**：在 `host.ts:buildSystemPrompt` 按工具可见性注入；
  - **ACP / Codex**：仅在首轮 `systemPrompt`（`<host_instructions>`，注明环回 MCP 映射名 `session__pane__*`）一次性注入，**不每轮重复塞入 `turnSystemHint`**（节省上下文 Token）；
  - **路由会话**：在 [`router/service.ts:1479-1598`](../packages/builtin-plugins/src/plugin-agent/router/service.ts) 构建 `effectiveSystemPrompt` 时，仅当 `allowedTools` 包含 `session.pane.open` 时条件注入。
  - 提示正文：「长文档/方案/架构图/多文件 Diff/对比图优先调用 `session.pane.open` 放入动态分栏并用 `session.pane.update` 复用 `paneId` 增量更新，主对话流保持精炼结论；简短回答直接输出文本，勿滥用分栏。」

### 4.2 严格 `sessionId` 作用域隔离与可见性矩阵

```mermaid
flowchart TB
  subgraph Builtin["Builtin LLM 运行时"]
    BR["runBuiltinLoop (run.sessionId)"]
  end
  subgraph External["ACP / Codex 外部运行时"]
    MCP["HostToolMcpBridge (/mcp/:bindingId + 24B Bearer Token)"]
    EX["executeHostToolForExternalRun (闭包强绑 run.sessionId)"]
    MCP --> EX
  end
  subgraph ExtMcp["ExternalMcpServer (外部客户端)"]
    EM["合成 sessionId = 'external-mcp'"]
  end
  TR["AgentToolRegistry.isToolAllowed\nrequiresUiSession: true"]
  PS["PaneStore (按 toolCtx.sessionId 隔离目录)\nuserdata/agent/panes/{sessionId}/"]

  BR -->|"注入 toolCtx.sessionId"| TR
  EX -->|"注入 toolCtx.sessionId"| TR
  EM -. "硬拒绝暴露" .-> TR
  TR -->|"无外部 sessionId 入参"| PS
```

1. **零外部 `sessionId` 入参**：4 个工具 Schema 均不接收 `sessionId`，执行器只消费宿主注入的 `toolCtx.sessionId`（来自 `run.sessionId` 或 `HostToolMcpBridge.bindSession` 独立 token 闭包），从根源杜绝跨会话读写/关闭越权。
2. **多 Agent 页签（[`docs/16`](./16-会话多Agent页签与路由协同管理.md)）归属与生命周期规则**：
   - 分栏严格归属单个页签 `sessionId`，不在同组 `groupId` 内隐式混用或共享。
   - **归档单页签（`archiveAgentTab`）**：完整保留 `userdata/agent/panes/<sessionId>/`，后续执行 `restoreAgentTab` 时无损恢复全部打开的分栏。
   - **替换页签（`replaceAgentTab`：普通会话 `/clear` 与 `/new`）**：旧页签分栏随旧页签归档保留；新空白页签以 `0` 分栏干净启动。
   - **分叉与重生（`forkSessionTurn` / `regenerateSessionTurn`）**：`forkSessionTurn` 创建的新分支页签以 `0` 分栏独立启动（不复制原页签分栏）；`regenerateSessionTurn` 原地重生回复保留当前页签既有分栏。
   - **物理删除（`deleteSession` / `deleteSessionGroup` / `deleteWorkspace({ deleteSessions: true })`）**：与 `usageStore.deleteSessions` 对称，统一将完整成员数组传入 `paneStore.deleteSessions(targetSessionIds)`；在既有五步 `teardownSessionRuntime` 后严格按「标记销毁 → 取消该批会话 `48ms` 节流 timer → 在串行写队列尾部 `fsp.rm`」顺序执行，杜绝删后滞后写盘复活。
3. **可见性与 `ExternalMcpServer` 硬排除（含 `tool-registry` 与设置页同步）**：
   - **双处契约同步**：在 [`packages/host-kernel/src/types.ts`](../packages/host-kernel/src/types.ts) 的 `AgentTool` 与 [`packages/shared/src/agent.ts`](../packages/shared/src/agent.ts) 的 `AgentToolSummary` 同步声明 `requiresUiSession?: boolean`。
   - **双顶层硬拒绝**：4 个分栏工具标记 `visibility: 'all'`、`requiresUiSession: true`；在 `AgentToolRegistry.isToolAllowed` 与 `isRouterToolSummaryAllowed` 顶层统一对 `tool.requiresUiSession && runtimeId === 'external-mcp'` 硬返回 `false`（防止 [`host.ts:465-490`](../packages/builtin-plugins/src/plugin-agent/host.ts) 的合成会话暴露分栏工具）。
   - **路由策略解耦 `includeDesktopTools`**：将 `'session.pane.*'` 加入 [`packages/shared/src/router.ts`](../packages/shared/src/router.ts) 的 `DEFAULT_SEARCH_ROUTER_TOOL_POLICY.allow`；同时在 [`tool-registry.ts:103-109`](../packages/builtin-plugins/src/plugin-agent/tool-registry.ts) 的 `isRouterToolSummaryAllowed` 中放行 `!tool.name.startsWith('session.pane.')`，使其仅受 `toolPolicy.allow/deny` 与 `groups.sessionUi` 控制（自定义路由按需在 `allow` 添加 `'session.pane.*'` 即可生效，**无需开启**默认关闭的 `includeDesktopTools`）。
   - **工具分组单一真源与穷举同步**：在 `AgentToolGroupId`（[`packages/shared/src/agent.ts:415-445`](../packages/shared/src/agent.ts)）新增 `'sessionUi'` 并将 `classifyToolGroup` 下沉至 `@superagent/shared` 单一真源（`session.pane.*` → `'sessionUi'`）；同步更新 [`AgentSettingsPanel.tsx`](../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx) 中穷举 `Record<AgentToolGroupId, ...>` 的 `classifySummaryToolGroup`（`:349`）、`getToolGroupMeta`（`:186`）与 `groupCounts`（`:4293`）。校验逻辑维持 `groups[group] === false` 才禁用，旧 `desk.patch.yml` 缺失 `sessionUi` 键时 100% 向后兼容。

### 4.3 权限模式与 `untrusted-trigger` 安全围栏

- **可信用户会话（`trusted-user`）**：分栏工具仅更新当前会话的只读展示区，不修改工作区文件也不操纵 OS 窗口，因此 `risk: 'read'` 默认自动放行以保持流畅交互；但工作区图片/代码/Git Diff 读取仍必须经过主进程 `ScopeGuard` 白名单路径硬校验。
- **不可信触发源（`untrusted-trigger`）单向污点粘滞与五重硬围栏**：
  - **单向污点粘滞（Monotonic Taint）**：因 [`host.ts:4137-4142`](../packages/builtin-plugins/src/plugin-agent/host.ts) 当前不对 `router` 会话继承历史污点，`PaneStore` 与 `pane-tools.ts` 独立判定 `isTainted = toolCtx.trustLevel === 'untrusted-trigger' || isSessionUntrustedTainted(session.messages) || existingPane?.trustLevel === 'untrusted-trigger'`——一旦触发（含 `persistent` 路由会话跨轮执行），该分栏即永久锁定 `trustLevel: 'untrusted-trigger'`，不可被后续可信用户轮次覆盖洗白。
  1. **禁抢焦点**：强制覆写 `focus = false`，严禁自动展开分栏或切换用户当前观看的分栏。
  2. **禁本地读取与刷新**：拒绝 `workspace-file`（图片/代码）与 `git` Diff 读取（返回 `UNTRUSTED_LOCAL_READ_FORBIDDEN`）；`agent.refreshSessionPane` 对污点分栏同样硬拒本地文件与 Git 读取（防止后续用户点击刷新触发越权回显）。
  3. **禁外站图片**：渲染前与落盘前剥离 Markdown/Image 中的全部外部 `http(s)://` 图片链接，防止追踪像素或隐蔽数据外泄。
  4. **来源警示徽标**：标记 `trustLevel: 'untrusted-trigger'` 的分栏头部固定展示 `--desk-warning-soft` 警示标签（「外部触发源」）。
  5. **收紧配额**：单会话活跃分栏上限由 `8` 收紧为 `2`，每分钟最多允许 `6` 次 `open` / `update`。

### 4.4 配额上限与防刷屏限频表

| 常量名 | 可信会话上限 | `untrusted-trigger` 上限 | 超限行为 |
| :--- | :---: | :---: | :--- |
| `MAX_OPEN_PANES_PER_SESSION` | `8` | `2` | 返回 `MAX_OPEN_PANES_REACHED`（提示先关闭不需要的分栏或复用 `paneId`） |
| `MAX_PANE_TEXT_BYTES` | `512 KiB` (UTF-8) | `128 KiB` | 返回 `PAYLOAD_TOO_LARGE` |
| `MAX_PANE_IMAGE_BYTES` | `10 MiB` | `4 MiB` | 返回 `PAYLOAD_TOO_LARGE` |
| `MAX_PANE_IMAGES` | `12` 张 / 栏 | `4` 张 / 栏 | 返回 `PAYLOAD_TOO_LARGE` |
| `MAX_PANE_IMAGES_TOTAL_BYTES` | `24 MiB` / 栏 | `8 MiB` / 栏 | 返回 `PAYLOAD_TOO_LARGE` |
| `MAX_PANE_DIFF_FILES` | `50` 文件 / 栏 | `10` 文件 / 栏 | 截断并标记 `truncated: true` |
| `MAX_PANE_MERMAID_CHARS` | `32 KiB` | `16 KiB` | 降级纯文本源码显示并提示 |
| `MAX_SESSION_PANES_TOTAL_BYTES` | `64 MiB` / 会话 | `16 MiB` / 会话 | 拒绝新写入并提示清理分栏 |
| 工具调用滑动窗口限频 | `20` 次 / `10s` | `6` 次 / `60s` | 返回 `PANE_RATE_LIMITED` |
| 实时事件合并节流窗口 | `48 ms`（同 `paneId` `append`） | `48 ms` | 合并为单次增量事件推送 |

---

## 五、 数据模型、跨进程协议与持久化瘦身设计

### 5.1 `@superagent/shared` 双出口硬隔离

严格遵守 [`docs/modules/shared.md`](./modules/shared.md) 与 [`electron.vite.config.ts`](../electron.vite.config.ts) 边界：

1. **新增 `packages/shared/src/session-pane.ts` 与 `packages/shared/src/session-pane-diff.ts`（规划）**（均为**零 `zod`、零 `node:*`**；`session-pane-diff.ts` 另要求零 DOM），集中承载纯 TS 类型、上限常量、ID 正则与多文件 Unified/Split Diff 算法，并统一从 [`packages/shared/src/client.ts`](../packages/shared/src/client.ts) re-export 供桌面渲染端与移动端安全消费。
2. **在 [`packages/shared/src/schemas.ts`](../packages/shared/src/schemas.ts)** 集中定义配套 Zod 校验 Schema（`SessionPaneOpenInputSchema`、`SessionPaneUpdateInputSchema`、`SessionPaneCloseInputSchema`、`SessionPaneManifestSchema`、`SessionPaneDetailSchema` 等），仅通过 [`packages/shared/src/index.ts`](../packages/shared/src/index.ts) 暴露给 Main / Preload / Vitest 测试，确保渲染包零 `zod` 体积泄漏。

### 5.2 核心 TypeScript 契约定义

```ts
export type SessionPaneKind = 'markdown' | 'image' | 'diff' | 'code' | 'structured'

export type SessionPanePlacement = 'auto' | 'tab' | 'split-right' | 'maximize'

export type SessionPaneStatus = 'ready' | 'streaming' | 'error'

export interface SessionPaneSummary {
  id: string
  sessionId: string
  title: string
  kind: SessionPaneKind
  status: SessionPaneStatus
  revision: number
  order: number
  pinned?: boolean
  unread?: boolean
  trustLevel?: 'trusted-user' | 'untrusted-trigger'
  sourceHint?: string // 如 "git: working-tree (6 files)"、"3 images"、"12.4 KB"
  approxBytes: number
  createdAt: number
  updatedAt: number
}

export interface SessionPaneImageItem {
  assetId: string
  name: string
  caption?: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  sizeBytes: number
  width?: number
  height?: number
  source: 'workspace-file' | 'session-attachment' | 'pane-asset'
  /** 若未做快照拷贝，仅记录受控相对路径，供 refresh 与桌面按需读取 */
  workspaceRelPath?: string
  /** 若引用会话附件，记录 attachmentId */
  attachmentId?: string
  /** 是否已快照落盘于 panes/<sessionId>/assets/ */
  snapshotted?: boolean
}

export interface SessionPaneDiffFile {
  path: string
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  unifiedDiff: string
  language?: string
  isBinary?: boolean
  truncated?: boolean
}

export type SessionPanePayload =
  | {
      kind: 'markdown'
      content: string
      tocEnabled?: boolean
    }
  | {
      kind: 'code'
      code: string
      language?: string
      filePath?: string
      highlightLines?: [number, number]
      snapshotted?: boolean
    }
  | {
      kind: 'image'
      mode: 'single' | 'gallery' | 'compare'
      items: SessionPaneImageItem[]
    }
  | {
      kind: 'diff'
      source: 'inline' | 'before-after' | 'git'
      viewMode: 'unified' | 'split'
      gitMeta?: { scope: 'working-tree' | 'staged' | 'range'; baseRef?: string; headRef?: string; paths?: string[] }
      files: SessionPaneDiffFile[]
      truncated?: boolean
    }
  | {
      kind: 'structured'
      format: 'json' | 'table' | 'log'
      data: unknown
    }

export interface SessionPaneDetail extends SessionPaneSummary {
  payload: SessionPanePayload
}

export interface SessionPaneListResult {
  sessionId: string
  paneRevision: number
  panes: SessionPaneSummary[]
}

export type AgentPaneEvent =
  | { type: 'pane-opened'; sessionId: string; paneRevision: number; pane: SessionPaneSummary; focus: boolean; placement?: SessionPanePlacement; ts: number }
  | {
      type: 'pane-updated'
      sessionId: string
      paneRevision: number
      pane: SessionPaneSummary
      focus?: boolean
      /** <= 16 KiB 的文本 append 增量可直接内联推送；其余更新置 payloadDeferred: true 触发按需拉取 */
      appendDelta?: { expectedBaseRevision: number; text: string; separator?: string }
      payloadDeferred?: boolean
      ts: number
    }
  | { type: 'pane-closed'; sessionId: string; paneRevision: number; paneIds: string[]; ts: number }
  | { type: 'pane-reordered'; sessionId: string; paneRevision: number; orderedPaneIds: string[]; ts: number }
```

- **主会话模型零膨胀与游标正交解耦**：`AgentSessionMeta`（[`packages/shared/src/agent.ts`](../packages/shared/src/agent.ts)）仅增 1 个轻量可选字段 `openPaneCount?: number`；**不修改 `AgentSessionViewCursor`（不引入 `paneRevision?`）**，保持纯同步消息游标 `buildSessionViewCursor(raw)` 与分栏 `paneRevision` 正交解耦。
- **防 `extractMeta` 抹除闭环**：在 `AgentSessionStore` 新增走串行 `enqueue` 锁的 `updateSessionOpenPaneCount(sessionId, openPaneCount)`，**仅在分栏开/关导致数量变化时**同步更新 `detail.openPaneCount`（`0` 时 `delete`）、`sessionCache`、`extractMeta`、`skipIndexIfMetaUnchanged` 与 `index.json`（正文 `update/append` 绝不触发 `sessionStore` 写盘）；并同步在 `RemoteSessionSummary`（含 `packages/remote-protocol/src/schemas.ts`）与 `AgentPanel.tsx` 的 `agent:sessions-updated` 合并逻辑中透传 `openPaneCount`。

### 5.3 磁盘持久化瘦身布局与按需懒加载链路

```text
userdata/agent/
├── sessions/
│   ├── index.json                  # 仅存轻量 openPaneCount?，零分栏正文/图片
│   └── <sessionId>.json            # 零分栏正文/图片，旧会话 100% 向后兼容
└── panes/                          # 按 sessionId 物理隔离
    └── <sessionId>/
        ├── manifest.json           # 轻量索引（< 4 KB）：paneRevision + SessionPaneSummary[]
        ├── items/
        │   └── <paneId>.json       # 单栏完整载荷（SessionPaneDetail）
        └── assets/
            └── <assetId>.<ext>     # 二进制位图资产（png/jpg/webp/gif），独立于 JSON
```

- 全部写入复用 `writeAtomic` / `writeAtomicBinary`，按 `sessionId` 维护串行写队列（避免并发 `append` / `update` 互相覆盖），内存维护 `LRU (48)` 索引缓存（不长期驻留大二进制图片 Buffer）；队列内同步执行孤儿 `assets/*` 引用集合 GC（保留 `活跃分栏 ∪ 最近关闭软保留栈`），批量删除统一走 `paneStore.deleteSessions(targetSessionIds)`（标记销毁 → 取消 `48ms` 节流 timer → 队列尾部 `fsp.rm`）。
- 旧会话不存在 `userdata/agent/panes/<sessionId>/` 目录时，直接返回 `{ paneRevision: 0, panes: [] }`，**无需任何数据迁移脚本**。

```mermaid
sequenceDiagram
  participant UI as "AgentPanel / SessionPaneWorkspace"
  participant IPC as "IpcGatewayService (cordis:set-subs)"
  participant PS as "PaneStore (userdata/agent/panes/)"

  Note over UI,PS: 1. 切换会话 / 切多 Agent 页签（极轻量）
  UI->>IPC: invoke('agent.listSessionPanes', sessionId)
  IPC->>PS: 读取 manifest.json (< 4 KB)
  PS-->>UI: { paneRevision, panes: SessionPaneSummary[] }
  Note over UI,PS: 折叠态 / 隐藏页签到此结束（0 个重内容 IPC、0 读盘 items/assets）

  Note over UI,PS: 2. 展开分栏或点击某页签（按需懒加载）
  UI->>IPC: invoke('agent.getSessionPane', sessionId, visiblePaneId)
  IPC->>PS: 仅读取 items/{visiblePaneId}.json
  PS-->>UI: SessionPaneDetail (仅当前可见 1~2 栏)

  opt 若分栏含图片
    UI->>IPC: invoke('agent.readPaneAsset', sessionId, paneId, assetId)
    IPC->>PS: 读取 assets/{assetId}.{ext} 或白名单校验后的工作区图
    PS-->>UI: 二进制 / dataUrl -> URL.createObjectURL (卸载 revoke)
  end
```

### 5.4 Host RPC 与实时增量事件契约

所有 RPC 经 `ctx.gateway.expose()` 注册（随调用方 fiber 自动注销，兼容 `shell.rebootHost` 热重启）：

| RPC 方法 | 参数 | 返回 | 说明 |
| :--- | :--- | :--- | :--- |
| `agent.openSessionPane` | `(sessionId, input)` | `SessionPaneOpenResult` | 用户主动打开/覆盖指定分栏（经 `SessionPaneOpenInputSchema` 校验，支持 `userInitiated`） |
| `agent.openSessionFilePane` | `(sessionId, input)` | `SessionPaneOpenResult` | 用户点击聊天文件打开分栏（自动识别 markdown/image/code、确定性 `paneId`、拒绝目录、`ENOENT` 返回 `FILE_NOT_FOUND`） |
| `agent.listSessionPanes` | `(sessionId)` | `SessionPaneListResult` | 读轻量 `manifest.json`（含 `paneRevision`） |
| `agent.getSessionPane` | `(sessionId, paneId, opts?: { fileIndex?: number; maxBytes?: number })` | `SessionPaneDetail \| null` | 按需拉取单栏完整载荷（支持多文件 Diff 按索引分片） |
| `agent.readPaneAsset` | `(sessionId, paneId, assetId, opts?: { maxEdgePx?: number })` | `{ mimeType, sizeBytes, width?, height?, dataUrl } \| null` | 受控读取位图资产；远程降采样经 `HostRuntimeDeps.resizeImageForRemote` 注入（见下） |
| `agent.closeSessionPane` | `(sessionId, paneId)` | `{ ok, paneRevision, closedIds }` | 用户手动关闭分栏（同步磁盘、触发 `updateSessionOpenPaneCount` 与 Agent `list` 视图） |
| `agent.closeAllSessionPanes` | `(sessionId)` | `{ ok, paneRevision, closedIds }` | 清空当前会话全部动态分栏（同步 GC 与 `openPaneCount` 归零） |
| `agent.reorderSessionPanes` | `(sessionId, orderedPaneIds)` | `{ ok, paneRevision, panes }` | 拖拽重排页签顺序并紧缩 `order` |
| `agent.refreshSessionPane` | `(sessionId, paneId)` | `SessionPaneDetail \| null` | 刷新 `git` Diff 或 `workspace-file` 快照（对 `untrusted-trigger` 污点分栏硬拒，返回 `UNTRUSTED_LOCAL_READ_FORBIDDEN`） |
| `agent.setSessionPanePinned` | `(sessionId, paneId, pinned)` | `SessionPaneSummary \| null` | 切换页签图钉状态 |
| `agent.restoreSessionPane` | `(sessionId, paneId?)` | `SessionPaneRestoreResult` | 从软保留栈恢复最近关闭分栏（污点会话复核 `16 MiB` 配额与外链图清洗） |

- **图片远程降采样依赖注入（禁 `builtin-plugins` 直引 `electron`）**：在 [`packages/host-kernel/src/types.ts`](../packages/host-kernel/src/types.ts) 的 `HostRuntimeDeps` 新增可选 `resizeImageForRemote?: (input: { buffer: Buffer; mimeType: AgentImageMimeType; maxEdgePx: number; maxBytes: number }) => Promise<{ buffer: Buffer; mimeType: AgentImageMimeType; width: number; height: number } | null>`，由 `bootstrap.ts` 使用 Electron `nativeImage` 实现、Vitest 单测注入纯 Node mock。保真规则：若原图长边 `<= maxEdgePx` 且 `dataUrl` UTF-8 字节 `<= 1.2 MiB`（原始二进制 `<= ~900 KiB`），**零重编码原样返回**（完整保留 GIF 动图与透明通道）；需缩放时 PNG 优先 `toPNG()`，仍超限则返回 `REMOTE_ASSET_TOO_LARGE`。
- **实时增量事件 `agent:pane-event` 与热重启自愈**：独立于 `agent:event`，依赖渲染进程 `cordis:set-subs` 按窗口过滤；在 **10 类** `WindowRole` 中仅订阅了 `agent:pane-event` 的 `#agent-home` / `#overlay` 接收推送，其余 **8 类**窗口零开销。`<= 16 KiB` 的文本 `append` 直接带 `appendDelta` 实现流式跟屏；大于 `16 KiB` 或结构性更新置 `payloadDeferred: true`，前端仅当该栏当前可见时按需调 `agent.getSessionPane`。`emergencyStopAndCleanup()` 必须清理全部分栏 `48ms` 节流定时器；`AgentPanel` / `SessionPaneWorkspace` 监听 `host:rebooted` 自动重拉 `agent.listSessionPanes`。

---

## 六、 移动端与远程连接适配（对齐 [`docs/17`](./17-移动端远程连接与APK客户端架构.md)）

### 6.1 窄屏展示形态（`packages/mobile-app`）

1. **入口胶囊**：[`ChatScreen.tsx`](../packages/mobile-app/src/components/ChatScreen.tsx) 顶栏右侧在 `openPaneCount > 0` 时渲染紧凑分栏胶囊（复用 `m-chip` / `m-btn`，展示图标 + 数量 `tabular-nums`，有新更新亮 `--desk-info` 点）。
2. **底部全高抽屉 `MobilePaneDrawer.tsx`**：
   - 所有新增 `m-*` 组件类**必须包在 `@layer components` 内**（遵守 `ui-appearance` 技能 §4.6，避免覆盖 Tailwind 工具类）；样式严格走 `--desk-*` token 与 `data-desk-theme`。
   - 抽屉顶部为横向可滑动分栏胶囊条（含 `untrusted-trigger` `--desk-warning-soft` 标识与关闭 `×`），内容区按 `kind` 分发：
     - `markdown`：复用 [`MobileMarkdown.tsx`](../packages/mobile-app/src/components/MobileMarkdown.tsx)（Mermaid 移动首期默认安全源码/按需懒加载二选一，避免增大 APK 首包）。
     - `image`：单图双指缩放/点击重置、画廊缩略切换、双图上下对比或滑块对比；画廊图片请求限制**最大并发 `<= 2`**（防帧缓冲冲顶），缩略图网格传 `maxEdgePx: 320`，点开单图/对比后再按 `maxEdgePx: 1600` 懒加载。
     - `diff` / `code`：直接复用 **`@superagent/shared`** 导出的纯逻辑 `session-pane-diff.ts`（不深导 `builtin-plugins`）；竖屏默认 Unified Diff（横屏可选切换 Split），多文件通过顶部下拉/胶囊切换并按 `fileIndex` 懒加载。
     - `structured`：JSON 折叠与表格横向滚动浏览。
3. **系统返回栈集成**：`MobilePaneDrawer` 与图片全屏预览须接入 [`App.tsx:12,132`](../packages/mobile-app/src/App.tsx) 的 `resolveMobileBackAction` 状态机（优先退出全屏预览 → 关闭抽屉 → 退出对话页）。

### 6.2 `RemoteBridgeService` 白名单 ACL 与防爆帧策略

严格沿用现有 9 项 `REMOTE_PERMISSIONS`（**不新增高危权限、保持 `desktop.control` 默认关闭**），在 [`plugin-remote-bridge/acl.ts`](../packages/builtin-plugins/src/plugin-remote-bridge/acl.ts) 增补以下 **11 项**白名单规则（3 读 / 8 写）：

| 远程 RPC | 鉴权策略（`assertSessionKindPermission`） | 预算与安全限制 |
| :--- | :--- | :--- |
| `agent.openSessionPane` | `write`（`worker` → `sessions.write` / `router` → `router.operate`） | 经 `SessionPaneOpenInputSchema` 校验；工作区路径仍受 `ScopeGuard` 硬校验 |
| `agent.openSessionFilePane` | `write`（同上） | 服务端 `ScopeGuard` 校验工作区边界，越界返回 `PATH_OUT_OF_WORKSPACE`、缺失返回 `FILE_NOT_FOUND` |
| `agent.listSessionPanes` | `read`（`worker` → `sessions.read` / `router` → `router.read`） | 仅返回轻量 `SessionPaneSummary[]` |
| `agent.getSessionPane` | `read`（同上） | 强制执行 `PANE_REMOTE_BUDGET_BYTES = 512 KiB` 裁剪；多文件大 Diff 支持按 `fileIndex` 分片拉取 |
| `agent.readPaneAsset` | `read`（同上） | 经 `HostRuntimeDeps.resizeImageForRemote` 降采样（缩略图 `320px` / 预览 `1600px`）；原图 `<= maxEdgePx` 且 `<= ~900 KiB`（`dataUrl` UTF-8 `<= 1.2 MiB`）零重编码原样返回（保 GIF/透明 PNG），超限返回 `REMOTE_ASSET_TOO_LARGE`，绝不触发 Relay 断链 |
| `agent.closeSessionPane` | `write`（`worker` → `sessions.write` / `router` → `router.operate`） | 仅操作当前 `sessionId` |
| `agent.closeAllSessionPanes` | `write`（同上） | 仅操作当前 `sessionId` |
| `agent.reorderSessionPanes` | `write`（同上） | 仅校验 ID 集合匹配 |
| `agent.refreshSessionPane` | `write`（同上） | 服务端执行原有 `ScopeGuard` / Git 防注入 / 单向污点围栏校验，客户端严禁传宿主机路径 |
| `agent.setSessionPanePinned` | `write`（同上） | 仅切换当前 `sessionId` 指定分栏的图钉状态 |
| `agent.restoreSessionPane` | `write`（同上） | 仅从当前 `sessionId` 软保留栈恢复（污点会话复核 `16 MiB` 配额并剥离外链图） |

- **事件、游标与冷开同步完整闭环**：
  1. [`RemoteBridgeService.handleGatewayEvent`](../packages/builtin-plugins/src/plugin-remote-bridge/service.ts) 订阅 `agent:pane-event`：同步调用 `this.timelineProjector.bumpSeq(ev.sessionId)`，仅向已通过 `timeline.subscribe` 订阅目标 `sessionId` 且具备对应读权限的连接转发（`48ms` 合并 + `256 KiB` 裁剪，大更新置 `payloadDeferred: true` 延迟至用户打开抽屉拉取）。
  2. [`packages/remote-client/src/client.ts:928-980`](../packages/remote-client/src/client.ts) 的 `handleFrame` 新增 `frame.topic === 'agent:pane-event'` 分支，调用 `this.timeline.applyPaneEvent(ev, frame.seq)` 并对外暴露 `onPaneEvent` 订阅接口。
  3. [`TimelineFetchResult`](../packages/remote-protocol/src/frames.ts)（**含 `freshness: 'current'` 分支**）、`RemoteSessionSummary`（透传 `openPaneCount?`）、`packages/remote-protocol/src/schemas.ts` 及 [`packages/remote-client/src/timeline-store.ts`](../packages/remote-client/src/timeline-store.ts) 的 `normalizeTimelineSessionState` 均保留并透传 `panes?: SessionPaneSummary[]`，冷开对话页单次往返拉齐，100% 向后兼容旧版 APK。

---

## 七、 分阶段实施路线、风险矩阵与量化验收测试清单

### 7.1 实施阶段划分（Phase 33.1 – 33.5）

| 阶段 | 主要涉及目录 / 文件 | 核心交付 | 退出门槛（Exit Criteria） |
| :--- | :--- | :--- | :--- |
| **Phase 33.1** 共享契约、Diff 算法与瘦身存储 | `packages/shared/src/session-pane.ts`、`session-pane-diff.ts`、`client.ts`、`schemas.ts`、`agent.ts`、`plugin-agent/session-store.ts`、`pane-store.ts` | 完成双出口纯类型/常量与零依赖 `session-pane-diff.ts`、`schemas.ts` Zod 校验、`AgentSessionMeta.openPaneCount?` + `session-store.updateSessionOpenPaneCount`（同步 `extractMeta` / `skipIndexIfMetaUnchanged` / `sessionCache`）、`PaneStore`（`manifest`/`items`/`assets`、原子写、LRU 48、路径白名单 `ScopeGuard`、魔数嗅探、孤儿资产 GC、配额限频、旧会话零迁移） | `pnpm typecheck` 通过；存储/Diff/白名单/GC/配额/兼容单测全绿 |
| **Phase 33.2** 四工具契约、MCP 绑定与宿主 RPC | `plugin-agent/pane-tools.ts`、`tool-registry.ts`、`AgentSettingsPanel.tsx`、`router/service.ts`、`host.ts`、`packages/host-kernel/src/types.ts`、`packages/shared/src/{agent,router}.ts` | 注册 `session.pane.open/update/close/list`（`data` 省略顶层 `type`）；`classifyToolGroup` 下沉 `shared` + `AgentSettingsPanel.tsx` 穷举同步 `sessionUi`；`AgentTool` & `AgentToolSummary` 补 `requiresUiSession` 并在双顶层硬排除 `external-mcp`；`isRouterToolSummaryAllowed` 放行 `!session.pane.`；Builtin/ACP/Router 三路径提示词注入；单向污点粘滞（含 `refreshSessionPane` 拒绝）；8 个 Host RPC、`agent:pane-event` 节流广播、`paneStore.deleteSessions` 销毁顺序与 `emergencyStopAndCleanup` | Builtin & ACP 环回 MCP 双链路作用域隔离、污点粘滞与 `sessionUi` 分组单测全绿 |
| **Phase 33.3** 桌面分栏工作区与富内容渲染 | `plugin-agent/panes/*`、`AgentPanel.tsx`、`packages/builtin-plugins/package.json`（按需引入 `mermaid`）、`packages/shared/src/icon-colors.ts` | 消费 `@superagent/shared` 的 `session-pane-diff.ts`；落地 `SessionPaneWorkspace`（单槽/双槽/最大化/窄窗抽屉/分段降级、`variant="modal"` 视口自适应放宽、拖拽调宽、折叠不强弹、`Ctrl+\` 输入法兼容 / `Ctrl+Shift+M` / `AgentPanel.tsx:2842` `Esc` 分层、`host:rebooted` 重同步）、`MarkdownPaneView` 自定义代码块 prop 懒加载 `MermaidBlockView`（`DOMParser` 白名单 React SVG + `THEME_PRESETS` 兜底，不污染 `MarkdownMessage`）、`ImagePaneView`、`DiffCodePaneView`、`StructuredPaneView` | `tests/flat-ui-guard.test.ts` 全绿；`electron-vite build` 确认 8 类非聊天 `WindowRole`（含 `agent-settings`、`tray-popup`）零引入 `mermaid`；浅/深双主题人工巡检完成 |
| **Phase 33.4** 远程网桥 ACL 与移动端抽屉 | `packages/host-kernel/src/{types,bootstrap}.ts`、`packages/remote-protocol/src/{frames,schemas}.ts`、`plugin-remote-bridge/{acl,service,timeline-projector}.ts`、`packages/remote-client/src/{client,timeline-store}.ts`、`packages/mobile-app/src/{App.tsx,styles.css,components/{ChatScreen,MobileMarkdown,MobilePaneDrawer}.tsx}` | 注入 `HostRuntimeDeps.resizeImageForRemote`（Electron `nativeImage` + 保真零重编码）；增补 **9 个**远程白名单 RPC（含 `agent.setSessionPanePinned`、`agent.restoreSessionPane`）；`RemoteBridgeService` 处理 `agent:pane-event` 同步 `bumpSeq`（`48ms` 合并 / `256 KiB` 裁剪）；`remote-client` `handleFrame` 路由 `agent:pane-event` 与 `onPaneEvent`；`TimelineFetchResult`（含 `freshness: 'current'`）与 `RemoteSessionSummary` 透传 `panes?` / `openPaneCount?`；移动端抽屉（画廊并发 `<= 2`、`320px`/`1600px` 双档、接入 `resolveMobileBackAction`） | 远程 ACL/降采样/帧路由/并发单测全绿；`pnpm build:mobile` 与 `tests/flat-ui-guard.test.ts` 全绿 |
| **Phase 33.5** 整合测试与文档同步 | `tests/phase33-session-dynamic-panes.test.ts`、`docs/modules/{shared,agent-and-router,remote-bridge-and-protocol,remote-client-and-mobile}.md`、本文档实施记录 | 端到端回归测试覆盖全矩阵；回填模块现状文档与实施偏差记录 | `pnpm typecheck && pnpm test && pnpm build` 全绿 |

### 7.2 风险矩阵与工程缓解

| # | 风险 | 触发场景 | 缓解措施 |
| :-: | :--- | :--- | :--- |
| 1 | **XSS / SVG 脚本注入** | 恶意 Markdown、Mermaid 输出含 `<script>`/`on*`/`<foreignObject>` 或 SVG 图片 | 禁 `rehype-raw` / `dangerouslySetInnerHTML`；Mermaid `securityLevel: 'strict'` + `htmlLabels: false` + `DOMParser` SVG 白名单递归映射 React 元素（零 `dompurify`）；图片魔数仅放行位图（拒 SVG） |
| 2 | **路径穿越 / 越权读文件 / 污点洗白** | `../`、NTFS junction、symlink、持久化路由会话接收 `untrusted-trigger` 后下轮可信消息读文件或点刷新 | `resolveRealNormalizedPath` + `isPathWithinBase` 硬校验三白名单目录；`PaneStore` 实施单向污点粘滞（`isSessionUntrustedTainted` ∪ `existingPane.trustLevel`），`refreshSessionPane` 硬拒本地读 |
| 3 | **Git 参数注入 / 主进程阻塞** | `baseRef`/`headRef` 以 `-` 开头或大仓库产生数十 MB Diff | 无 shell `execFile` + `--no-ext-diff --no-textconv --` + Ref 正则 + `5000ms` 超时 + `maxBuffer: 2 MiB` |
| 4 | **跨包边界与 `shared/client.ts` 污染** | `mobile-app` 深导 `builtin-plugins` 造成 TS 边界破坏，或 `client.ts` 误引入 `zod`/`node:*` | 纯类型放 `session-pane.ts`、共享 Diff 放 `session-pane-diff.ts`（均零 `zod`/零 `node:*`/零 DOM，经 `client.ts` 导出）；Zod Schema 集中放 `schemas.ts`（仅 `index.ts` 导出） |
| 5 | **外部 MCP 泄露分栏工具 / 索引抹除** | `ExternalMcpServer` 暴露分栏工具；后续消息写盘 `extractMeta` 覆盖 `openPaneCount` | `AgentTool` 与 `AgentToolSummary` 同步 `requiresUiSession = true`，`isToolAllowed` + `isRouterToolSummaryAllowed` 双顶层硬拒绝 `external-mcp`；`updateSessionOpenPaneCount` 走 `enqueue` 锁同步 `detail` / `sessionCache` / `index.json` |
| 6 | **扁平视觉守护测试违规** | 透明图用棋盘格渐变、误写 `--desk-radius-md`、`MermaidBlockView` 写 `#hex` 兜底、Tailwind v4 字号漏 `length:`、`m-*` 未包 `@layer components`、`width` 加 transition | 开工前对照 §2.4/§3.1 防踩坑清单（兜底色取 `THEME_PRESETS[presetId]`），每次 UI 提交必跑 `tests/flat-ui-guard.test.ts` |
| 7 | **高频更新卡顿 / 画廊并发冲顶 / Relay 断链** | Agent 流式高频 `append`、超大 Diff、移动端画廊同时拉 12 张大图或超 2 MiB 单帧 | 48ms 合并节流、10s/20 次限频、`> 1500` 行 Diff 折叠、`512 KiB` / `1.2 MiB` 远程预算 + `resizeImageForRemote` + 画廊并发 `<= 2`（`320px`/`1600px`） |
| 8 | **抢占焦点 / 删后复活 / 孤儿资产** | 强弹已折叠分栏、多页签删组时滞后写盘复活、覆盖图片遗留无引用资产 | 按 `sessionId` 隔离折叠偏好；`paneStore.deleteSessions` 按「标销毁 → 清 timer → 队列尾 `fsp.rm`」；串行队列内引用集合 GC 孤儿 `assets/*` |

### 7.3 量化验收指标与 Vitest 测试规划

#### 量化指标

| 指标 | 目标值 |
| :--- | :--- |
| 切换会话时分栏索引读取体积 | `< 4 KB`（仅读 `manifest.json`，零正文/图片） |
| 隐藏多 Agent 页签 / 折叠态重内容 IPC 数 | **0** |
| 旧会话兼容迁移脚本数 | **0**（缺失 `panes/<sessionId>/` 自动视为空） |
| 单会话活跃分栏上限 | `8`（`untrusted-trigger`: `2`） |
| 单分栏文本上限 / 图片单张上限 / 总磁盘上限 | `512 KiB` / `10 MiB` / `64 MiB`（含软保留栈引用资产） |
| 远程 `getSessionPane` / `readPaneAsset` 帧载荷 | `<= 512 KiB` / `<= 1.2 MiB`（严守 Relay 2 MiB 硬限；画廊并发 `<= 2`） |
| `tests/flat-ui-guard.test.ts` 违规项 | **0** |
| `mermaid` 泄漏至非聊天 `WindowRole` 分包数（共 10 类角色） | **0**（8 类非聊天角色含 `agent-settings`/`tray-popup` 与入口包零引入） |

#### 自动化测试清单（`tests/phase33-session-dynamic-panes.test.ts` + `tests/flat-ui-guard.test.ts`）

1. **工具作用域隔离与 `structured.data` 数组校验**：会话 A 调用 `open / update / close / list` 仅作用于会话 A；向入参强塞 `sessionId: 'ses-b'` 被忽略/拒绝；ACP 环回 MCP `HostToolMcpBridge` 双会话并发独立绑定零串栏；`structured` 传入 JSON 数组不被 `validateToolInput` 拦截。
2. **多 Agent 页签与分叉/重生生命周期联动**：同组 `grp-...` 两页签各自独立分栏；`archiveAgentTab` 保留磁盘、`restoreAgentTab` 无损恢复；`replaceAgentTab` 与 `forkSessionTurn` 新页签分栏归零、`regenerateSessionTurn` 保留分栏；`deleteSession` / `deleteSessionGroup` / `deleteWorkspace({ deleteSessions: true })` 调用 `paneStore.deleteSessions` 物理删除且无滞后写盘复活。
3. **`ExternalMcpServer`、路由策略与 `sessionUi` 分组**：`external-mcp` 工具列表中不包含任何 `session.pane.*`（覆盖 `isToolAllowed` 与 `isRouterToolSummaryAllowed`）；搜索总控路由默认放行 `session.pane.*`；自定义路由 `includeDesktopTools: false` + `allow: ['router.*', 'session.pane.*']` 可正常启用；旧 `AgentToolsPolicyConfig` 缺失 `sessionUi` 键时默认兼容启用。
4. **`untrusted-trigger` 单向污点粘滞围栏**：强制 `focus = false`；读取 `workspace-file` / `git` 返回 `UNTRUSTED_LOCAL_READ_FORBIDDEN`；持久化路由会话接收 `untrusted-trigger` 后下轮可信消息更新同分栏仍维持污点，`agent.refreshSessionPane` 硬拒本地读；外链 `https://` 图片被剥离；配额收紧为 `2` 栏 / `6` 次每分钟。
5. **路径白名单与防穿越**：`../` 相对穿越、跨盘符路径、symlink / junction 指向工作区外均返回 `PATH_OUT_OF_WORKSPACE`；未绑定工作区时限制在 `userdata/workspace` 内。
6. **图片魔数、配额与孤儿资产 GC**：伪装 `.png` 的 HTML/文本与 SVG 均被 `detectImageFormatFromBuffer` 拒绝；超 `10 MiB` 单图、超 `12` 张、超 `24 MiB`、超 `64 MiB` 会话总额（含软保留栈）及 `10s` 内超 `20` 次调用均返回预期错误码；覆盖 `open` / 替换 `update` / 软保留栈溢出 / `closeAll` 后孤儿 `assets/*` 被 GC 删除。
7. **Git Diff 与 `session-pane-diff.ts`**：`baseRef = '--upload-pack=calc'` 等恶意参数返回 `INVALID_GIT_REF`；验证 `@superagent/shared` 导出的 `session-pane-diff.ts` 多文件解析、新增/删除/重命名状态、Split 双侧行对齐与词级差异高亮。
8. **瘦身持久化、`openPaneCount` 与增量更新语义**：校验 `sessions/index.json` 与 `<sessionId>.json` 零分栏正文；验证追加多轮消息后 `extractMeta` **不抹除** `openPaneCount`（`0` 时移除键）；`replace` / `append` / `patch`（含 `PATCH_TARGET_NOT_FOUND`、`PATCH_TARGET_AMBIGUOUS`、`REVISION_CONFLICT`）原子写盘；无 `panes/` 目录旧会话正常返回空列表。
9. **远程 ACL、降采样注入与帧路由**：覆盖全部 **9 个**白名单 RPC（含 `agent.setSessionPanePinned` 与 `agent.restoreSessionPane`）；无权限/跨 `sessionKind`/宿主机路径拒绝；mock `HostRuntimeDeps.resizeImageForRemote` 验证降采样及 GIF/透明 PNG `<= ~900 KiB` 零重编码保真、`> 1.2 MiB` 返回 `REMOTE_ASSET_TOO_LARGE`；验证 `RemoteBridgeService.handleGatewayEvent` 同步 `bumpSeq`、`remote-client` `handleFrame` 分发 `agent:pane-event` / `onPaneEvent`、`TimelineFetchResult` `freshness: 'current'` 保留 `panes`。
10. **UI 渲染回归与视觉巡检**：SSR/纯逻辑验证窄窗 3 档降级阈值、折叠不强弹、`host:rebooted` 重拉、Mermaid `DOMParser` SVG 清洗与语法错误降级源码；人工按 `docs/18 §6.2` 巡检 **`flat-light` 与 `flat-dark` 双主题**（单槽/双槽/最大化/窄窗抽屉/移动端抽屉与返回栈、Markdown/Mermaid、图片纯色底切换与卷帘对比、Unified/Split Diff、不可信警示徽标）。

---

## 八、 实施记录与用户主动模式转向（Phase 33.1–33.5）

- **状态**：已完成实施并按用户最新要求完成「**去掉 Agent 创建分栏能力，改为用户自己打开**」转向。
- **已移除的 Agent 侧分栏创建能力**：
  - 删除 `packages/builtin-plugins/src/plugin-agent/pane-tools.ts` 及 `builtin-plugins/src/host.ts` 导出；
  - 移除 `plugin-agent/host.ts` 中的 `registerSessionPaneTools` 与 Builtin/ACP 分栏提示词注入，移除 `router/service.ts` 中的 `SESSION_PANE_PROMPT_GUIDANCE` 注入；
  - 恢复 `packages/shared/src/router.ts` 的 `DEFAULT_SEARCH_ROUTER_TOOL_POLICY.allow` 为 `['router.*', 'widget.*']`；
  - 移除 `packages/shared/src/agent.ts` 中的 `sessionUi` 分组与 `AgentToolSummary.requiresUiSession?`，移除 `packages/host-kernel/src/types.ts` 中的 `AgentTool.requiresUiSession?`，清理 `tool-registry.ts` 特判与 `AgentSettingsPanel.tsx` 对应分组映射。
- **最终用户主动触发入口（桌面 + 移动端）**：
  - **聊天内容直达**：
    - `MarkdownMessage.tsx` 与 `MobileMarkdown.tsx`：保持 `isSafeMarkdownLinkUrl` / `safeMarkdownUrlTransform` 零削弱、绝不输出 `href="file://"`；新增共享 HAST 插件 `rehypeAnnotateCodeNodes`（标注 `data-md-code-block` 与链接内 `data-md-in-link` 避免嵌套按钮/灰底）与 `rehypeLinkBareFileRefs`（调用 `splitTextWithFileRefs` 自动将纯文本中的明确文件路径/行号提升为文件引用链接）；统一使用扁平 `.desk-file-ref` / `.m-file-ref`（`--desk-info-soft` 底 + `--desk-info` 字 + `FileText` 图标，零裸色/渐变/阴影，保留划选文本能力与 `window.getSelection()` 防误触），并在 `ConversationStream.tsx` 中同步透传至思考过程与历史摘要检查点（用户气泡不启用）。安全文件链接改写为 `CHAT_PANE_FILE_LINK_PREFIX`（`sa-pane-file:`）并渲染 `<button data-chat-file-link="true">`，安全行内代码路径渲染为 `<code role="button" data-chat-file-code="true">`（严格排除 JS 点号符号、外链 URL、域名与斜杠词）；桌面端代码块附带 `分栏` 按钮（`data-code-open-pane="true"`）。
    - `ToolCallDetailsView.tsx`（桌面）与 `ToolCallCard.tsx`（移动）：对 `edit` / `write` / `read` / `search` 的文件路径与 Diff 提供点击打开与紧凑 `分栏` 按钮（经 `ConversationStream.tsx` / `ChatScreen.tsx` 透传）。
  - **常驻分栏启动器**：
    - 桌面端：`AgentPanel.tsx` 顶栏在存在活跃会话时始终展示 `分栏` 按钮（`0` 栏时显示 `data-session-pane-launcher="true"` 打开 `PaneLauncherMenu`，支持 `agent.suggestFiles` 搜文件、Git 工作区/暂存区 Diff、`agent.pickFiles` / `agent.pickImages` 与恢复最近关闭）；`SessionPaneWorkspace.tsx` 页签条新增 `+`（`data-pane-tabbar-add="true"`），`Esc` 分层关闭覆盖 `paneLauncherOpen`。
    - 移动端：`ChatScreen.tsx` 顶栏常驻 `data-mobile-pane-trigger="true"`（活跃分栏 `> 0` 展示数量徽标，`0` 且有可恢复历史保留恢复按钮）；`MobilePaneDrawer.tsx` 空态与 `+`（`data-mobile-pane-add="true"`）均提供 `data-mobile-pane-launcher="true"`（搜工作区文件 + Git 工作区/暂存区 Diff），并支持 Markdown `filePath` 刷新。
- **核心落地文件**：
  - 共享契约：`packages/shared/src/session-pane.ts`（增 `FILE_NOT_FOUND`、Markdown `filePath?`/`snapshotted?`、`SessionPaneOpenFileInput`、`SessionPaneOpenResult`、`CHAT_PANE_FILE_LINK_PREFIX`、`ChatFileLinkTarget`、`parseChatFileLinkTarget`、`parseInlineCodeFileTarget`、`buildDeterministicFilePaneId`）、`packages/shared/src/session-pane-diff.ts`（经 `client.ts` 与 `index.ts` 双出口导出，零 `zod` / `node:*` / DOM）、`packages/shared/src/schemas.ts`、`packages/shared/src/agent.ts`、`packages/shared/src/router.ts`。
  - 宿主存储与 RPC：`packages/host-kernel/src/{types,bootstrap}.ts`（`AgentServiceContract` 增 `openSessionPane` / `openSessionFilePane`，保留 `HostRuntimeDeps.resizeImageForRemote` Electron `nativeImage` 实现）、`packages/builtin-plugins/src/plugin-agent/{session-store,pane-store,host,router/service.ts}`（`openPane`/`updatePane` 支持 `opts.userInitiated`，仍强制执行 `ScopeGuard` / Git Ref 正则 / 魔数 / 配额 / XSS 清洗与污点分栏拒刷；`updatePane` `op === 'refresh'` 支持 Markdown `filePath`）。
  - 桌面动态分栏工作区：`packages/builtin-plugins/src/plugin-agent/panes/{SessionPaneWorkspace,MarkdownPaneView,MermaidBlockView,ImagePaneView,DiffCodePaneView,StructuredPaneView}.tsx`、`AgentPanel.tsx`、`ConversationStream.tsx`、`MarkdownMessage.tsx`、`ToolCallDetailsView.tsx`（`MarkdownPaneView` 支持 YAML frontmatter 卡片、清洗后带行号 TOC、`预览`/`源码` 切换、文内搜索、相对路径 `baseFilePath` 传递与 `highlightLines` 自动切源码定位；`DiffCodePaneView` 支持多行块级 HAST 高亮、扩展语言映射、`> 1500` 行窗口化渲染、搜索/`:行号` 跳转与点击/Shift+点击选行复制）。
  - 远程协议、网桥与移动端：`packages/remote-protocol/src/{frames,schemas}.ts`、`packages/builtin-plugins/src/plugin-remote-bridge/{acl,service,timeline-projector,directory-aggregator}.ts`（ACL 共 **11 项**分栏 RPC：3 读 / 8 写，零 `desktop.control`）、`packages/remote-client/src/{client,timeline-store}.ts`、`packages/mobile-app/src/{App.tsx,styles.css,lib/native-bridge.ts,components/{ChatScreen,MobileMarkdown,ToolCallCard,MobilePaneDrawer}.tsx}`。
  - 自动化测试：`tests/phase33-session-dynamic-panes.test.ts`（覆盖无 `session.pane.*` 工具/分组/提示词、文件链接解析、`openSessionFilePane` 自动识别与边界校验、桌面/移动 SSR 零 `href="file://"`、启动器与 11 项远程 ACL）。
- **与初稿的关键实现校准**：
  1. **RPC 数量由 8 项扩展为 11 项**：Phase 33.3 新增 `agent.restoreSessionPane`，转向用户主动打开模式后新增 `agent.openSessionPane` 与 `agent.openSessionFilePane`，全部纳入远程白名单 ACL（3 读 / 8 写，零 `desktop.control`）。
  2. **Mermaid v13 适配**：`mermaid@13.0.0` 已移除 `htmlLabels` 配置项并默认输出纯 SVG 标签；`MermaidBlockView.tsx` 使用 `{ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'base', themeVariables }` 配合 `DOMParser` + SVG 元素/属性白名单递归转 React 元素（保留 CSS `--*` 自定义属性大小写，零 `dompurify` / 零 `dangerouslySetInnerHTML` / 零硬编码 `#hex`）。
  3. **移动端构建包 `zod` 说明**：既有 `packages/remote-protocol/src/schemas.ts`（经 `remote-client` 的 `RemoteFrameSchema`）已在 Phase 32 中引入 `zod` 至移动端产物；本次新增的 `session-pane.ts`、`session-pane-diff.ts` 与 `MobilePaneDrawer.tsx` **零新增 `zod`、零 `mermaid`、零 `electron`、零 `@superagent/builtin-plugins` 泄漏**。
  4. **桌面 UI 批审加固**：`SessionPaneWorkspace` 内部状态统一采用 `${sessionId}\0${paneId}` 复合键隔离同名 `paneId`；`segmented` 模式可见性与顶栏按钮同步绑定 `segmentedTab`；`setMaximized` 限定 `isCurrent`；`AgentPanel` 顶栏在全关且存在 `recentlyClosed` 时保留恢复入口；`restoreClosedPane` 对后置污点会话复核 `16 MiB` 总配额并执行外链图片剥离；`ImagePaneView` 改为 effect cleanup 即时回收 Blob URL 并保留 `dataUrl` 供全屏灯箱使用；`handleChatOpenDiffInPane` 与 `handleOpenDiffInPane` 的 `diff-${slug}` 已剥离 `..` 防止触发 `isValidPaneId` 拒绝。
