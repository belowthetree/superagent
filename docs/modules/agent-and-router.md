# 智体与多路由模块参考（`plugin-llm-router` / `plugin-agent`）

[← 返回架构总览](../README.md)

## 一、模块定位与四层协作架构

`packages/builtin-plugins/src/plugin-llm-router` 与 `packages/builtin-plugins/src/plugin-agent` 构成 superagent 的 **AI 智体与多路由编排核心**，由 `src/host.ts` 在 `ctx.llm` 就绪后依次装配，并在渲染端按 `agent-home`、`agent-panel`、`agent-settings` 三个分包按需加载。

```mermaid
flowchart TB
  llm["plugin-llm-router (ctx.llm)"]
  agent["plugin-agent (ctx.agent)"]
  router["plugin-agent/router (ctx.agentRouter)"]
  viewer["plugin-agent/router-viewer (三轨查看器)"]
  ui["AgentHomeShell / AgentPanel / AgentSettingsPanel"]
  mcp["双向 MCP (McpClientManager / Loopback / External)"]
  rt["多运行时 (Builtin / ACP / Codex / External)"]

  llm --> agent
  rt --> agent
  mcp --> agent
  agent --> router
  router --> viewer
  agent --> ui
  router --> ui
```

---

## 二、目录结构

```text
packages/builtin-plugins/src/
├── plugin-llm-router/
│   └── index.ts                      # LlmRouterService（ctx.llm + llm.* RPC）
└── plugin-agent/
    ├── host.ts                       # AgentService（ctx.agent + agent.* RPC + ReAct 环）
    ├── acp-runtime.ts                # ACP 外部运行时适配（含合成 full-access 模式与 agy 额度解析）
    ├── codex-runtime.ts              # Codex 外部运行时适配与速率限制解析
    ├── external-runtimes.ts          # 外部运行时桥接工厂
    ├── mcp-manager.ts                # McpClientManager（连接外部 MCP Server）
    ├── loopback-mcp.ts               # HostToolMcpBridge（superagent-host 环回 MCP）
    ├── external-mcp-server.ts        # ExternalMcpServer（Streamable HTTP 对外暴露 + Token 预设）
    ├── tool-registry.ts              # 桌面 / 窗口 / 挂件 / 记忆 / 配置内置工具（32 项）
    ├── workspace-tools.ts            # 工作区工具（fs.read_file / fs.list_dir / shell.exec）
    ├── widget-pipeline.ts            # WidgetPipelineEngine（AI 造挂件 + 1500ms 试挂载自愈）
    ├── session-store.ts              # 会话原子持久化与附件存储
    ├── session-groups.ts             # grp-... 多 Agent 页签组聚合、归档与 Alt+1..9 切换逻辑
    ├── session-switcher.ts           # 最近会话快速切换纯逻辑
    ├── usage-store.ts                # Token 用量与成本统计存储
    ├── provider-discovery-cache.ts   # 模型发现结果持久化缓存
    ├── workspace-file-search.ts      # 工作区文件检索（支撑 @ 文件引用）
    ├── conversation-model.ts         # 对话时间线数据模型
    ├── conversation-folding.ts       # 思考与工具调用折叠逻辑
    ├── conversation-scroll.ts        # 会话尾窗懒加载、滚动锚点与分页合并纯逻辑
    ├── tool-detail-parser.ts         # 工具调用 diff / 终端 / 计划详情解析
    ├── composer-commands.ts          # 斜杠指令解析（/new /clear /compact /memory /settings 等）
    ├── composer-file-mentions.ts     # @ 文件引用解析
    ├── composer-image-attachments.ts # 图片附件处理与校验
    ├── markdown-plugins.ts           # Remark/Rehype 管线配置（GFM / Math / Highlight）
    ├── AgentHomeShell.tsx            # 智能优先模式智体主页壳
    ├── AgentPanel.tsx                # 浮层对话面板（Alt + A）
    ├── AgentSettingsPanel.tsx        # 独立设置窗口（外观 / 模型提供商 / 智能体 / 审批与 MCP / 用量 / 窗口与翻页 / 语音输入 / 移动端连接；共用 ../settings-ui.tsx 原语）
    ├── WorkspaceSidebar.tsx          # 工作区与会话组侧栏
    ├── SessionAgentTabBar.tsx        # 普通会话多 Agent 页签栏
    ├── SessionSwitcherModal.tsx      # Ctrl + Tab 最近会话切换弹窗
    ├── ConversationStream.tsx        # 流式对话时间线视图（透传文件/代码/Diff 分栏打开回调）
    ├── AgentQuestionPanel.tsx        # 提问卡片与交互回答面板
    ├── ComposerModelPicker.tsx       # 输入框模型与思考强度选择器
    ├── ComposerFileMentionMenu.tsx   # 输入框 @ 文件联想菜单
    ├── ContextWindowMeter.tsx        # 上下文窗口用量表
    ├── ToolCallDetailsView.tsx       # 工具调用详情展示（文件路径与 Diff 支持一键分栏打开）
    ├── MarkdownMessage.tsx           # Markdown / KaTeX / 代码高亮消息渲染（安全 file link/行内代码/代码块分栏触发，支持 renderCodeBlock / urlTransform）
    ├── pane-store.ts                 # SessionPaneStore（panes/<sessionId>/ 瘦身持久化、GC、配额、openFilePane 与单向污点粘滞）
    ├── panes/
    │   ├── SessionPaneWorkspace.tsx  # 单槽/双槽/最大化/抽屉/分段降级工作区 + PaneLauncherMenu 快速打开启动器（复合键隔离与拖拽调宽）
    │   ├── MarkdownPaneView.tsx      # Markdown 分栏视图（TOC、filePath 刷新、不可信外链图拦截、动态加载 Mermaid）
    │   ├── MermaidBlockView.tsx      # 独立懒加载 Mermaid v13 块（DOMParser SVG 白名单转 React 元素、串行队列与 LRU 缓存、双主题图表配色）
    │   ├── ImagePaneView.tsx         # 图片单图/画廊/滑块卷帘对比（纯色底切换与 Blob URL 即时回收）
    │   ├── DiffCodePaneView.tsx      # 多文件 Unified/Split Diff 与高亮代码视图（highlightLines 自动滚动，复用 shared Diff 引擎）
    │   └── StructuredPaneView.tsx    # JSON 树 / 可排序表格 / 分级筛选日志视图
    ├── router/
    │   ├── service.ts                # AgentRouterService（ctx.agentRouter + router.* RPC）
    │   ├── store.ts                  # RouterStore（routers / triggers / dispatches 持久化）
    │   ├── scope-guard.ts            # ScopeGuard（Realpath 工作区边界硬校验）
    │   ├── comm-bus.ts               # AgentCommBus（跨会话/跨路由防死锁通信总线）
    │   ├── hook-engine.ts            # RouterHookEngine（8 个 RouterHookPoint 与启停控制）
    │   ├── memory-distiller.ts       # 路由长期记忆蒸馏器与 4000ms 首轮注入屏障
    │   ├── router-tools.ts           # 38 项 router.* 智体工具注册
    │   ├── skill-registry.ts         # RouterSkillRegistry（渐进式技能热加载）
    │   ├── trigger-registry.ts       # TriggerProviderRegistry
    │   ├── skills/
    │   │   └── builtin-skills.ts     # 内置工具使用指引技能（BUILTIN_ROUTER_SKILLS）
    │   └── triggers/
    │       ├── git-local.ts          # 内置 git.local 触发器（含仓库状态时间线）
    │       └── github-repo.ts        # 内置 github.repo 触发器（CI Runs / 懒加载 Jobs）
    └── router-viewer/
        ├── RouterViewerPanel.tsx     # 三轨查看器主面板（Hook / Working Agent / Progress）
        ├── RouterConnectors.tsx      # SVG 动态贝塞尔连线
        ├── ProgressDetailBlocks.tsx  # L1 声明式进度详情块渲染
        ├── detail-renderer-registry.ts # L1/L2 自定义详情槽位解析与注册表
        └── keyboard-nav.ts           # 跨区/跨轨纯键盘上下左右导航状态机
```

---

## 三、LLM 能力层（`plugin-llm-router`）

`LlmRouterService`（提供 `ctx.llm`）基于 Vercel AI SDK（`ai` + `@ai-sdk/openai` / `@ai-sdk/anthropic` / `@ai-sdk/google` / `@ai-sdk/openai-compatible`）统一多厂商接入：

- **协议推断**：支持 `anthropic-messages`、`google-generative-ai`、`openai-responses`、`openai-completions` 与环境变量 API Key 回退（`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`MOONSHOT_API_KEY`、`ZHIPU_API_KEY`）。
- **核心能力**：流式对话与 Tool Calling（`chat` / `chatStream`）、推理强度归一化（`none | minimal | low | medium | high | xhigh | max`）、模型发现（`discoverModels` / `listProviderModels`）与厂商剩余额度查询（`queryProviderQuota`）。
- **RPC 命名空间**：`llm.*`（`listProviders`、`getActiveProvider`、`setActiveProvider`、`upsertProvider`、`deleteProvider`、`discoverModels`、`listProviderModels`、`queryProviderQuota` 等）。

---

## 四、统一桌面智体（`plugin-agent/*`）

### 1. 宿主服务与多运行时

`AgentService`（提供 `ctx.agent` 与 `agent.*` RPC）统一管理会话运行态、消息队列（`queue` / `reject` / `interrupt`）、分级审批（`allow-once` / `allow-session` / `deny`）、提问交互（`agent.respondQuestion`）与紧急停机清理：

- **Builtin 运行时**：直接消费 `ctx.llm` 执行 ReAct Tool Calling 循环。
- **会话懒加载与分页**：`agent.getSessionView` 支持按条目边界（turn / summary / error）尾窗切片返回最新 `limitEntries` 条，配合 `agent.getSessionOlderMessages` 在用户向上滚轮/滚动或点击「加载更多」时按需向前分页。
- **ACP 运行时（`acp-runtime.ts`）**：接入外部 ACP CLI 智能体（如 `opencode` / `agy` / `dsh`），提供跨平台命令转义（`quoteWinCmdArg`、`buildCrossPlatformSpawnSpec`）、客户端合成无审批模式 `ACP_SYNTHETIC_FULL_ACCESS_MODE_ID = 'full-access'`、`agy` 额度解析（`parseAgyUsageQuota`）与 OpenCode Go 额度查询/解析（`extractOpenCodeGoApiKey`、`parseOpenCodeGoUsageQuota`）。
- **额度重置倒计时**：`@superagent/shared` 提供 `computeQuotaResetCountdown` 与 `getQuotaCountdownTickMs`，在 `ContextWindowMeter`、`AgentSettingsPanel`（使用情况页签）及移动端 `HostsTab` 统一展示动态刷新倒计时。
- **输入框快捷键与工具按钮**：`AgentPanel` 支持 `Ctrl+N` 在当前工作区新建会话、`Ctrl+Shift+A` 按当前输入框选择快速新建 Agent 页签（校验逻辑位于 `session-switcher.ts`）；图片 / `@` / 音频按钮改用纯 token class 控制背景与悬停态。
- **Codex 运行时（`codex-runtime.ts`）**：提供 `CODEX_MODES` 与速率限制解析（`parseCodexRateLimitsQuota`）。
- **外部运行时桥接（`external-runtimes.ts`）**：统一工厂 `createExternalRuntimeBridge()`。

### 2. 双向 MCP 集成

- **`mcp-manager.ts`（`McpClientManager`）**：作为 MCP Client 连接外部 MCP Server，将远端工具动态注册至宿主工具表并提供健康检查与重载。
- **`loopback-mcp.ts`（`HostToolMcpBridge`）**：提供名为 `superagent-host` 的环回 HTTP MCP 服务，使外部 ACP 运行时能够回调宿主桌面/路由工具并关联会话身份。
- **`external-mcp-server.ts`（`ExternalMcpServer`）**：对外暴露 Streamable HTTP MCP Server，基于 Token 与权限预设（`requiredExternalMcpPermission`）按工具风险等级鉴权。

### 3. 内置工具与 AI 造挂件自愈管线

- **`tool-registry.ts`**：注册 32 项宿主工具，覆盖只读自省（`desktop.inspect`、`os.list_windows/list_displays/search_files/scan_apps`、`clipboard.read`、`widget.list/get_source`、`memory.recall`）、交互操控（`os.focus_window/launch_app/open_external/close_window/set_taskbar_mode`、`explorer.open`、`wm.*`、`deck.*`、`desktop.set_theme`）、挂件生命周期（`widget.create/modify/repair/remove`、`plugin.destroy`）、记忆与配置（`memory.remember/forget`、`config.patch`）。
- **`workspace-tools.ts`**：提供 `fs.read_file`、`fs.list_dir`、`shell.exec` 三项工作区工具。`AgentSessionStore` 自动维护内置默认工作区 `ws-default`（锚定 `userdata/workspace`，不可删除、不可改绑目录），路由 `router.session.create` / `create_group` 未指定 `workspaceId` 且作用域允许时默认落入该工作区。
- **`widget-pipeline.ts`（`WidgetPipelineEngine`）**：编排「`inspectHost` 自省 → LLM 生成 JSON `{ manifest, sourceTsx }` → `jitCompiler` 内存编译 → `1500ms` 隐藏试挂载（`TRIAL_TIMEOUT_MS = 1500`）→ 最多 `3` 轮错误回填自愈（`MAX_HEAL_ATTEMPTS = 3`）→ 落盘至 `userdata/dynamic-plugins/` 并热挂载」。

### 4. 多 Agent 会话组（`session-groups.ts`）

- 普通会话支持 `grp-...` 逻辑组聚合，多个不同运行时/模型的成员共享同一侧栏条目，单页签支持独立归档（`tabArchived`）与恢复，仅整组删除才物理移除全部成员。
- `buildSidebarSessionItems` 聚合状态优先级为 `waiting-approval > running > unread > idle`。
- `resolveAltDigitTabSwitch` 实现 `Alt + 1..9` 快捷切换（超 9 个页签时 `Alt + 9` 直达末项）。
- `AgentPanel` 与移动端在普通会话执行 `/new` 或 `/clear` 时均统一调用 `agent.replaceAgentTab`（桌面端经 `resolveClientSlashResetAction` 判定）：将当前页签原对话归档至页签栏「已归档页签」并在原槽位以空白对话原地重开（保留侧栏会话条目与兄弟页签），运行/排队/待审批/待回答态均拦截提示先手动停止；路由会话仍走 `router.executeCommand`（保留 `new` / `clear` 独立命令名以兼容 Hook 过滤）。`shouldAutoArchivePrevOnSlashNew` 仅保留作兼容导出（已 `@deprecated`）。

### 5. 会话动态分栏（`pane-store.ts`、`panes/*` · 纯用户主动触发）

- **移除 Agent 创建分栏能力**：已彻底删除 `pane-tools.ts`（`session.pane.open/update/close/list` 工具）、`sessionUi` 工具分组、`requiresUiSession` 标志以及 Builtin/ACP/Router 系统提示词中的分栏引导；所有动态分栏仅由用户在 UI 中主动打开。
- **用户触发入口**：
  - 聊天内容直达：`MarkdownMessage.tsx` 在不削弱 `isSafeMarkdownLinkUrl`、不输出 `href="file://"` 的前提下，经 `urlTransform` 将安全文件链接（`file:///...`、工作区相对路径、`#L10-L20` / `:10-20`）改写为 `sa-pane-file:` 并渲染 `<button data-chat-file-link="true">`，安全行内代码文件路径渲染为 `<code role="button" data-chat-file-code="true">`，代码块提供 `分栏` 按钮（`data-code-open-pane="true"`）；`ToolCallDetailsView.tsx` 对 `edit`/`write`/`read`/`search` 文件路径与 Diff 提供点击及 `分栏` 按钮（经 `ConversationStream.tsx` 透传）。
  - 常驻启动器：`AgentPanel.tsx` 顶栏在存在活跃会话时始终显示 `分栏` 按钮（`0` 栏时渲染 `data-session-pane-launcher="true"` 打开 `PaneLauncherMenu`，支持 `agent.suggestFiles` 搜文件、Git 工作区/暂存区 Diff、`agent.pickFiles`/`pickImages` 与恢复最近关闭）；`SessionPaneWorkspace.tsx` 页签条额外提供 `+` 按钮（`data-pane-tabbar-add="true"`）。
- **瘦身存储与销毁顺序**：数据落盘至 `userdata/agent/panes/<sessionId>/`（`manifest.json` + `items/<paneId>.json` + `assets/<assetId>.<ext>`），与主对话文件解耦；`session-store.ts` 提供串行锁 `updateSessionOpenPaneCount` 并于 `extractMeta` 保冷加载保真（不触碰 `AgentSessionViewCursor`）；含软保留栈（最多 `5` 条，计入 `64 MiB` 配额）、按含扩展名保留集 GC 孤儿资产与 `paneStore.deleteSessions(memberIds)` 联动销毁（标销毁 → 清 `48ms` timer → 队列尾 `fsp.rm`）。
- **安全与污点粘滞**：`ScopeGuard` 校验三白名单路径；图片魔数仅放行位图（拒 SVG）；Git Diff 无 shell `execFile` + `--no-ext-diff --no-textconv --` + Ref 正则；用户显式点击（`opts.userInitiated: true`）可打开受控工作区文件与刷新非污点分栏，但仍硬执行 `ScopeGuard` / 魔数 / 配额 / XSS 校验；`untrusted-trigger` 分栏单向污点粘滞，对落盘及 `restoreClosedPane` 全文剥离外链 `http(s)://` 图片（HTML 实体/平衡括号/引用块感知），不发内联 `appendDelta`，并由 `refreshSessionPane` 硬拒本地读（`UNTRUSTED_LOCAL_READ_FORBIDDEN`）；桌面 `MarkdownPaneView` 额外叠加 `urlTransform` 双保险。
- **11 项 Host RPC 与实时事件**：`agent.openSessionPane`、`agent.openSessionFilePane`（自动识别 markdown/image/code、生成确定性 `paneId`、目录拒绝、`ENOENT` 返回 `FILE_NOT_FOUND`）、`agent.listSessionPanes`、`getSessionPane`、`readPaneAsset`（支持 `maxEdgePx` 与 `HostRuntimeDeps.resizeImageForRemote` DI）、`closeSessionPane`、`closeAllSessionPanes`、`restoreSessionPane`、`reorderSessionPanes`、`refreshSessionPane`（支持 Markdown `filePath` 刷新）、`setSessionPanePinned`；实时增量经独立事件 `agent:pane-event`（`48ms` 合并节流）推送，`emergencyStopAndCleanup()` 清理定时器，`AgentPanel` 监听 `host:rebooted` 重拉。
- **分包与 UI 隔离**：通用 `MarkdownMessage.tsx` 不静态引入 `mermaid`；`MermaidBlockView.tsx`（Mermaid v13 纯 SVG + `DOMParser` 白名单递归映射 React 元素，动态读 `--desk-*` / `THEME_PRESETS` 覆盖流程图与 `pie`/`xychart-beta` 等数据图表，含串行渲染队列与有界 LRU SVG 缓存）由 `ConversationStream.tsx`（Agent 输出内联渲染，含 `mmd` 别名、流式未闭合降级与「分栏」打开为 Markdown 分栏）和 `MarkdownPaneView.tsx` 共同通过 `React.lazy()` 懒加载，确保其余 8 类非聊天 `WindowRole`（含 `agent-settings`、`tray-popup`）与 `mobile-app` 零引入。`SessionPaneWorkspace` 状态按 `${sessionId}\0${paneId}` 复合键隔离同名 `paneId`，`DiffCodePaneView` 支持 `highlightLines` 自动滚动定位，支持窄窗 3 档降级、`Ctrl+\` 输入法兼容、`Ctrl+Shift+M` 最大化、`Esc` 分层退出及全关恢复入口。

### 6. 独立设置窗口（`AgentSettingsPanel.tsx` + `../settings-ui.tsx`）

- **页签与导航**：8 个页签（外观 / 模型提供商 / 智能体 / 审批与 MCP / 使用情况 / 窗口与翻页 / 语音输入 / 移动端连接）。左侧 `role="tablist"`（纵向）支持方向键 / Home / End 切换，右侧 `role="tabpanel"` 关联；切换页签回到顶部；未带 `?tab=` 时按 `localStorage`（`sa.agent.settings.lastTab`）恢复上次页签；进入「审批与 MCP」「使用情况」时按需刷新。
- **共用交互原语**（`packages/builtin-plugins/src/settings-ui.tsx`）：`ConfirmDialog` / `useConfirmDialog`（二次确认；危险操作默认焦点落在「取消」，确认期间禁用防连点）、`SettingsNoticeBar` / `useSettingsNotice`（就近状态条，成功 3s 自动消失、失败常驻，`role="status" | "alert"`）、`useModalFocus`（弹窗焦点陷阱、Esc 在 capture 阶段拦截、关闭后焦点还原）、`handleRadioGroupKeyDown`、`useDebouncedCallback`。语音与移动端两个页签共用同一套原语。
- **Esc 分层与草稿保护**：确认弹窗 → 提供商弹窗 → 内联草稿（路由 / 子智能体 / 触发器）→ 关闭窗口；有未保存草稿时关窗先二次确认，`beforeunload` 兜底系统关闭路径；打开另一个编辑目标或切换弹窗模式前先确认放弃当前草稿；触发器草稿锁定创建时所属的路由。
- **就地展开编辑**：子智能体与路由列表的「编辑」在**当前项卡片内**展开表单（按钮变「收起」，再点或按 Esc 收起；展开时路由卡片不再充当 `role="button"`，避免表单控件嵌在按钮里），保存 / 删除成功后自动收起；「新建」表单仍在列表下方。
- **写配置的一致性**：`agent.updateConfig` 统一经 `queueAgentConfigUpdate` 串行化，patch 在队列内基于最新配置计算（消除快速连点的丢失更新），失败回读宿主配置；文本输入改为「草稿 + 失焦 / 回车提交」（按工具名禁用、外部 MCP 监听地址 / 端口、日 / 月配额），滑块防抖提交（字号、Deck、VAD）；`refreshMeta`、用量与额度刷新、模型发现、路由与技能列表均带请求序号守卫，只采纳最后一次请求；保存 / 删除 / 开关 / 测试等操作都有进行中状态与就近的成功 / 失败反馈，失败不再静默或假成功。
- **破坏性操作二次确认**：删除提供商 / ACP / 路由 / 子智能体 / 触发器、撤销 MCP 令牌、重置用量统计、关闭全部工具 / 外部 MCP / 强制鉴权、关闭当前生效的提供商、新建时覆盖同 ID 配置。
- **无障碍**：分段控件统一 `role="radiogroup"` + `role="radio"` + `aria-checked` + 方向键导航；弹窗 `role="dialog"` + `aria-modal` + 背景 `inert`；表单控件补可访问名称；路由卡片可键盘聚焦。

---

## 五、多路由编排层（`plugin-agent/router/*`）

`AgentRouterService`（提供 `ctx.agentRouter` 与 `router.*` RPC）叠加在 `ctx.agent` 之上，使多个路由 Agent 按隔离作用域协作。默认工具策略（`DEFAULT_ROUTER_TOOL_POLICY` / `DEFAULT_SEARCH_ROUTER_TOOL_POLICY`）对内置默认路由与新建自定义路由统一放行 `['router.*', 'widget.*', 'plugin.*']`（`includeDesktopTools: true`、`includePluginTools: true`、`includeMcpTools: false`），默认解锁插件/挂件相关指引技能（`guide-plugin-development`、`guide-widgets-memory`，以及在安装含 `agentTools` 插件时自动解锁 `guide-mcp-plugins`），其余桌面/窗口/文件系统/Shell 与外部 MCP 工具保持默认关闭。

| 模块 | 职责与关键机制 |
| :--- | :--- |
| `service.ts` / `store.ts` | 管理路由配置（含默认搜索路由 `router-search-default` 与两级子路由 `parentRouterId` / 软归档 `archived` / `statusBrief`）、触发器实例与跨会话派发记录持久化；统一通过 `isRouterEffectivelyEnabled` / `assertRouterOperational` 守卫全部 12 处入口，并支持 `stopSessionRuntime` / `archivingRouterIds` 6 步软归档与 `restoreSubrouter` 收敛恢复。 |
| `scope-guard.ts`（`ScopeGuard`） | 基于 `realpath` 进行工作区根目录与路径包含硬校验（`isPathWithinBase`），并在全部 5 处方法与 `isUngroupedAllowed` 对子路由实时叠加父路由作用域交集。 |
| `comm-bus.ts`（`AgentCommBus`） | 跨会话/跨路由通信总线，支持 `ask` / `send` / `broadcast`（可展开 `groupId`）/ `wait`（最高超时 `295_000ms`）/ `read_mailbox` / `delegate_router`（父→子自动放行）与子→父专属 `report` / `ask-parent`，内置 `visitedRouterIds` 防环与动态 `maxDelegationDepth` 上限。 |
| `hook-engine.ts`（`RouterHookEngine`） | 统一执行 **8 个 `RouterHookPoint`**（`router:before-trigger`、`router:before-route`、`router:before-dispatch`、`router:after-dispatch`、`router:after-run`、`router:on-error`、`router:before-command`、`router:after-command`），并导出 `renderUntrustedMailboxPrompt` / `renderUntrustedDelegationPrompt` 随机 Nonce 围栏。 |
| `memory-distiller.ts` | 在 `/new`、`/clear` 或侧栏新建路由会话时后台异步蒸馏路由长期记忆（LLM 超时 `15_000ms`，转录上限 `12_000` 字符，摘要上限 `2_000` 字符），新会话首轮发送前经 `4_000ms` 就绪屏障（`DISTILL_BARRIER_TIMEOUT_MS`）自动注入最新记忆。 |
| `skill-registry.ts` + `skills/builtin-skills.ts` | 渐进式技能系统，合并内置 8 项 `BUILTIN_ROUTER_SKILLS`（`guide-router-workspace`、`guide-router-comm`、`guide-router-triggers`、`guide-plugin-development`、`guide-relay-deploy`、`guide-desktop-windows`、`guide-widgets-memory`、`guide-mcp-plugins`）与 `userdata/agent/skills/` 自定义 `SKILL.md` 热加载（单文件上限 `64 KiB`、常驻上限 `8000` 字符）；对子路由同步按 `parentToolPolicy` 交集过滤。 |
| `trigger-registry.ts` + `triggers/*` | 管理内置 `git.local`（`git-local.ts`）与 `github.repo`（`github-repo.ts`）触发器，并对接 `SandboxHostService` 支持沙箱插件通过 `router.emitTrigger` / `reportTriggerProgress` / `onTriggerCommand` 双向接入。 |
| `router-tools.ts` | 注册 48 项 `router.*` 工具：`router.workspace.*`（5）、`router.subagent.list`、`router.runtime.list`、`router.session.*`（12，含 `create_group`/`add_agent`/`list_agents`/`archive_agent`/`restore_agent`/`relay`）、`router.comm.*`（6）、`router.trigger.*`（7）、`router.approval.list`、`router.notify.*`（3）、`router.skill.*`（2）、`router.subrouter.*`（7：`create`/`list`/`inspect`/`update`/`toggle`/`archive`/`restore`）、`router.parent.*`（2：`report`/`ask`）与 `router.status.set`（1）。 |
| `router-tree.ts` | 零 DOM / 零 `node:*` 纯逻辑模块（桌面、移动端与单测共用），提供 `buildRouterTree`、`getSubrouterAlertTone` 与 5 级优先 `formatRouterBriefLine`。 |

---

## 六、路由查看器（`plugin-agent/router-viewer/*`）

对应智能优先模式中的 `DeckPhase: 'router-viewer'`：

- **`RouterViewerPanel.tsx`**：展示右侧两级路由队列（顶层 `rounded-lg p-3` 默认折叠 + `[N 子]` 告警点 + 单行简要情况行，展开子路由 `rounded-md` 树形引导线与「已归档子路由 (N)」折叠分组）与左侧三轨视图（`Hook` · `Working Agent` 含「受控子路由」摘要条 · `Progress`），顶栏支持 `父路由 › 子路由` 面包屑，`o` 键异步调 `router.ensureSession`。运行态统一 `--desk-info`。
- **`RouterConnectors.tsx`**：绘制路由节点与三轨条目的动态 SVG 贝塞尔连线，支持 `layoutVersion` 显式重算展开/收起后的路径。
- **`keyboard-nav.ts`**：纯状态机驱动 `routers` 与 `lanes` 两区导航，支持 `archived-group:<parentId>` 伪节点、`Space`/`Enter` 展开收起、折叠父节点自动回落 `selectedRouterId` 以及轨道 ② `child-router` 游标（`select-router` effect）。
- **`detail-renderer-registry.ts` & `ProgressDetailBlocks.tsx`**：支持 **L1** 声明式 `TriggerDetailBlock` 与 **L2** `IframeSlot` 插件自定义详情槽位（`resolveProgressCustomViewSpec`）。

聊天左侧栏 **`WorkspaceSidebar.tsx`**（配合 `AgentPanel.tsx` 消费轻量 `router.getStatus()` + `300ms` 防抖 `router:status`）与 **`SessionSwitcherModal.tsx`** 同步支持两级路由树展开持久化、底部 `已归档` 去重、已归档子路由只读横幅与空历史占位卡。

---

## 七、相关设计文档与测试

- [`../07-智体Agent架构.md`](../07-智体Agent架构.md)
- [`../11-路由Agent与触发器架构.md`](../11-路由Agent与触发器架构.md)
- [`../12-路由Agent查看器与进度扩展架构.md`](../12-路由Agent查看器与进度扩展架构.md)
- [`../13-指令Hook与总控路由长期记忆策略.md`](../13-指令Hook与总控路由长期记忆策略.md)
- [`../14-路由Agent技能系统与工具使用指引.md`](../14-路由Agent技能系统与工具使用指引.md)
- [`../16-会话多Agent页签与路由协同管理.md`](../16-会话多Agent页签与路由协同管理.md)
- [`../20-聊天界面Agent动态分栏展示方案.md`](../20-聊天界面Agent动态分栏展示方案.md)
- [`../22-子路由编排与层级通信方案.md`](../22-子路由编排与层级通信方案.md)
- [`../../tests/phase9-agent.test.ts`](../../tests/phase9-agent.test.ts)
- [`../../tests/phase35-subrouters.test.ts`](../../tests/phase35-subrouters.test.ts)
- [`../../tests/phase33-session-dynamic-panes.test.ts`](../../tests/phase33-session-dynamic-panes.test.ts)
- [`../../tests/phase13-agent-router.test.ts`](../../tests/phase13-agent-router.test.ts)
- [`../../tests/phase16-router-viewer.test.ts`](../../tests/phase16-router-viewer.test.ts)
- [`../../tests/phase17-dsh-acp.test.ts`](../../tests/phase17-dsh-acp.test.ts)
- [`../../tests/phase19-command-hook-router-memory.test.ts`](../../tests/phase19-command-hook-router-memory.test.ts)
- [`../../tests/phase31-session-multi-agent-tabs.test.ts`](../../tests/phase31-session-multi-agent-tabs.test.ts)
- [`../../tests/router-skills.test.ts`](../../tests/router-skills.test.ts)
