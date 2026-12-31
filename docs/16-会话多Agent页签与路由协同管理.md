# 16. 会话多 Agent 页签与路由协同管理

> 返回总览：[`设计方案.md`](./设计方案.md) ｜ 上游依赖：[`07-智体Agent架构.md`](./07-智体Agent架构.md)、[`08-智能优先模式.md`](./08-智能优先模式.md)、[`11-路由Agent与触发器架构.md`](./11-路由Agent与触发器架构.md)、[`12-路由Agent查看器与进度扩展架构.md`](./12-路由Agent查看器与进度扩展架构.md)、[`14-路由Agent技能系统与工具使用指引.md`](./14-路由Agent技能系统与工具使用指引.md)、[`15-路由通知中心与顶部下拉通知窗.md`](./15-路由通知中心与顶部下拉通知窗.md)

## 一、 架构目标与已确认决策

本方案为普通会话引入**多 Agent 页签机制**：单个会话可挂载多个不同模型、运行时或子智能体角色，以横向页签隔离各自对话上下文、运行态与用量，并支持 `Alt + 1..9` 极速切换与**路由 Agent 组级/页签级管理接口**。

### 已确认的核心决策

| 编号 | 决策项 | 已确认方案 | 说明 |
| :--- | :--- | :--- | :--- |
| **1** | **页签栏显隐** | **始终显示页签栏** | 所有普通会话（`sessionKind !== 'router'`）在聊天顶栏下方始终渲染一行紧凑 Agent 页签栏（单页签时同样显示当前页签、`+ 添加 Agent` 按钮与已归档页签入口）；路由自身会话（`sessionKind === 'router'`）不显示页签栏，且严禁添加多 Agent 页签（`ROUTER_SESSION_FORBIDDEN`） |
| **2** | **关闭与删除边界** | **关闭页签为归档，会话才能物理删除** | 关闭单个 Agent 页签统一执行**页签级归档**（`tabArchived: true`）：保留对话历史、不混入侧栏「已归档会话」区、可随时从页签栏「已归档页签」下拉恢复，同时释放对应 ACP/Codex 会话连接、队列与临时权限；组内仅剩最后 1 个活跃页签时禁止关闭（`LAST_ACTIVE_TAB_FORBIDDEN`）。只有对**整个会话（整组）**执行删除（侧栏删除或 `router.session.delete` 经 `dangerous` 人工审批）才物理删除组内全部活跃与已归档页签文件 |
| **3** | **`Alt + 数字` 切换与容量上限** | **`Alt + 1..8` 直达，`Alt + 9` 末项兜底** | 沿用 Chrome / VS Code 习惯：`Alt + 1..8` 切换到第 1..8 个活跃页签；`Alt + 9` 在活跃页签数 `<= 9` 时切第 9 个、超过 9 个时直达**最后一个活跃页签**。单会话活跃页签上限 `MAX_ACTIVE_AGENTS_PER_SESSION = 12`，含已归档页签总上限 `MAX_TOTAL_AGENTS_PER_SESSION = 36` |

### 现状盘点与选型根因

在现有代码库中，所有运行时、用量与编排状态均以 **`sessionId` 为一等主键**：

- **执行与队列**：[`host.ts`](../packages/builtin-plugins/src/plugin-agent/host.ts) 中的 `activeRunBySession`、`sessionQueues`、`sessionAllowedMutateTools`；
- **外部运行时会话**：[`acp-runtime.ts`](../packages/builtin-plugins/src/plugin-agent/acp-runtime.ts) 的 `sessionMap`、[`codex-runtime.ts`](../packages/builtin-plugins/src/plugin-agent/codex-runtime.ts) 的 `threadMap`、`loopback-mcp.ts` 的会话绑定；
- **用量与事件**：[`usage-store.ts`](../packages/builtin-plugins/src/plugin-agent/usage-store.ts) 的 `getSessionUsage(sessionId)`、`AgentEvent.sessionId`、`AgentApprovalRequest.sessionId`；
- **路由与隔离**：[`comm-bus.ts`](../packages/builtin-plugins/src/plugin-agent/router/comm-bus.ts) 的 `ask / send / broadcast`、[`scope-guard.ts`](../packages/builtin-plugins/src/plugin-agent/router/scope-guard.ts) 及通知跳转 `focus-session`。

若将多 Agent 强行塞进单个 `AgentSessionDetail.tabs[]` 数组，需把上述全部模块改为 `(sessionId, tabId)` 复合键，还会引发多 Agent 并发流式写入同一 JSON 文件的写锁竞争。因此本方案采用 **「逻辑会话组（`groupId: grp-...`）+ 独立可寻址成员 `AgentSessionDetail`」** 架构：每个 Agent 页签仍是一个独立 `sessionId` 文件，天然支持并发流式、独立外部连接与既有路由直连，旧单 Agent 会话零数据迁移。

---

## 二、 总体架构、共享/隔离边界与生命周期

```mermaid
flowchart TB
    WS["Workspace (workspaceId / rootPath)"] --> GRP["逻辑会话组 groupId (grp-xxx)\n侧栏折叠为 1 条，共享组标题/置顶/归档/工作区"]
    GRP --> T1["活跃页签 1 (Alt+1)\nses-a · Codex · 编码\n独立 messages / threadMap / 队列 / 用量"]
    GRP --> T2["活跃页签 2 (Alt+2)\nses-b · agy · 审查\n独立 messages / sessionMap / 队列 / 用量"]
    GRP --> T3["活跃页签 3 (Alt+3)\nses-c · DeepSeek · 架构\n独立 messages / builtin / 队列 / 用量"]
    GRP --> TA["已归档页签 (tabArchived=true)\nses-d · 历史保留，可恢复\n已释放连接/队列/临时权限"]
    RT["Router Agent (router-tools + CommBus)"] -->|"组级管理: create_group / add_agent / list_agents / archive_agent / restore_agent / relay"| GRP
    RT -->|"成员直连: ask / send / broadcast(groupId) / inspect / cancel"| T1
    RT --> T2
    RT --> T3
```

### 2.1 共享边界与隔离边界

| 维度 | 会话组级（共享） | Agent 页签级（独立） |
| :--- | :--- | :--- |
| **侧栏呈现与元信息** | 侧栏折叠为 1 行；共享 `groupTitle`、`workspaceId`、`pinned`、`archived`、`archivedAt`、`tags` | 独立 `tabOrder`（仅活跃页签占 `0..N-1`，决定横向排序与 `Alt+1..9` 序号）、`tabLabel`（可重命名）、`tabArchived`、`tabArchivedAt` |
| **归档语义（关键区分）** | **会话级归档（`archived: true`）**：整组从侧栏主列表移入「已归档会话」区；保留组内原有活跃与已归档页签分布 | **页签级归档（`tabArchived: true`）**：仅隐藏该页签并释放运行时连接，保留在当前会话组的「已归档页签」下拉中，**不混入**侧栏「已归档会话」区 |
| **工作目录与 `@` 补全** | 共享同一 `workspaceId` 与 `rootPath` | 未绑定工作区时各自按所绑 ACP 运行时的 `cwd` 兜底 |
| **对话与上下文窗口** | 不做隐式全量消息合并，防止上下文污染与 Token 暴涨 | 独立 `messages[]`、压缩检查点、`SessionUsageSummary` 与输入草稿（复用 `draftTextBySessionRef`） |
| **模型、角色与权限模式** | — | 独立 `runtimeId`、`providerKind`、`providerId`、`modelId`、`reasoningEffort`、`modeId`、`subagentId`、`subagentName` |
| **运行态与审批** | 侧栏聚合最高优先级状态：`待审批 > 运行中 > 未读 > 空闲` | 各页签独立运行/排队/中止、独立审批卡片、提问表单与状态角标 |
| **物理删除权限** | 侧栏删除会话或 `router.session.delete`（`dangerous` 人工审批）一次性物理删除整组全部成员（含已归档页签） | **无单页签物理删除接口**；关闭页签一律走页签级归档 |
| **路由自身会话隔离** | **禁止**对 `sessionKind === 'router'` 建组或添加页签（维护记忆蒸馏、指令 Hook 与 `ScopeGuard` 单例边界） | 仅普通会话支持页签管理 |

### 2.2 状态流转

```mermaid
stateDiagram-v2
    [*] --> SingleSession: "创建普通会话 (groupId 未设置，页签栏仍显示 1 个页签)"
    SingleSession --> MultiGroup: "添加第 2 个 Agent (懒升级生成 grp-xxx，回填 tabOrder 0/1)"
    MultiGroup --> MultiGroup: "继续添加/重排/切换页签 (活跃 <= 12)"
    MultiGroup --> TabArchived: "关闭非最后活跃页签 (tabArchived=true，释放连接)"
    TabArchived --> MultiGroup: "恢复已归档页签 (活跃 <= 12，追加至末尾)"
    SingleSession --> GroupArchived: "侧栏归档整会话 (archived=true)"
    MultiGroup --> GroupArchived: "侧栏归档整会话 (整组 archived=true)"
    GroupArchived --> SingleSession: "恢复单会话"
    GroupArchived --> MultiGroup: "恢复整组 (保持原活跃/归档页签分布)"
    SingleSession --> Deleted: "整会话物理删除 (需确认 / dangerous 审批)"
    MultiGroup --> Deleted: "整组物理删除 (连带清理全部活跃与已归档页签)"
    GroupArchived --> Deleted: "整组物理删除"
```

> 说明：`groupId` 使用独立前缀 `grp-...` 而非复用首个页签的 `ses-...`，确保即便首个页签后续被归档，组标识与引用依然稳定。

---

## 三、 共享数据模型与原子持久化契约

### 3.1 `packages/shared/src/agent.ts` 扩展

在 [`packages/shared/src/agent.ts`](../packages/shared/src/agent.ts) 中新增常量、增量扩展 `AgentSessionMeta`（`AgentSessionDetail` 自动继承）并导出聚合视图类型与配套 Zod Schema：

```ts
export const MAX_ACTIVE_AGENTS_PER_SESSION = 12
export const MAX_TOTAL_AGENTS_PER_SESSION = 36

export interface AgentSessionMessageSeedMeta {
  fromSessionId: string
  trustLevel?: 'trusted-user' | 'untrusted-trigger'
  syncedToExternal?: boolean
}

export interface AgentSessionMessage {
  // ...既有字段保持不变...
  /** 仅初始种子检查点消息携带（kind: 'summary'），标记来源与外部运行时同步状态 */
  seedMeta?: AgentSessionMessageSeedMeta
}

export interface AgentSessionMeta {
  // ...既有字段保持不变...
  /** 多 Agent 会话组 ID（形如 `grp-...`）；尚未添加过第 2 个 Agent 的单会话可为 undefined */
  groupId?: string
  /** 会话组统一标题（侧栏与顶栏展示，同步至组内所有成员） */
  groupTitle?: string
  /** 活跃页签排序序号（0-based，连续紧缩；决定横向顺序与 Alt+1..9 映射） */
  tabOrder?: number
  /** 页签显示名（未显式设置时按 subagentName / 模型短名派生） */
  tabLabel?: string
  /** 页签级归档标记（关闭单页签置为 true；与整会话 archived 严格区分） */
  tabArchived?: boolean
  /** 页签归档时间戳 */
  tabArchivedAt?: number
}

/** 供前端侧栏、页签栏、Ctrl+Tab 切换器及路由工具复用的只读聚合视图 */
export interface AgentSessionGroupSummary {
  groupId: string
  title: string
  workspaceId?: string
  pinned: boolean
  archived: boolean
  archivedAt?: number
  updatedAt: number
  /** 按 tabOrder 升序排列的活跃页签 */
  activeTabs: AgentSessionMeta[]
  /** 按 tabArchivedAt 降序排列的已归档页签 */
  archivedTabs: AgentSessionMeta[]
}
```

配套 Zod Schema（同文件导出，供宿主 RPC 与路由工具共用校验）：

- `SessionTabLabelSchema`（1~32 字，trim 后非空）
- `SessionGroupAgentSpecSchema`（路由侧必填 `subagentId`；用户侧支持 `subagentId` 或显式 `{ runtimeId, providerKind, providerId, modelId, reasoningEffort?, modeId? }`，以及可选 `tabLabel`、`seedFromSessionId`）
- `CreateSessionGroupInputSchema`（`agents` 长度 `1..12`）

**种子上下文持久化形态**：通过 `seedFromSessionId` 带入的近期摘要统一持久化为新成员 `detail.messages` 的首条 `role: 'system'`、`kind: 'summary'` 检查点消息，并附带 `seedMeta: { fromSessionId, trustLevel?, syncedToExternal: false }`（若来源轮次含 `untrusted-trigger` 污点则一并固化）。**强制校验 `seedFromSessionId` 必须与目标页签属于同一 `groupId`（或正是正在懒升级的单会话本身）**，跨组/跨工作区种子请求一律拒绝并返回 `OUT_OF_SCOPE`。

### 3.2 `AgentSessionStore` 6 条原子不变量

在 [`session-store.ts`](../packages/builtin-plugins/src/plugin-agent/session-store.ts) 中，所有组级与页签级变更均经现有串行写队列 `this.enqueue(...)` 执行，严格维护以下不变量：

1. **整组元数据一致性与首条消息自动命名**：
   - 同一 `groupId` 下全部成员（含 `tabArchived: true` 成员）的 `workspaceId`、`pinned`、`archived`、`archivedAt`、`groupTitle` 始终一致；任一整组写操作在单次队列事务内原子级联全部成员文件并统一刷新 `sessions/index.json`。
   - **默认占位标题自动升级规则**（在 `appendMessage` 事务内执行）：定义默认占位标题集合 `{'', '新对话', 'New Chat'}`。对于多 Agent 组成员（`detail.groupId` 存在），当收到 `entry.role === 'user'` 且 `entry.content.trim().length > 0` 时，**当且仅当该组当前 `groupTitle` 仍为默认占位值**，原子将 `makeTitleFromPrompt(entry.content)` 级联写入全组成员的 `groupTitle`（以及仍为默认值的 `title`）；**一旦 `groupTitle` 已非默认占位值（自动生成或人工/路由重命名），后续新增页签发首条消息绝不再覆盖 `groupTitle`**。
2. **单会话懒升级与 `parentRouterId` 继承**：
   - 对 `groupId === undefined` 的普通会话 `S1` 首次执行 `addAgentToSession` 时，单事务生成 `groupId = grp-...`，回填 `S1`（`groupTitle = S1.title`、`tabOrder = 0`、`tabLabel`），再创建新成员 `S2`（`tabOrder = 1`）。
   - 若目标组内已有成员绑定了 `parentRouterId`，新增页签（**无论由路由工具还是用户在 UI 点 `+` 触发**）自动继承该 `parentRouterId`，确保同组新页签同样具备 `session.report_to_router` 回报能力。
3. **活跃序号连续紧缩**：归档、恢复或拖拽重排页签后，立即将组内所有 `!tabArchived` 成员的 `tabOrder` 重排为连续整数 `0, 1, ..., N-1`，并清除 `tabArchived` 成员上的 `tabOrder`，保证 `Alt + 1..9` 映射永无空洞。
4. **末页签保护与容量硬上限**：
   - 归档某成员后若将导致组内活跃页签数为 `0`，拒绝并返回 `LAST_ACTIVE_TAB_FORBIDDEN`；
   - 新增或恢复页签时校验活跃数 `<= MAX_ACTIVE_AGENTS_PER_SESSION (12)`（超限返回 `MAX_ACTIVE_TABS_REACHED`）以及总成员数 `<= MAX_TOTAL_AGENTS_PER_SESSION (36)`（超限返回 `MAX_TOTAL_TABS_REACHED`）。
5. **种子同组边界**：`addAgentToSession` / `createSessionGroup` 写入 `seedMeta` 前在事务内确认 `seedFromSessionId` 隶属同一会话组（或待升级单会话），杜绝跨工作区越界读取历史。
6. **仅整会话级物理删除**：`deleteSessionGroup(targetId)` 一次性删除组内全部活跃与已归档成员文件及 `index.json` 条目；既有 `deleteSession(sessionId)` 传入普通组成员时默认视为删除所属整会话（若需仅隐藏单页签必须调用 `archiveAgentTab`），杜绝半残组或幽灵归档页签。

---

## 四、 宿主服务（`AgentService`）与 Gateway RPC / 事件契约

### 4.1 新增 Gateway RPC

在 [`packages/builtin-plugins/src/plugin-agent/host.ts`](../packages/builtin-plugins/src/plugin-agent/host.ts) 中暴露：

| RPC 方法 | 参数 | 返回 | 职责与副作用 |
| :--- | :--- | :--- | :--- |
| `agent.addAgentToSession` | `(targetId, opts)` | `{ ok, groupId, session, tabs }` | `targetId` 可为任意成员 `sessionId` 或 `groupId`；懒升级单会话、继承 `parentRouterId`、创建新页签（支持可选 `insertAtOrder`）；若传 `seedFromSessionId` 则校验同组归属并将近期摘要写入首条 `kind: 'summary'`（含 `seedMeta`） |
| `agent.createSessionGroup` | `({ title?, workspaceId?, tags?, agents })` | `{ ok, groupId, group }` | 原子创建多 Agent 会话组（支持 1..12 个初始 Agent） |
| `agent.updateSessionTab` | `(sessionId, { tabLabel })` | `AgentSessionMeta \| null` | 重命名单个页签标签（仅作用于该页签） |
| `agent.reorderSessionTabs` | `(groupId, orderedSessionIds)` | `AgentSessionMeta[]` | 校验集合完全匹配活跃页签后重排 `tabOrder` 为 `0..N-1` |
| `agent.replaceAgentTab` | `(sessionId, opts?: { forceCancel?: boolean })` | `{ ok, session?, archivedSession?, errorCode?, error? }` | 供普通会话 `/clear` 与 `/new` 统一使用：在原 `tabOrder` 插入同配置空白替换页签，并将旧页签归档至「已归档页签」（不触动兄弟页签；已归档会话/页签返回 `AGENT_TAB_ARCHIVED`，运行/排队/待审批/待回答默认返回 `AGENT_TAB_BUSY`） |
| `agent.archiveAgentTab` | `(sessionId, opts?: { forceCancel?: boolean })` | `{ ok, archivedSession?, nextActiveSessionId?, errorCode?, error? }` | 校验非路由会话、非最后活跃页签；运行中默认返回 `AGENT_TAB_BUSY`（`forceCancel: true` 时先走 `teardownSessionRuntime` 回收队列/审批/提问/活跃运行与外部连接）；清除 `unread`、标记 `tabArchived: true` 并紧缩活跃序号 |
| `agent.restoreAgentTab` | `(sessionId)` | `{ ok, session?, errorCode?, error? }` | 校验活跃上限 `<= 12`，清除 `tabArchived` 与 `tabArchivedAt` 并追加到活跃页签末尾 |
| `agent.setFocusedSession` | `(sessionId: string \| null)` | `boolean` | 前端在切换页签、窗口失焦或卸载时同步当前正在查看的 `sessionId`，供宿主判断后台 `run-done` 是否自动置 `unread: true` |
| `agent.markSessionRead` | `(sessionId)` | `AgentSessionMeta \| null` | 清零指定页签 `unread`（等价于 `setSessionUnread(sessionId, false)`，并广播 `agent:sessions-updated`） |
| `agent.renameSessionGroup` | `(targetId, title)` | `AgentSessionGroupSummary \| null` | 原子更新整组 `groupTitle`（及单会话兼容时的 `title`） |
| `agent.pinSessionGroup` | `(targetId, pinned)` | `AgentSessionGroupSummary \| null` | 整组置顶 / 取消置顶 |
| `agent.moveSessionGroupToWorkspace` | `(targetId, workspaceId \| null)` | `AgentSessionGroupSummary \| null` | 整组迁移工作区 |
| `agent.archiveSessionGroup` | `(targetId, archived)` | `AgentSessionGroupSummary \| null` | 整组会话级归档 / 恢复（保留各成员既有 `tabArchived` 状态） |
| `agent.deleteSessionGroup` | `(targetId)` | `{ ok, deletedSessionIds }` | 对组内全部活跃与已归档成员逐一执行 `teardownSessionRuntime` 后，一次性物理删除全部成员文件 |

### 4.2 既有单会话 RPC 向后兼容策略

| 既有 RPC | 传入单会话（无 `groupId`） | 传入多 Agent 组成员 `sessionId` |
| :--- | :--- | :--- |
| `agent.renameSession` | 更新 `title` | 等价调用 `renameSessionGroup`（防止同组成员标题撕裂） |
| `agent.pinSession` | 更新 `pinned` | 等价调用 `pinSessionGroup` |
| `agent.moveSessionToWorkspace` | 更新 `workspaceId` | 等价调用 `moveSessionGroupToWorkspace` |
| `agent.archiveSession` | 更新 `archived` | 等价调用 `archiveSessionGroup`（单页签关闭请用 `agent.archiveAgentTab`） |
| `agent.deleteSession` | 物理删除该会话 | 等价调用 `deleteSessionGroup`（物理删除整组含已归档页签） |

### 4.3 广播事件与 `unread` 自动闭环

- **`agent:sessions-updated`**：载荷为 `{ reason: 'created' | 'updated' | 'tab-added' | 'tab-archived' | 'tab-restored' | 'tab-reordered' | 'tab-replaced' | 'unread-changed' | 'group-archived' | 'group-deleted'; groupId?: string; sessionId?: string; ts: number }`。
- 前端 [`AgentPanel.tsx`](../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx) 收到后刷新会话列表与当前组页签，确保路由在后台添加/归档/重排页签时 UI 实时同步，且**不抢夺用户当前正在阅读或输入的页签焦点**（仅当用户当前停留页签被外部归档或整组删除时平滑回退到相邻活跃页签或下一会话）。
- **`unread` 自动置位与清零闭环**：
  - **自动置位**：宿主维护当前聚焦页签 `focusedSessionId`（由前端通过 `agent.setFocusedSession` 在切换、失焦、卸载时同步）；普通会话在 `run-done` 落盘完成且 `focusedSessionId !== run.sessionId` 时，自动调用 `sessionStore.markSessionUnread(run.sessionId, true)` 并广播 `agent:sessions-updated`（`reason: 'unread-changed'`）；
  - **自动清零**：用户切入该页签（`loadSession` 且面板 `active && !exiting`）时调用 `agent.markSessionRead(sessionId)`，执行 `archiveAgentTab` 归档页签时亦同步清除 `unread`。

### 4.4 种子上下文与外部 ACP / Codex 首轮注入

现状根因：内置 LLM 经 `prepareModelContext` 读取全部 `detail.messages`（天然包含 `kind: 'summary'`），但 [`host.ts`](../packages/builtin-plugins/src/plugin-agent/host.ts) 的 `runExternalAdapter` 当前仅在 `if (hasWorkerReportTool)`（路由受管会话）下构造 `resumeContextSummary`，且 [`acp-runtime.ts`](../packages/builtin-plugins/src/plugin-agent/acp-runtime.ts) 与 [`codex-runtime.ts`](../packages/builtin-plugins/src/plugin-agent/codex-runtime.ts) 仅在 `reopenedForTools` 为真时才拼接 `<previous_session_context>`——普通用户在 UI 点 `+` 选 Codex / agy 并勾选「带入当前页签近期摘要」时会被静默丢弃。

改造约定（3 处协同）：

1. **[`host.ts`](../packages/builtin-plugins/src/plugin-agent/host.ts)（`runExternalAdapter`）**：取消种子场景对 `hasWorkerReportTool` 的门槛。只要检测到会话包含 `seedMeta && !seedMeta.syncedToExternal` 的前置 `kind: 'summary'` 检查点消息（无论用户 UI 创建还是路由创建），均提取其正文（硬截断 `8000` 字符、转义 `</previous_session_context>`，若含 `untrusted-trigger` 污点则附带来源警示）作为 `resumeContextSummary` 传入 `adapter.sendTurn`，并在首次成功发送后将该条消息标记 `seedMeta.syncedToExternal = true`（避免后续每轮重复注入）。
2. **[`acp-runtime.ts`](../packages/builtin-plugins/src/plugin-agent/acp-runtime.ts)**：在 `(isNewSession || reopenedForTools) && trimmedResume` 时均注入 `<previous_session_context>`；当 `isNewSession && trimmedSystemPrompt` 同时存在时，按 `<host_instructions> → <previous_session_context> → prompt` 顺序安全拼接，禁止互斥跳过。
3. **[`codex-runtime.ts`](../packages/builtin-plugins/src/plugin-agent/codex-runtime.ts)**：在 `(isNewThread || reopenedForTools) && req.resumeContextSummary?.trim()` 时均注入 `<previous_session_context>`。

### 4.5 统一资源回收管道 `teardownSessionRuntime`

现状根因：[`host.ts`](../packages/builtin-plugins/src/plugin-agent/host.ts) 中 `executeRun` 的 `finally` 会在当前 run 被 `abort` 时立即从 `sessionQueues` 取出下一条排队消息启动新运行，而 `runExternalAdapter` 在 `catch` 中仍会调用 `persistAssistantMessage()` 写盘——若先 `cancelRun` 后清队列，或不等活跃 run 退出就删文件，会发生**队列抢跑**与**删后重写盘复活**竞态；此外还遗漏了 `pendingQuestions`（ACP `elicitation/create` 表单），会导致卡片悬空残留。

所有销毁/归档入口（`archiveAgentTab`、`deleteSessionGroup` / `deleteSession`、`deleteWorkspace({ deleteSessions: true })`）必须统一复用 `teardownSessionRuntime(sessionId)`，严格按以下 5 步顺序执行：

1. **清空并取消队列**：先原子摘除并 `abort` `sessionQueues.get(sessionId)` 内全部排队项，广播空队列 `agent:queue-updated`，彻底阻断 `executeRun.finally` 抢跑。
2. **取消挂起审批与提问表单**：遍历并移除该 `sessionId` 的全部 `pendingApprovals`（以 `'cancelled'` resolve 并广播 `approval-resolved`）与 `pendingQuestions`（以 `{ action: 'cancel' }` resolve 并广播 `question-resolved`）。
3. **中止活跃运行并等待退出**：对活跃 `ActiveRunState` 触发 `cancelRun` 并 `await` 其退出Promise（设 `5000ms` 兜底超时），确保发出 `run-cancelled`（唤醒阻塞在 `AgentCommBus` 上的父路由）且不再有滞后 `persistAssistantMessage()` 写入磁盘。
4. **释放适配器与会话权限**：并发调用所有 `acpAdapters` 的 `closeSession(sessionId)`、`loopbackMcp.unbindSession(sessionId)`，并清理 `sessionAllowedMutateTools.delete(sessionId)`。
5. **最后执行落盘操作**：写盘更新 `tabArchived: true`（归档路径）或物理删除 `<sessionId>.json` 与 `index.json` 条目（删除路径，含 `deleteWorkspace({ deleteSessions: true })`）。

---

## 五、 路由 Agent 管理接口与安全边界

所有新增工具统一归属 `router.session.*` 命名空间，天然落入 [`router.ts`](../packages/shared/src/router.ts) 的默认最小权限白名单 `allow: ['router.*']`：**Builtin LLM 与外部 ACP（经 `loopback-mcp.ts` 自动映射为 `router__session__*`）均可零配置直接使用**。

### 5.1 新增专用工具清单（6 个）

| 工具名 | 风险级别 | 默认超时 | 入参 | 返回与行为 |
| :--- | :--- | :--- | :--- | :--- |
| **`router.session.create_group`** | `mutate` | 30s | `{ title?, workspaceId?, tags?, agents: Array<{ subagentId: string; tabLabel?: string }> }` | 逐项校验全部 `subagentId`（必须来自「设置 → 子智能体设置」且启用可用）及 `workspaceId` 作用域；原子创建会话组并返回 `{ ok, groupId, title, workspaceId, tabs }` |
| **`router.session.add_agent`** | `mutate` | 30s | `{ targetId: string, subagentId: string, tabLabel?: string, seedFromSessionId?: string }` | 向已有普通会话（传 `sessionId` 或 `groupId`）新增 Agent 页签；若为单会话自动懒升级为组；校验 `ScopeGuard`、`subagentId` 白名单与活跃/总上限；可选把同组 `seedFromSessionId` 近期摘要写入初始上下文 |
| **`router.session.list_agents`** | `read` | 30s | `{ targetId: string, includeArchivedTabs?: boolean }` | 返回组元信息与按 `tabOrder` 排序的活跃页签（及可选已归档页签），含 `sessionId`、`tabOrder`、`tabLabel`、`subagentId`、`runtimeId`、`modelId`、`runStatus`、`messageCount`、`pendingApprovalCount`、`lastPreview` |
| **`router.session.archive_agent`** | `mutate` | 30s | `{ sessionId: string, forceCancel?: boolean }` | 关闭/归档单个 Agent 页签（**不删除历史**，可恢复）；禁止归档路由会话与最后 1 个活跃页签；目标页签忙时默认返回 `AGENT_TAB_BUSY`，`forceCancel: true` 先中止再归档 |
| **`router.session.restore_agent`** | `mutate` | 30s | `{ sessionId: string }` | 将已归档页签恢复至所属会话组的活跃页签栏（校验活跃上限 `<= 12` 与作用域） |
| **`router.session.relay`** | `mutate` | **300s** | `{ fromSessionId: string, toSessionId: string, instruction: string, includeLastTurns?: number, mode?: 'sync-ask' \| 'async-send', busyPolicy?, onApproval?, waitTimeoutMs? }` | 拒绝自中继（`SELF_RELAY_FORBIDDEN`）与已归档目标（`AGENT_TAB_ARCHIVED`）；双端校验作用域；提取 `fromSessionId`（允许同范围内已归档页签只读提取）最近 N 轮（钳制 `1..5`，默认 `1`，跳过 `summary / error` 与原始 `tool` 大载荷，硬上限 `8000` 字符）的文本，转义 `</peer_agent_context>` 后包裹 `<peer_agent_context from="..." tabLabel="...">` 转交目标页签执行；底层复用 `AgentCommBus`（支持超时降级 `running-async`、防重派、`provenance` 与污点传播） |

### 5.2 既有路由工具向后兼容增强

1. **`router.session.list`**：
   - 默认过滤 `tabArchived === true` 成员（可通过可选 `includeArchivedTabs: true` 查看）；
   - 返回条目补充 `groupId`、`groupTitle`、`tabOrder`、`tabLabel`、`activeTabCount`、`archivedTabCount`；
   - 新增可选过滤 `groupId?: string` 与 `groupByGroup?: boolean`（按组折叠返回 `groups[]`，降低多页签下的模型上下文噪声）。
2. **`router.session.inspect`**：
   - `meta` 补充 `groupId`、`groupTitle`、`tabOrder`、`tabLabel`、`tabArchived`、`siblingTabs[]`（同组其他活跃页签简要索引）及 `archivedTabCount`，一次调用即可了解整组角色分工。
3. **`router.session.create` / `update`**：
   - `create` 新增可选 `groupId` 与 `tabLabel`（底层与 `add_agent` 复用同一校验与写入路径）；
   - `update` 新增可选 `tabLabel`、`groupTitle`、`tabOrder`（更新 `workspaceId`、`pinned` 或 `groupTitle` 自动整组级联）。
4. **`router.session.delete`（`dangerous`）**：
   - 保持始终需要人工审批；传入组成员 ID 或 `groupId` 时物理删除**整个会话（整组含全部活跃与已归档页签）**，并在审批摘要中明确展示 `组标题`、`活跃页签数` 与 `已归档页签数`。
5. **`router.comm.broadcast`**：
   - 新增可选 `groupId?: string` 与 `excludeSessionIds?: string[]`：自动展开为该组全部活跃页签（不含 `tabArchived` 成员），逐一通过 `ScopeGuard` 后并发广播。
6. **`router.comm.ask` / `send`**：
   - 保持 `sessionId` 为主寻址键；可选支持 `{ groupId, tabIndex }`（`tabIndex` 为 **1-based**，与界面 `Alt+1..9` 序号一致）快捷解析为目标活跃页签；
   - 若显式传入的 `sessionId` 处于 `tabArchived === true`，直接拒绝并返回 `{ ok: false, code: 'AGENT_TAB_ARCHIVED', message: '目标 Agent 页签已归档，请先调用 router.session.restore_agent 恢复' }`，避免向隐藏页签误派发任务。
7. **子会话反向回报 `session.report_to_router`**：
   - 投递到父路由 Mailbox 的回执自动附带 `groupId`、`tabOrder`、`tabLabel`，便于路由区分同一会话内具体是哪个 Agent 上报了进度、问题或阻塞。
8. **工作区与审批列表联动（[`router-tools.ts`](../packages/builtin-plugins/src/plugin-agent/router/router-tools.ts)）**：
   - `router.workspace.list` 过滤 `!s.tabArchived`；明确返回口径：`sessionCount` = 活跃页签数、`groupCount` = 按 `groupId ?? id` 去重的活跃会话组数、`activeCount` = 运行中的活跃页签数；
   - `router.workspace.inspect` 的 `sessions` 默认过滤 `!s.tabArchived` 并附带 `groupId`、`tabOrder`、`tabLabel`；
   - `router.approval.list` 返回项附带所属会话的 `groupId`、`groupTitle`、`tabOrder`、`tabLabel`。

### 5.3 `ScopeGuard`、安全护栏与内置技能指引

1. **`ScopeGuard.assertGroupInScope(router, targetId)`**（[`scope-guard.ts`](../packages/builtin-plugins/src/plugin-agent/router/scope-guard.ts)）：
   - 在 `ScopeGuardDeps` 中补充 `listSessions(): Promise<AgentSessionMeta[]>` 依赖，使 `assertGroupInScope` 可直接按 `grp-...` 查找组内全部成员（含 `tabArchived` 成员）；
   - 接受 `groupId` 或任意成员 `sessionId`，校验组存在、组内不含任何 `sessionKind === 'router'` 成员，且组 `workspaceId` 满足 `router.scope`（`all / explicit / owned / tags / path-glob`）。
2. **`subagentId` 白名单强制约束**：
   - `router.session.create_group` 与 `router.session.add_agent` 严禁绕过 `router.subagent.list` 自行指定未配置或已停用的运行时/模型。
3. **`router.session.relay` 边界校验、XML 防逃逸与污点不洗白**：
   - **禁止自中继**：`fromSessionId === toSessionId` 直接返回 `SELF_RELAY_FORBIDDEN`；
   - **双端作用域校验**：对 `fromSessionId` 与 `toSessionId` 均执行 `ScopeGuard.assertSessionInScope`（禁止路由会话及越界工作区）；
   - **归档页签策略**：拒绝向 `tabArchived: true` 的 `toSessionId` 派发（返回 `AGENT_TAB_ARCHIVED`）；**允许**从同作用域内 `tabArchived: true` 的 `fromSessionId` 只读提取历史摘要（并在标签标注 `archived="true"`）；
   - **提取裁剪与转义**：`includeLastTurns` 钳制至 `1..5`（默认 `1`），跳过 `summary` / `error` / 原始 `tool` 大载荷，仅取 `user` / `assistant` 文本，硬上限 `8000` 字符（超长附加截断提示）；对提取正文中的 `</peer_agent_context>`（不区分大小写）转义为 `&lt;/peer_agent_context&gt;`，防止闭合标签逃逸注入；
   - **污点不洗白**：当路由当前执行处于 `trustLevel === 'untrusted-trigger'`，**或**被提取的 `fromSessionId` 轮次消息自身带有不可信来源（`provenance?.senderKind === 'trigger'` 或消息级 `trustLevel === 'untrusted-trigger'`）时，派发至 `toSessionId` 一律强制维持 `trustLevel: 'untrusted-trigger'` 并在 `<peer_agent_context>` 上标注 `trust="untrusted-trigger"`（目标 ACP 运行时继续禁用免审批模式）；`router.comm.broadcast({ groupId })` 与 `ask / send` 同样严格向下传播不可信污点。
4. **内置技能更新**（[`builtin-skills.ts`](../packages/builtin-plugins/src/plugin-agent/router/skills/builtin-skills.ts)）：
   - 在 `guide-router-workspace` 补充：同任务多角色协作 / 多模型对比优先使用 `create_group` 或 `add_agent`；不相关或跨工作区任务新建独立会话；不再使用的页签优先用 `archive_agent` 归档（严禁误用 `delete` 删整组）；
   - 在 `guide-router-comm` 补充：跨页签交接优先用 `router.session.relay`（避免模型手动复述超长输出浪费 Token），整组并行评审使用 `router.comm.broadcast({ groupId })`。

---

## 六、 前端页签栏 UI、`Alt + 1..9` 快捷键与外围系统联动

### 6.1 纯逻辑模块 `packages/builtin-plugins/src/plugin-agent/session-groups.ts`

保持零 `node:*` 与零 DOM 依赖（兼容 `tsconfig.node.json` 与 `tsconfig.web.json`）：

- `getGroupTabs(sessions, targetSessionOrGroupId)`：返回 `{ activeTabs, archivedTabs }`（活跃页签按 `tabOrder` 升序、已归档按 `tabArchivedAt` 降序）。
- `buildSidebarSessionItems(sessions)`：按 `groupId` 将普通会话聚合成侧栏条目（自动过滤 `tabArchived` 成员出独立会话项，不污染侧栏「已归档会话」区；聚合最高优先级状态 `waiting > running > unread > idle` 与 `activeTabCount`）。
- `deriveDefaultTabLabel(meta)`：优先级 `tabLabel` → `subagentName` → 模型短名 → 运行时简称。
- `resolveAltDigitTabSwitch(e, activeTabs, activeSessionId)`：纯键盘判定，返回目标 `sessionId` 或 `null`。
- `resolveNextTabAfterArchive(activeTabs, archivedSessionId)`：归档当前活跃页签后优先选中右侧相邻页签，否则左侧相邻页签。

### 6.2 `SessionAgentTabBar.tsx` 组件规范

挂载于 [`AgentPanel.tsx`](../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx) 顶栏下方、`ConversationStream` 上方，对所有普通会话（`sessionKind !== 'router'`）**始终显示**：

- **单页签与多页签统一紧凑高度**（约 `34px`），不因添加第 2 个 Agent 导致聊天流跳动。
- **页签内容**：
  - `[1..9]` 微型数字角标（按住 `Alt` 键时高亮提示快捷键序号；第 10+ 个页签不标数字，最后一个页签在总数 `> 9` 时悬浮提示 `Alt+9`）；
  - 实时状态点（黄 = 待审批、蓝旋转 = 运行中、强调色点 = 未读回复）；
  - `tabLabel`（双击进入行内重命名）+ 轻量模型/运行时短标（hover 显示完整 provider / model / mode）；
  - 关闭 `×` 按钮（调用 `agent.archiveAgentTab`，悬停文案为「归档页签（可在已归档页签中恢复）」；仅剩 1 个活跃页签时禁用/隐藏并提示「至少保留一个活跃页签」）。
- **页签右键菜单**：重命名页签、复制配置新建页签、将本页签摘要转发至其他页签、中止运行、归档当前页签、归档其他页签。
- **末尾工具按钮**：
  - `+`（添加 Agent）：弹出选择器，上方展示已配置启用的 `SubagentProfile` 快捷项，下方可自定义任意已启用提供商 + 模型，并可选勾选「带入当前页签近期摘要作为初始上下文」；
  - `Archive` 图标按钮（当 `archivedTabs.length > 0` 时显示计数徽标）：展开「已归档页签」菜单，支持预览标题/消息数并一键恢复（或只读查看后恢复）。

### 6.3 `Alt + 1..9` 快捷键规范

经核查 [`key-hook.c`](../packages/host-kernel/native/key-hook.c)、[`bootstrap.ts`](../packages/host-kernel/src/bootstrap.ts)、[`App.tsx`](../packages/client-shell/src/App.tsx) 与 [`plugin-window-manager/host.ts`](../packages/builtin-plugins/src/plugin-window-manager/host.ts)，**`Alt + 1` ~ `Alt + 9` 当前在全局及窗口内均完全空闲**。

在 `AgentPanel.tsx` 的 `window.addEventListener('keydown', ..., true)`（capture 阶段）接入：

1. **生效门控**：仅在 `active && !exiting && !switcherStateRef.current.open && !e.isComposing && !e.repeat && activeSession?.sessionKind !== 'router'` 时响应（`!e.repeat` 防止长按高频重入 `loadSession` IPC）。
2. **修饰键严校验**：必须满足 `e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey`（避免 Windows 欧文键盘 `AltGr = Ctrl+Alt` 误触发）。
3. **键码识别**：优先识别 `e.code`（`Digit1`–`Digit9` 与 `Numpad1`–`Numpad9`），兼容非美式键盘布局；回退 `e.key` `'1'`–`'9'`。
4. **索引映射**：
   - `digit` 为 `1..8`：`activeTabs[digit - 1]`，超界时静默忽略（不抢键）。
   - `digit` 为 `9`：`activeTabs.length <= 9 ? activeTabs[8] : activeTabs[activeTabs.length - 1]`。
5. **副作用与体验**：命中后调用 `e.preventDefault()` 与 `e.stopPropagation()`（阻止 Electron 菜单栏聚焦与系统提示音）；同时自动收起打开中的模型选择器（`modelPickerOpen`）、思考强度（`reasoningPopoverOpen`）、权限模式（`policyPopoverOpen`）以及 `@` / `/` 补全浮层；切换前后保留输入框聚焦态，并复用 `draftTextBySessionRef` 自动保存/恢复各页签独立输入草稿。

### 6.4 外围系统联动

- **[`WorkspaceSidebar.tsx`](../packages/builtin-plugins/src/plugin-agent/WorkspaceSidebar.tsx)**：按组折叠展示为 1 行，右侧显示活跃页签数角标（如 `3`）及聚合最高优先级状态点；侧栏「归档 / 恢复 / 删除」均作用于整组；`tabArchived` 成员绝不作为独立条目出现在侧栏「已归档会话」区。点击多 Agent 会话组时的目标页签优先级为：**① 组内首个处于 `waiting-approval` 的活跃页签（按 `tabOrder`）→ ② `activeTabByGroupRef` 记忆的上次活跃页签（校验仍未归档）→ ③ 组内首个活跃页签 `activeTabs[0]`**。
- **[`SessionSwitcherModal.tsx`](../packages/builtin-plugins/src/plugin-agent/SessionSwitcherModal.tsx) 与 [`session-switcher.ts`](../packages/builtin-plugins/src/plugin-agent/session-switcher.ts)（`Ctrl + Tab`）**：
  - `buildRecentSwitchableSessions` 新增可选参数 `activeTabByGroup?: ReadonlyMap<string, string>`，在过滤 `archived || tabArchived` 后按 `groupId ?? id` 聚合；
  - **当前激活所在组的代表 `sessionId` 固定取 `activeSessionId` 本身**（保证 `orderedSessionIds[0] === activeSessionId`，与 `openOrStepSessionSwitcher` 兼容，避免首次按 `Ctrl + Tab` 误跳回同组页签 1）；
  - 其他组代表 `sessionId` 优先取 `activeTabByGroup.get(groupId)`（校验仍未归档），否则回退 `activeTabs[0].id`；
  - 组最近活跃时间取组内所有活跃页签的 `max(member.updatedAt, visitTimes?.get(member.id) ?? 0)`。
- **路由查看器（[`router-viewer/RouterViewerPanel.tsx`](../packages/builtin-plugins/src/plugin-agent/router-viewer/RouterViewerPanel.tsx)、[`router-viewer/keyboard-nav.ts`](../packages/builtin-plugins/src/plugin-agent/router-viewer/keyboard-nav.ts) 与 [`router/service.ts`](../packages/builtin-plugins/src/plugin-agent/router/service.ts)）**：`getViewerDetail` 构建 `RouterViewerSessionSummary` 时过滤 `!s.tabArchived` 并附带 `groupId / groupTitle / tabOrder / tabLabel`；`filterViewerSessions` 同步过滤 `tabArchived` 页签；Working Agent 轨道展示派发目标的 `组名 · 页签标签`（如有），支持直接点击定位到对应页签。
- **通知中心（Phase 30 `focus-session`）**：携带目标页签的精确 `sessionId` 跳转；前端加载时自动定位所属会话组并切换至对应页签。若目标页签已归档，弹窗提示「该 Agent 页签已归档」并提供一键恢复按钮。

### 6.5 客户端斜杠命令 `/clear` 与 `/new` 行为规范

> 历史背景：早期版本在普通会话执行 `/new` 或 `/clear` 时曾无条件调用 `agent.archiveSession(prevSession.id, true)`，按 4.2 节整组级联规则会误归档全部兄弟页签。Phase 31.4 曾将 `/clear` 改为 `replaceAgentTab`、`/new` 仍新建独立会话；后续已按用户要求将普通会话的 `/clear` 与 `/new` 进一步统一为原地归档重开。

当前规范：

- **普通会话 `/clear` 与 `/new`（统一原地归档重开）**：桌面端（经 `resolveClientSlashResetAction`）与移动端（经 `resolveMobileSlashAction`）在普通会话（无论单页签还是多页签组）均统一调用 `agent.replaceAgentTab(activeSessionId)`（不传 `forceCancel`），以当前页签同配置在原 `tabOrder` 创建空白替换页签并将原对话归档进页签栏「已归档页签」（保留原侧栏会话条目与兄弟页签，不再新建独立侧栏会话）；若当前页签正在运行、排队、待审批或待回答，则拦截并提示先手动停止后再执行；若当前查看的是已归档会话或已归档页签，则返回 `AGENT_TAB_ARCHIVED` 并提示先恢复。
- **路由会话 `/clear` 与 `/new`**：保持走 `router.executeCommand`（仍保留 `'new'` 与 `'clear'` 两个独立命令名，兼容 `commandNames` Hook 过滤与长期记忆蒸馏）。

---

## 七、 分阶段实施计划与验收测试矩阵

### 7.1 实施阶段（Phase 31.1 – 31.5）

| 阶段 | 主要涉及文件 | 核心交付 |
| :--- | :--- | :--- |
| **Phase 31.1** 共享契约与会话组存储 | `packages/shared/src/agent.ts`、`packages/builtin-plugins/src/plugin-agent/session-store.ts` | 新增 `MAX_ACTIVE_AGENTS_PER_SESSION` / `MAX_TOTAL_AGENTS_PER_SESSION`、`AgentSessionMeta` 组与页签字段、`AgentSessionMessageSeedMeta`、`AgentSessionGroupSummary` 与 Zod Schema；实现 `AgentSessionStore` 6 条原子不变量（含首条消息 `groupTitle` 自动升级、`parentRouterId` 继承、同组种子校验）与整组级联 CRUD |
| **Phase 31.2** 宿主服务 RPC、生命周期与种子注入 | `packages/builtin-plugins/src/plugin-agent/host.ts`、`packages/builtin-plugins/src/plugin-agent/acp-runtime.ts`、`packages/builtin-plugins/src/plugin-agent/codex-runtime.ts`、`packages/host-kernel/src/types.ts` | 实现组与页签 RPC（含 `replaceAgentTab`、`setFocusedSession`、`markSessionRead`）、统一 `teardownSessionRuntime` 五步回收（含 `pendingQuestions` 与 `deleteWorkspace` 复用）、`unread` 自动置位/清零闭环、外部 ACP/Codex 首轮种子 `<previous_session_context>` 注入、既有单会话 RPC 兼容转发及 `agent:sessions-updated` 广播 |
| **Phase 31.3** 路由管理工具、`ScopeGuard` 与技能 | `router/scope-guard.ts`、`router/router-tools.ts`、`router/comm-bus.ts`、`router/skills/builtin-skills.ts`、`router/service.ts` | `ScopeGuardDeps` 增 `listSessions()` 并新增 `assertGroupInScope`；实现 6 个新 `router.session.*` 工具（含 `relay` 双端校验、XML 转义与污点不洗白）；增强 `workspace.list/inspect`、`approval.list`、`session.list/inspect/create/update/delete`、`comm.broadcast/ask/send`、`report_to_router` 与 `getViewerDetail`；更新内置技能指引 |
| **Phase 31.4** 前端页签栏与 `Alt + 1..9` 快捷键 | `session-groups.ts`、`SessionAgentTabBar.tsx`、`AgentPanel.tsx`、`WorkspaceSidebar.tsx`、`session-switcher.ts`、`SessionSwitcherModal.tsx`、`router-viewer/RouterViewerPanel.tsx`、`router-viewer/keyboard-nav.ts` | 落地普通会话始终显示的页签栏、`+ 添加 Agent` 浮层、「已归档页签」恢复菜单、双击重命名/拖拽排序/右键菜单、`/clear` 与 `/new` 多页签语义、`Alt + 1..9`（含 `!e.repeat` 与浮层收起）、侧栏待审批直达、`Ctrl + Tab` 代表 ID 去重、`unread` 聚焦同步及查看器已归档页签过滤 |
| **Phase 31.5** 测试与文档收尾 | `tests/phase31-session-multi-agent-tabs.test.ts`、回填本文档实施状态 | 补齐完整单元与集成测试，执行 `pnpm typecheck && pnpm test && pnpm build` 全量验证 |

### 7.2 验收测试矩阵

- **`tests/phase31-session-multi-agent-tabs.test.ts`**（新增）：
  1. 单 Agent 普通会话向后兼容（`groupId` 缺省）且 SSR 始终渲染 `SessionAgentTabBar` 与 `+` 入口；路由自身会话不渲染页签栏且 `addAgentToSession` 返回 `ROUTER_SESSION_FORBIDDEN`；
  2. 懒升级与自动标题：`addAgentToSession` 将单会话升级为 `grp-...`，回填原成员 `tabOrder = 0`、新成员 `tabOrder = 1`，组元信息级联同步且自动继承 `parentRouterId`；组标题为默认占位值时首条用户消息级联更新全组 `groupTitle`，非默认值时后续新页签发消息不再覆盖；
  3. 种子上下文端到端（含外部运行时）：`seedFromSessionId` 拒绝跨组越界（`OUT_OF_SCOPE`）；向 UI 新增的 Codex / agy 页签（非路由受管、`hasWorkerReportTool = false`）首轮对话均注入 `<previous_session_context>` 并标记 `syncedToExternal = true`，不重复注入；
  4. 页签级归档不删除文件、不进入侧栏「已归档会话」区、自动紧缩剩余活跃页签 `tabOrder` 为 `0..N-1`，且可经 `restoreAgentTab` 无损恢复；
  5. 末页签保护与运行态回收竞态：组内仅剩 1 个活跃页签时 `archiveAgentTab` 与 `router.session.archive_agent` 均返回 `LAST_ACTIVE_TAB_FORBIDDEN`；运行中页签默认返回 `AGENT_TAB_BUSY`，`forceCancel: true` 时严格按 `teardownSessionRuntime` 顺序先清队列、取消 `pendingApprovals` 与 `pendingQuestions`（广播 `question-resolved`）、等待 run 退出、关闭外部会话后落盘；`deleteWorkspace({ deleteSessions: true })` 复用同一管道且无删后重写盘复活；
  6. 容量上限校验：活跃超过 `12` 返回 `MAX_ACTIVE_TABS_REACHED`，含已归档超过 `36` 返回 `MAX_TOTAL_TABS_REACHED`；
  7. 整组物理删除：`deleteSessionGroup` / `deleteSession`（及 `router.session.delete` 人工审批）一次性物理删除全部活跃与已归档成员文件并中止运行；
  8. 同组多 Agent 并发运行与 `unread` 闭环：两页签同时流式执行互不阻塞；非聚焦页签 `run-done` 自动置 `unread: true`，切入聚焦或归档后自动清零；
  9. `/clear` 与 `/new` 多页签语义：多页签组内执行 `/clear` 仅替换当前页签（原 `tabOrder`），后台兄弟页签保持运行；多活跃页签或组内有运行/待审批时执行 `/new` 不整组归档原会话组；
  10. 路由工具与安全边界：`create_group`、`add_agent`、`list_agents`、`archive_agent`、`restore_agent`、`relay`（拒自中继 `SELF_RELAY_FORBIDDEN`、双端 `ScopeGuard`、拒已归档目标、允许已归档源只读提取、`includeLastTurns` 钳制与 `8000` 字符截断、`</peer_agent_context>` 转义、源轮次与路由轮次 `untrusted-trigger` 污点均不洗白）、`broadcast({ groupId })`、`ask/send({ groupId, tabIndex })`（拒 `tabArchived`）、`workspace.list/inspect` 过滤 `!tabArchived` 与 `groupCount` 统计、`approval.list` 含组字段、`ScopeGuard.assertGroupInScope`；
  11. `resolveAltDigitTabSwitch`：`Alt + 1..8`、`Alt + 9`（`<= 9` 选第 9、`> 9` 选末项）、`AltGr (Ctrl+Alt)` / `isComposing` / `repeat` 放行、超界静默忽略、`Numpad` 兼容；
  12. `buildSidebarSessionItems`（含点击优先直达 `waiting-approval` 页签）、`buildRecentSwitchableSessions`（当前组代表 ID 恒为 `activeSessionId`，与 `openOrStepSessionSwitcher` 兼容）与 `filterViewerSessions` 过滤 `tabArchived` 正确。
- **回归测试**：`tests/phase13-agent-router.test.ts`、`tests/phase21-workspace-tools-router-comm.test.ts`、`tests/phase22-subagent-profiles.test.ts`、`tests/session-switcher.test.ts`。
- **全量命令**：`pnpm typecheck && pnpm test && pnpm build` 退出码均为 `0`。

### 7.3 实施状态

- **Phase 31.1 – 31.5**：已完成并合入当前工作区。
- **后续行为变更**：普通会话的 `/clear` 与 `/new`（桌面端与移动端）已统一改为调用 `agent.replaceAgentTab` 清理归档原对话并原地重开，忙态（含运行、排队、待审批、待回答）一律拦截提示先手动停止，已归档会话/页签返回 `AGENT_TAB_ARCHIVED`；`shouldAutoArchivePrevOnSlashNew` 仅保留 `@deprecated` 兼容导出。
- **验收测试**：[`tests/phase31-session-multi-agent-tabs.test.ts`](../tests/phase31-session-multi-agent-tabs.test.ts) 与全量回归测试均通过，`pnpm typecheck && pnpm test && pnpm build` 退出码均为 `0`。
