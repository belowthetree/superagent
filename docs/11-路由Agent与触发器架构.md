# 11. 路由 Agent（`ctx.agentRouter`）与可插拔触发器架构

> 返回总览：[`设计方案.md`](./设计方案.md)

## 一、 架构定位与边界

当前 `AgentService`（`ctx.agent`，详见 [`07-智体Agent架构.md`](./07-智体Agent架构.md)）面向**单会话执行层**（驱动一个会话的 `builtin` ReAct 循环或外部 ACP / Paseo 代理）。引入 **路由 Agent（Router Agent）** 后，在现有单会话之上建立一层**多实例、带范围隔离、支持宿主 Hook 埋点与可插拔双向触发器**的编排层。

```mermaid
flowchart TB
  subgraph Triggers["触发源 (Built-in + Sandbox Plugin TriggerProviders)"]
    T1["Spotlight 搜索入口 (role: search)"]
    T2["git.local (本地 Git 仓库)"]
    T3["github.repo (GitHub 仓库)"]
    T4["Plugin Custom Triggers (双向消息桥)"]
  end

  subgraph RouterLayer["AgentRouterService (ctx.agentRouter)"]
    TR["TriggerProviderRegistry\n(内置与沙箱插件统一契约)"]
    HE["RouterHookEngine\n(6 个宿主 Hook 埋点 + 防环/污点钳制/限流)"]
    SG["ScopeGuard\n(Realpath 范围硬隔离 + 禁止自派发)"]
    CB["AgentCommBus\n(同步 Ask / 异步 Dispatch / Mailbox / 对账)"]
    RS["RouterStore\n(routers / triggers / trigger-state / dispatches)"]
  end

  subgraph Routers["多个 Router Agent 实例 (复用 AgentSession)"]
    R1["router-search-default\n范围: all (搜索默认路由)"]
    R2["Router B\n范围: tag=frontend (前端值守)"]
    R3["Router C\n范围: path=E:/Docs/* (文档整理)"]
  end

  subgraph Execution["AgentService (ctx.agent) — 工作区与会话执行层"]
    Q["Per-Session Turn Queue\n(queue / reject / interrupt + waiting-approval 短路)"]
    W1["Workspace 1\n(builtin / opencode / agy / dsh)"]
    W2["Workspace 2\n(builtin / paseo)"]
  end

  Triggers --> TR --> HE --> Routers
  Routers <--> SG
  SG <--> CB
  CB <--> Q
  Q <--> W1
  Q <--> W2
```

### 核心设计决策
1. **独立 Cordis 服务 `ctx.agentRouter`**：新增 `AgentRouterService`（`provide = 'agentRouter'`，注入 `agent / configPatch / gateway / sandboxHost / hostDeps`），代码组织在 `packages/builtin-plugins/src/plugin-agent/router/` 下，避免继续膨胀 `plugin-agent/host.ts`，同时让内置与第三方宿主插件可直接依赖 `ctx.agentRouter`。
2. **复用 `AgentSession` 作为路由运行载体**：每个路由 Agent 的对话与工具调用轨迹本身就是一个带标记的 `AgentSession`（`sessionKind: 'router'` + `routerId`），直接复用现有的流式事件（`agent:event`）、上下文压缩、审批记录、持久化与取消机制；`AgentSessionStore` 与 `WorkspaceSidebar` 同步识别并隔离这些会话，防止污染普通「未分组」列表。
3. **当前仅给搜索入口接入路由 Agent**：普通对话、侧栏工作区会话、挂件魔改/修复、文件浏览器「发给智体」等其余入口 **100% 保持现状**，仅 `Spotlight (Alt + Space) → Ctrl + Enter`（`role: 'search'`）接入绑定路由；但只要目标 `sessionId` 的 `sessionKind === 'router'`，后端无论请求是否携带 `role: 'search'` 都强制按路由身份执行，确保追问不掉出路由模式。
4. **Hook 埋点仅限宿主插件，触发器打通沙箱双向桥**：在主链路预埋 6 个带优先级、超时保护与错误隔离的标准 Hook 切面点，**首期仅开放给宿主 Cordis 插件（`ctx.agentRouter.registerHook`）**，不在 `DeskPluginManifest` 中暴露同步改写载荷的 `routerHooks`；触发器通过统一的 `TriggerProviderRegistry` + **双向沙箱消息桥**（`SandboxBridge.router` / `IframeSlot` / `tier2-worker`）接入，并向路由提供 `router.trigger.*` 工具实现触发器自管理。
5. **首期内置触发器聚焦代码协作场景**：先提供 **`git.local`**（本地 Git 仓库）与 **`github.repo`**（GitHub 仓库）两个内置触发器，均自带首启基线快照与防抖/限流/容错机制；通用 `bus` / `schedule` / `fs-watch` / 飞书等可通过后续插件按同一契约扩展。

---

## 二、 多路由 Agent 数据模型与工作区范围隔离

新增共享协议文件 `packages/shared/src/router.ts` 并从 `packages/shared/src/index.ts` 导出；持久化目录统一落在 `userdata/agent/` 下，复用 `writeAtomic` 原子写入：

- `userdata/agent/routers.json`：多个路由 Agent 的配置列表
- `userdata/agent/triggers.json`：所有路由绑定的触发器实例配置
- `userdata/agent/trigger-state.json`：触发器基线快照 / 游标 / `ETag`（避免重启后重放历史事件）
- `userdata/agent/router-dispatches.json`：异步派发记录与 Mailbox 回执（启动时执行孤儿对账并保留最近 500 条终态记录）

### 2.1 对 `packages/shared/src/agent.ts` 的向后兼容增量字段
- `AgentWorkspace`：新增 `tags?: string[]`、`description?: string`、`ownerRouterId?: string`。
- `AgentSessionMeta`：新增 `sessionKind?: 'worker' | 'router'`、`routerId?: string`、`parentRouterId?: string`、`tags?: string[]`。
- `AgentSessionMessage`：新增 `provenance?: AgentMessageProvenance`，用于在 UI 中区分「用户输入」与「某路由/触发器派发的消息」：
  ```ts
  export interface AgentMessageProvenance {
    senderKind: 'user' | 'router' | 'trigger' | 'plugin'
    senderId: string
    senderLabel?: string
    correlationId?: string
    traceId?: string
  }
  ```
- `AgentRoleBinding`（`cfg.agents.searchAgent`）：新增 `routerId?: string`，缺省指向内置默认路由 `router-search-default`（留空则表示直连模型，不经过路由）。
- **`session-store.ts` 同步持久化约束**：`AgentSessionStore.extractMeta()` / `createSession()` / `appendMessage()` 必须显式透传并保存 `sessionKind`、`routerId`、`parentRouterId`、`tags` 与 `provenance`，避免写入 `index.json` 时字段被白名单丢弃。

### 2.2 `RouterAgentConfig` 与 `RouterWorkspaceScope`
```ts
export type RouterWorkspaceScopeMode =
  | 'all'        // 管理全部工作区（如默认搜索总控路由）
  | 'explicit'   // 仅限指定 workspaceIds
  | 'tags'       // 匹配包含任一/全部指定标签的工作区
  | 'path-glob'  // 匹配 rootPath 落在指定目录模式下的工作区
  | 'owned'      // 仅限该路由创建或认领的工作区（ownerRouterId === router.id）

export interface RouterWorkspaceScope {
  mode: RouterWorkspaceScopeMode
  workspaceIds?: string[]
  tags?: string[]
  tagMatch?: 'any' | 'all'
  pathPatterns?: string[]
  includeUngrouped?: boolean        // 是否允许访问未归属工作区的普通会话
  allowCreateWorkspace?: boolean    // 是否允许新建工作区
  allowedRootPaths?: string[]       // 新建工作区的根目录白名单（realPath 边界校验）
  delegateToRouterIds?: string[]    // 允许转发/委托的其他路由白名单
}

export interface RouterAgentConfig {
  id: string
  name: string
  description?: string
  enabled: boolean
  priority: number                  // 多路由命中时的调度优先级（数值越高越先）
  runtime: {
    runtimeId: string               // 一期支持 'builtin'，预留 ACP + Loopback MCP
    providerId?: string
    modelId?: string
    reasoningEffort?: string
  }
  systemPrompt: string              // 路由职责、分派准则与汇总格式
  sessionStrategy: 'persistent' | 'per-trigger' | 'per-correlation'
  persistentSessionId?: string
  scope: RouterWorkspaceScope
  toolPolicy: {
    /**
     * 最小权限白名单，缺省为 ['router.*', 'widget.*', 'plugin.*']（严禁空值等同放行全部工具）。
     * 如需访问其他桌面工具或外部 MCP 工具，必须显式写入如 'desktop.inspect' / 'mcp.*'。
     */
    allow: string[]
    deny?: string[]
    includeDesktopTools?: boolean   // 默认 true（配合 allow 白名单仅放行 widget.* 与 plugin.destroy）
    includePluginTools?: boolean    // 默认 true（配合 allow 白名单放行 plugin.*，仍受 allow/deny 约束）
    includeMcpTools?: boolean       // 默认 false
  }
  approvalPolicy?: AgentApprovalPolicy // 缺省继承全局配置；外部不可信触发 Run 仍受污点钳制
  limits: {
    maxStepsPerRun: number          // 默认 12
    maxConcurrentRuns: number       // 默认 1
    /** 仅作用于新外部 TriggerEvent；已完成的子会话 Mailbox 回执永不 drop */
    queuePolicy: 'queue' | 'drop' | 'coalesce'
    maxDelegationDepth: number      // 默认 3（防递归委托死循环）
    maxTriggersPerMinute: number    // 速率限制，防事件风暴
  }
  createdAt: number
  updatedAt: number
}
```

### 2.3 工具层硬边界隔离（`ScopeGuard`）
工作区隔离与防自死锁**不依赖 Prompt 自觉**，在工具执行层强制拦截：
- 扩展 `AgentToolContext`（位于 `packages/host-kernel/src/types.ts`）增加：
  - `callerKind?: 'worker' | 'router'`
  - `routerId?: string`
  - `traceId?: string`
  - `correlationId?: string`
  - `depth?: number`
  - `trustLevel?: 'trusted-user' | 'untrusted-trigger'`
- 所有 `router.*` 工具在 `execute` 入口统一调用：
  - `scopeGuard.assertWorkspaceInScope(router, workspaceId)`
  - `scopeGuard.assertSessionInScope(router, sessionId)`
  - `scopeGuard.assertPathAllowedForCreate(router, rootPath)`
  - `scopeGuard.assertDelegateAllowed(router, targetRouterId)`
- **Windows `realpath` 与 Junction / Symlink 规范化**：
  - 对 `rootPath`、`repoPath`、`allowedRootPaths` 与 `pathPatterns` 基准路径统一执行 `fs.promises.realpath`（新建尚不存在的目录时向上回溯到最近存在的父目录解析 `realpath` 后拼回尾段）；
  - Windows 下统一转小写并将 `\` 转为 `/` 后，使用 `path.relative(baseReal, targetReal)` 判定包含关系（拒绝 `..` 越界与跨盘符绝对路径逃逸），杜绝大小写混写、分隔符混用或目录 Junction 绕过。
- **严禁操作路由自身或任何路由会话**：
  - 即使 `scope.mode === 'all'`，`router.session.*`（修改/取消/删除）与 `router.comm.ask / send / broadcast` 也一律硬性拒绝任何 `sessionKind === 'router'` 的目标会话（返回 `{ ok: false, code: 'ROUTER_SESSION_FORBIDDEN' }`），彻底消除自我派发死锁；
  - 跨路由协作必须通过 `router.comm.delegate_router` 执行。
- 越权一律返回结构化错误 `{ ok: false, code: 'OUT_OF_SCOPE', message }`，不抛未捕获异常。
- 多个路由允许管理范围重叠，命中冲突时按 `priority` 降序与触发器 `dispatchMode`（`'first-match'` / `'all-matched'`）调度。

---

## 三、 搜索入口接入方式（其余对话入口零改动）

现有搜索链路：
`Spotlight (Alt + Space → Ctrl + Enter)` → `App.tsx` 传入 `{ role: 'search', initialPrompt, autoSend }` → `AgentPanel.tsx` 调用 `agent.sendMessage({ role: 'search', ... })` → `AgentService` 读取 `cfg.agents.searchAgent`。

### 改动范围与防错位契约
1. **默认路由自动初始化**：首次加载 `RouterStore` 且无路由记录时，自动创建内置默认路由 `router-search-default`（`scope.mode = 'all'`，`allowCreateWorkspace = true`，`sessionStrategy = 'persistent'`，`toolPolicy = { allow: ['router.*', 'widget.*', 'plugin.*'], includeDesktopTools: true, includePluginTools: true, includeMcpTools: false }`；新建自定义路由默认采用相同的插件/挂件放行策略，其余桌面/文件系统/Shell/MCP 仍默认关闭），并保留禁用/替换能力。
2. **后端按「会话身份」优先路由（防追问掉出路由模式）**：
   - `AgentService.sendMessage` 入口先检查目标 `sessionId`：
     - **只要已存在会话的 `sessionKind === 'router'` 且关联了 `routerId`**，无论请求是否携带 `role: 'search'`，也无论前端是否显式传入了 `runtimeId / providerId`（例如用户从侧栏点回该路由会话或点击过模型选择器后追问），都**强制交由 `ctx.agentRouter.dispatchToRouterSession(routerId, sessionId, req)` 执行**，保证路由 System Prompt、`ScopeGuard` 与 `visibility: 'router'` 工具永不丢失。
   - 若目标 `sessionId` 为空（或非路由会话）且 `req.role === 'search'` 且 `cfg.agents.searchAgent.routerId` 指向已启用路由，则转交 `ctx.agentRouter.dispatchFromSearch(routerId, req)`；
   - 若 `searchAgent.routerId` 为空或对应路由已禁用，平滑回退到原有的直连模型逻辑（100% 向后兼容）。
3. **前端搜索态不预建孤儿会话（`AgentPanel.tsx`）**：
   - 当 `useSearchRole` 为真且 `cfg.agents.searchAgent.routerId` 指向已启用路由时，`sendPrompt()` **不得预先调用 `agent.createSession()`**，而应直接发送 `{ sessionId: activeSession?.sessionKind === 'router' ? activeSession.id : undefined, role: 'search', prompt, ... }`，待后端返回真实路由 `sessionId` 后再 `loadSession(res.sessionId)`；
   - 避免与 `AgentPanel` 挂载时默认选中的 `list[0]` 普通会话串写，也避免产生空孤儿会话。
4. **`agents.searchAgent` 深合并（`host.ts`）**：
   - 现有 `AgentService.updateConfig` 对 `agents` 仅做一层浅合并；新增 `routerId` 后必须改为对 `agents.searchAgent` 做深合并（`{ ...prevAgent.agents?.searchAgent, ...patch.agents.searchAgent }`），防止前端单独修改模型或单独修改 `routerId` 时互相覆盖字段。
5. **搜索路由模型继承**：`router.runtime` 未单独指定 `providerId / modelId` 时，默认复用 `cfg.agents.searchAgent` 的绑定（含思考强度 `reasoningEffort`），避免用户在两处重复配置。
6. **侧栏隔离与设置页 UI 增量（`WorkspaceSidebar.tsx` + `AgentPanel.tsx`）**：
   - **`WorkspaceSidebar.tsx`**：默认过滤掉 `sessionKind === 'router'` 的后台触发会话（改在「路由管理 → 调度历史」中查看），仅将持久化搜索主路由作为独立置顶系统入口展示，并禁用普通「移动到工作区」操作；
   - **`AgentPanel.tsx`（`settingsTab === 'agents'`）**：
     - 在原有「搜索智能体」卡片增加「关联路由 Agent」下拉选择（可选任意已配置路由或「不使用路由（直连模型）」）；
     - 下方新增「路由 Agent 管理」区：支持新建/编辑/启停/删除多个路由，配置管辖范围（`all / explicit / tags / path-glob / owned`）、最小权限 `toolPolicy`、模型与 System Prompt，以及该路由名下触发器（`git.local`、`github.repo` 及插件触发器）的增删改启停、探测与调度历史查看；
     - 会话消息气泡识别 `provenance` 字段，展示「来自路由 · <名称>」或「来自触发器 · <名称>」来源标签。

---

## 四、 路由 Agent 工具体系

### 4.1 工具可见性与策略过滤
在 `AgentTool`（`packages/host-kernel/src/types.ts`）与 `PluginAgentToolDeclaration`（`packages/shared/src/manifest.ts`）新增可选字段：
```ts
visibility?: 'all' | 'worker' | 'router' // 默认 'all'
```
- 所有 `router.*` 工具标记为 `visibility: 'router'`，普通工作区会话既不可见也不可调用，防止子会话越权操控其他工作区。
- `AgentToolRegistry.toLlmToolDefinitions(filter?)` 按 `(callerKind, toolPolicy)` 过滤工具列表（`router` 默认仅允许 `allow: ['router.*']`）；执行时再次校验策略防止模型幻觉工具名越权。
- **参数校验升级**：现有 `validateToolInput` 仅校验顶层基础类型与 `enum`；内置 `router.*` 复杂参数（嵌套对象、`git.local` 的 `workspaceId` / `repoPath` 二选一等）统一以 `zod` Schema 作为权威校验源，并导出 JSON Schema 供 LLM 与 UI 动态表单使用。

### 4.2 内置 `router.*` 工具目录

沿用现有 `read` / `mutate` / `dangerous` 三级风险体系，所有 `dangerous` 操作始终逐次人工审批：

| 分类 | 工具名 | 风险 | 默认超时 | 职责说明 |
| :--- | :--- | :--- | :--- | :--- |
| **工作区管理** | `router.workspace.list` | `read` | 30s | 列出当前路由 `scope` 内的工作区（含路径、标签、默认 runtime、活跃会话数） |
| | `router.workspace.inspect` | `read` | 30s | 查看指定工作区详情、会话列表、运行态与待审批统计 |
| | `router.workspace.create` | `mutate` | 30s | 在 `allowCreateWorkspace` 与 `allowedRootPaths`（realpath 校验）内新建工作区并标记 `ownerRouterId` |
| | `router.workspace.update` | `mutate` | 30s | 修改范围内工作区的名称、标签、描述、默认 runtime / model |
| | `router.workspace.delete` | `dangerous` | 30s | 删除范围内工作区（始终需人工审批） |
| **会话管理** | `router.session.list` | `read` | 30s | 按 `workspaceId / status / limit` 列出范围内普通会话及实时状态 |
| | `router.session.inspect` | `read` | 30s | 分页或摘要读取指定会话最近 N 条消息（支持 `summaryOnly` 防撑爆路由上下文） |
| | `router.session.create` | `mutate` | 30s | 在范围内工作区新建会话（可指定 `runtimeId / model / title / tags`） |
| | `router.session.update` | `mutate` | 30s | 重命名、置顶、在范围内跨工作区移动会话、标未读（禁止操作路由会话） |
| | `router.session.cancel` | `mutate` | 30s | 中止指定普通会话的活跃 Run |
| | `router.session.delete` | `dangerous` | 30s | 删除范围内普通会话（含多 Agent 会话组全部活跃与已归档页签，始终需人工审批） |
| | `router.session.create_group` | `mutate` | 30s | 原子创建多 Agent 会话组（Phase 31 规划，详见 [`16-会话多Agent页签与路由协同管理.md`](./16-会话多Agent页签与路由协同管理.md)） |
| | `router.session.add_agent` | `mutate` | 30s | 向已有普通会话添加 Agent 页签，单会话自动懒升级为组（Phase 31 规划） |
| | `router.session.list_agents` | `read` | 30s | 列出指定会话组的活跃（及可选已归档）Agent 页签详情与运行态（Phase 31 规划） |
| | `router.session.archive_agent` | `mutate` | 30s | 关闭/归档单个 Agent 页签，保留历史且禁止归档最后 1 个活跃页签（Phase 31 规划） |
| | `router.session.restore_agent` | `mutate` | 30s | 恢复已归档的 Agent 页签回活跃页签栏（Phase 31 规划） |
| | `router.session.relay` | `mutate` | **300s** | 将来源页签近期输出包裹隔离标签转交目标页签执行（Phase 31 规划） |
| **Agent 通信** | `router.comm.ask` | `mutate` | **300s** | 同步派发任务给普通会话并等待回执；超时平滑降级返回 `{ ok: true, status: 'running-async', dispatchId }`，待审批短路返回 `waiting-approval` |
| | `router.comm.send` | `mutate` | 30s | 异步派发任务，立即返回 `dispatchId`；支持 `deliverBackToRouter: true` 完成后回写源路由 Mailbox |
| | `router.comm.broadcast` | `mutate` | **300s** | 并发向多个工作区/普通会话派发任务（支持 `concurrency` 与 `waitMode: 'all' \| 'any' \| 'none'`），超时部分降级为 `running-async` |
| | `router.comm.wait` | `read` | **300s** | 等待一个或多个异步 `dispatchId` 完成并收集回执；到期未完平滑返回未完成 `dispatchId` 列表 |
| | `router.comm.read_mailbox` | `read` | 30s | 读取并消费当前路由（及指定会话）收件箱中的未读消息与异步回执 |
| | `router.comm.delegate_router` | `mutate` | **300s** | 在 `delegateToRouterIds` 白名单内向另一路由转交任务（强制 `visitedRouterIds` 防环；目标满载时不阻塞等待） |
| **触发器自管理** | `router.trigger.list_providers` | `read` | 30s | 列出所有内置与已安装插件注册的触发器类型、事件清单及 `configSchema` |
| | `router.trigger.list` | `read` | 30s | 查看当前路由名下的触发器实例及实时状态（`active / paused / error`、命中数、最近错误） |
| | `router.trigger.create` | `mutate` | 30s | 经 Zod Schema 与 `ScopeGuard` 校验后创建并立即启动触发器（如搜索一句话挂载 `git.local` / `github.repo`） |
| | `router.trigger.update` | `mutate` | 30s | 更新已有触发器的订阅事件、配置参数、防抖/冷却或 `promptTemplate` |
| | `router.trigger.toggle` | `mutate` | 30s | 启用或暂停当前路由名下的指定触发器 |
| | `router.trigger.delete` | `mutate` | 30s | 停止并移除指定触发器及其游标状态 |
| | `router.trigger.probe` | `read` | 30s | 立即探测一次触发器连通性/当前状态（支持 `dryRun: true` 仅检测不触发路由） |
| **审批与通知** | `router.approval.list` | `read` | 30s | 查询范围内子会话当前阻塞的待审批请求列表 |
| | `router.notify.user` | `read` | 30s | 向主屏顶部下拉通知窗推送或按 `dedupeKey` 原地更新路由通知（支持 `transient` / `persistent`、快捷动作与会话跳转，详见 [`15-路由通知中心与顶部下拉通知窗.md`](./15-路由通知中心与顶部下拉通知窗.md)） |
| | `router.notify.list` | `read` | 30s | 查询当前路由自身发出的活跃或近期通知（严格按 `routerId` 隔离，Phase 30 规划） |
| | `router.notify.dismiss` | `read` | 30s | 主动撤回或关闭当前路由自身挂出的长期/活跃通知（Phase 30 规划） |

### 4.3 工具超时取消联动（修复假失败与重复派发）
在 `runBuiltinLoop`（`packages/builtin-plugins/src/plugin-agent/host.ts`）中重构 `withTimeout`：
- 为每次工具调用派生独立的 `toolAbortController`，同时监听父级 `run.controller.signal` 与工具超时定时器；
- 超时时立即触发 `toolAbortController.abort()`（确保取消底层等待监听或外部请求），并将该子 `signal` 传入 `AgentToolContext.signal`；
- 对于 `router.comm.ask / wait / broadcast`，长等待窗口（默认 `300_000ms`，可由参数 `waitTimeoutMs` 覆盖）到达后**不抛超时异常**，而是在保留后台任务继续追踪的前提下返回 `{ ok: true, status: 'running-async', dispatchId }`，防止路由模型误判失败后重复派发。

### 4.4 反向工具（`worker` 可见）
- `session.report_to_router`（`visibility: 'worker'`，仅当会话存在 `parentRouterId` 或当前回合携带 `correlationId` 时注入）：允许 `builtin` 子会话主动向发起路由（精确投递到 `fromRouterSessionId` 或路由 Mailbox）上报阶段进度、请求跨工作区协助或提交阻塞说明。

---

## 五、 通信机制（`AgentCommBus`）

### 5.1 统一通信信封（`AgentCommEnvelope`）
```ts
export interface AgentCommEnvelope {
  dispatchId: string
  correlationId: string
  traceId: string
  depth: number
  visitedRouterIds: string[]              // 跨路由防环集合（无 triggerId 的搜索/委托同样生效）
  trustLevel: 'trusted-user' | 'untrusted-trigger' // 污点等级随 traceId 向子会话传播
  fromRouterId: string
  fromRouterSessionId: string             // 精确绑定源路由会话（支撑 per-trigger / per-correlation 唤醒）
  targetKind: 'session' | 'router'
  targetId: string
  workspaceId?: string
  mode: 'sync-ask' | 'async-send' | 'broadcast' | 'delegate'
  prompt: string
  busyPolicy: 'queue' | 'reject' | 'interrupt'
  onApproval: 'return-pending' | 'wait'
  deliverBackToRouter: boolean
  status:
    | 'queued'
    | 'running'
    | 'waiting-approval'
    | 'completed'
    | 'error'
    | 'cancelled'
    | 'interrupted'
    | 'timeout'
  resultText?: string
  error?: string
  pendingApprovalId?: string
  createdAt: number
  updatedAt: number
}
```

### 5.2 单会话串行排队（Per-Session Turn Queue）与短路
为现有 `AgentService.sendMessage` 补齐按 `sessionId` 粒度的运行串行队列，避免多路由或用户同时写入同一会话造成上下文错乱：
- `'queue'`（默认）：排队等待当前 Run 结束后按 FIFO 执行；
- `'reject'`：立即返回 `{ ok: false, code: 'SESSION_BUSY', activeRunId }`，由路由决定新建会话或换路；
- `'interrupt'`：中止当前 Run 后接管（仅允许中止同一路由发起的 Run，否则需审批）；
- **`waiting-approval` 短路**：若目标会话当前活跃 Run 已处于 `waiting-approval` 且调用方采用 `onApproval: 'return-pending'`，不将其压入队列干等，而是立即返回 `{ ok: true, status: 'waiting-approval', activeRunId, pendingApprovalId }` 并附带审批摘要，避免补充指令把路由挂死到超时。

### 5.3 死锁防护矩阵
1. **禁止自我派发与路由会话直连**：`ScopeGuard` 强制禁止 `router.comm.ask / send / broadcast` 以任何 `sessionKind === 'router'` 的会话为目标；
2. **跨路由环检测**：`router.comm.delegate_router` 入口校验 `!visitedRouterIds.includes(targetRouterId)` 且 `depth < maxDelegationDepth`，命中即返回 `{ ok: false, code: 'CYCLE_DETECTED' }`；
3. **满载不互等**：`delegate_router` 发现目标路由已达 `maxConcurrentRuns` 时**禁止同步阻塞等待**（消除并发双 Trace A↔B 交叉死锁），直接异步入队并返回 `{ ok: true, status: 'queued-async', dispatchId }`（或按参数返回 `ROUTER_BUSY`）。

### 5.4 三种通信模式与回执投递
1. **同步问答（`router.comm.ask`）**：
   - 发送带 `provenance`、`correlationId`、`traceId`、`trustLevel` 的消息，监听目标 `runId` 的 `agent:event` 直至终态；
   - 子会话卡审批且 `onApproval === 'return-pending'` 时立即返回 `{ ok: true, status: 'waiting-approval', approvalId, summary }`；
   - 用户取消路由 Run 时，通过派生 `AbortSignal` 级联中止其同步等待中的子 Run。
2. **异步派发 + Mailbox 不可丢弃唤醒（`router.comm.send`）**：
   - 适用于长耗时任务（如委托 `opencode` / `agy` / `dsh` / `paseo` 在代码仓库中执行重构）；
   - 记录持久化到 `userdata/agent/router-dispatches.json`；子会话终态时按 `fromRouterSessionId` 写入源路由 Mailbox；
   - **回执豁免 `drop`**：路由配置中的 `limits.queuePolicy: 'drop' | 'coalesce'` **仅作用于外部新 `TriggerEvent`**；已完成子会话的 Mailbox 回执唤醒**永不丢弃**，路由忙碌时留在队列中，待空闲后合并批处理消费全部未读回执并恢复 `fromRouterSessionId` 上下文（若原会话已删除则回退到路由默认会话或持久化记录）。
3. **反向通信（Worker → Router）**：
   - **`builtin` 会话**：通过 `session.report_to_router` 直接投递进源路由 Mailbox；
   - **外部 ACP 代理（`opencode` / `agy` / `dsh`）**：一期基于终态 `run-done` 输出无侵入回传，后续预留宿主内置 Loopback MCP Server 暴露 `session.report_to_router` 实现对等双向通信。

### 5.5 启动孤儿对账、容量淘汰与急停（Panic Hatch 联动）
- **启动对账（Startup Reconciliation）**：`AgentService` 的 `activeRuns` / `pendingApprovals` 为纯内存态，进程重启后无法续接。`AgentRouterService` 初始化时扫描 `router-dispatches.json`，将所有非终态记录（`queued / running / waiting-approval`）统一收敛为 `status: 'interrupted'` 并写入 Mailbox 提示（绝不自动重放有副作用的任务）。
- **容量淘汰**：`router-dispatches.json` 终态记录最多保留最近 **500 条**，避免原子全量写盘随时间退化。
- **审批绝不穿透绕过**：子会话内部触发的任何 `dangerous` 工具（`config.patch`、`os.close_window`、`plugin.destroy` 等）始终保留逐次人工审批。
- **逃生舱与退出急停**：由于硬件级逃生舱（`Ctrl + Alt + Shift + Esc`）执行 `activatePanicHatch()` 时不会销毁 Cordis Context（`ctx.effect` 不会运行），必须在 `packages/host-kernel/src/bootstrap.ts` 的 `activatePanicHatch()` 与 `performFullShutdownCleanup()` 中显式调用 `hostCtx?.get('agentRouter')?.emergencyStop()`（并同步由 `AgentService.emergencyStopAndCleanup()` 兜底通知），确保逃生舱激活后所有 `git.local` / `github.repo` 与插件触发器立即停火、排队清空且活跃路由与子 Run 级联中止。

---

## 六、 Hook 埋点与可插拔触发器架构

### 6.1 六个标准 Hook 埋点（宿主 Cordis 插件专用，零开销空转）

| Hook 点 | 触发时机 | 返回控制语义 | 典型扩展用途 |
| :--- | :--- | :--- | :--- |
| `router:before-trigger` | 触发器产出 `TriggerEvent` 后、匹配路由前 | `'continue' \| 'drop' \| { patchEvent }` | 去重、过滤、载荷补全、限流 |
| `router:before-route` | 命中候选路由后、启动路由 Run 前 | `'continue' \| 'drop' \| { overrideRouterIds }` | 优先级调整、重定向、预算拦截 |
| `router:before-dispatch` | 路由调用 `router.comm.*` 向子会话发消息前 | `'continue' \| 'block' \| { patchPrompt }` | 注入工作区规范、脱敏、合规校验 |
| `router:after-dispatch` | 子会话返回回执后 | `void` | 结果加工、审计落盘、指标采集 |
| `router:after-run` | 路由整轮运行完成后 | `void` | 外部渠道回传（飞书 / Slack / 邮件等插件） |
| `router:on-error` | 触发器报错、路由运行失败或派发失败时 | `void` | 告警通知、降级处理 |

- **宿主专用边界**：上述同步拦截/改写 Hook **仅通过 `ctx.agentRouter.registerHook(hook): () => void` 向宿主（Tier 0）Cordis 插件开放**，不在 `DeskPluginManifest` 中声明 `routerHooks`，避免跨进程向沙箱插件做同步拦截往返。
- 按 `priority` 降序依次执行，内置单 Hook 超时保护与异常隔离（单个 Hook 抛错仅记日志，不拖垮主链路）；无 Hook 注册时直接短路返回，零额外开销。

### 6.2 统一触发器协议（`TriggerProviderSpec` 与 `TriggerInstanceConfig`）
```ts
export interface TriggerEvent {
  eventId: string                     // 幂等去重 ID
  triggerId: string                   // 触发器实例 ID
  providerType: string                // 内置 'git.local' | 'github.repo' 或插件 'plugin.<id>.<name>'
  eventName: string                   // 如 'commit' | 'pr-opened'
  source: 'builtin' | 'plugin'
  pluginId?: string
  trustLevel: 'trusted-user' | 'untrusted-trigger'
  ts: number
  workspaceId?: string
  routerId?: string                   // 指定投递目标路由（缺省按 trigger.routerId）
  dedupeKey: string
  traceId: string
  depth: number
  summary: string                     // 人类可读摘要
  payload: Record<string, unknown>
}

export interface TriggerProviderSpec {
  type: string
  source: 'builtin' | 'plugin'
  pluginId?: string
  label: string
  description: string
  trustLevel: 'trusted-user' | 'untrusted-trigger' // github.repo 与第三方插件固定为 untrusted-trigger
  events: Array<{ name: string; label: string; description?: string }>
  configSchema: Record<string, unknown>  // JSON Schema：UI 动态表单 + 工具自省（内置另附 Zod 权威校验）
  payloadSchema?: Record<string, unknown>
}

export interface TriggerInstanceConfig {
  id: string
  routerId: string
  providerType: string
  name: string
  enabled: boolean
  events: string[]
  config: Record<string, unknown>
  workspaceId?: string
  promptTemplate?: string
  debounceMs?: number
  cooldownMs?: number
  once?: boolean
  expiresAt?: number
  createdAt: number
  updatedAt: number
}

export interface TriggerProviderRuntime {
  spec: TriggerProviderSpec
  startInstance(instance: TriggerInstanceConfig, emit: TriggerEmitFn, helpers: TriggerRuntimeHelpers): Promise<void>
  stopInstance(triggerId: string): Promise<void>
  probe?(instance: TriggerInstanceConfig): Promise<{ ok: boolean; summary: string; details?: unknown; error?: string }>
}
```

### 6.3 六阶段触发调度管线与防注入污点钳制（`RouterHookEngine`）
```text
TriggerProvider 产出 TriggerEvent
  1. 执行宿主 router:before-trigger Hook（过滤 / 补充 / 拦截）
  2. 防环与速率守卫：depth >= maxDelegationDepth、visitedRouterIds 命中、或超过 maxTriggersPerMinute -> 拦截并记审计日志
  3. 规则匹配与 Scope 预过滤：校验关联路由 enabled、事件在订阅列表中、workspaceId 符合路由 ScopeGuard
  4. 去重 / 防抖 / 冷却：按 dedupeKey + debounceMs / cooldownMs 合并突发事件；once 触发器命中后自动置为 disabled
  5. 执行宿主 router:before-route Hook + 渲染提示词（随机 Nonce XML 边界 + 转义闭合标签）
  6. 污点降权 + 并发排队运行路由（受 maxConcurrentRuns / queuePolicy 控制）-> 终态触发 router:after-run / router:on-error
```

- **随机 Nonce 提示词边界**：每次渲染外部事件载荷均生成独立随机 `nonce`：
  ```xml
  <trigger_event nonce="a9f3c1e7b204">
  ...已转义内部同名 <trigger_event / </trigger_event 标签的 JSON 载荷...
  </trigger_event nonce="a9f3c1e7b204">
  ```
- **外部不可信触发源污点钳制**：来自网络（如 `github.repo`）或第三方沙箱插件的触发事件默认携带 `trustLevel: 'untrusted-trigger'`，该 `traceId` 下的路由 Run 及所有派生的子会话 Run，有效 `approvalPolicy` **最高钳制为 `'balanced'`**——即使全局或路由配置了 `'trusted'`，首次执行任何 `mutate` 工具（包括 `router.comm.send / ask` 驱动 `opencode / agy / dsh`）也必须经人工审批确认。

### 6.4 沙箱插件触发器双向桥接（打通 Tier 1 / Tier 2 可接入状态）
对齐现有 `DeskPluginManifest` 与 `SandboxHostService` 架构，**不依赖沙箱插件反向注册 `gateway.expose` RPC**，而是走完整的双向消息桥：

1. **权限与清单扩展（`packages/shared/src/manifest.ts`）**：
   - `PLUGIN_PERMISSIONS` 新增：`'router.trigger.emit'`、`'router.read'`、`'router.manage'`；
   - 同步补齐 `SENSITIVE_PERMISSIONS`（全部加入敏感权限确认集合）与 `PERMISSION_LABELS`；
   - `agentTools[].visibility?: 'all' | 'worker' | 'router'`；
   - 新增 `routerTriggers?: PluginRouterTriggerDeclaration[]`（含 `name / label / description / events / configSchema / payloadSchema`）；**不**在 `manifest.ts` 中加入 `routerHooks`。
2. **宿主 → 沙箱下行命令通道（`action: 'start' | 'stop' | 'probe'`）**：
   - 消息结构：`{ type: 'trigger:command', reqId?, triggerId, providerType, action, config?, events? }`
   - **Tier 1（`iframe`）**：`SandboxHostService` → `IframeSlot`（`postMessage`）→ `protocol.ts` 内置 shim → `window.superagent.router.onTriggerCommand(handler)`；
   - **Tier 2 前端（`WebContentsView`）**：`webContents.send('sandbox:trigger-command', payload)` → `sandbox-preload.ts` → `window.superagent.router.onTriggerCommand(handler)`；
   - **Tier 2 后端（`utilityProcess`）**：`worker.postMessage({ type: 'trigger:command', ... })` → `tier2-worker.ts` 扩展 `superagentHost.onTriggerCommand(handler)`（注意 `utilityProcess` 启动带 `--permission --allow-fs-read=<workerDir>`，默认无文件系统与子进程权限，适合网络/定时器/纯逻辑触发源）。
3. **沙箱 → 宿主上行通道**：
   - `rpc-protocol.ts` 中 `SandboxBridge`、`sandbox-preload.ts` 与 `protocol.ts` shim 统一暴露 `router` 命名空间：
     - `emitTrigger(payload)`（校验 `'router.trigger.emit'` 权限，且强制校验 `providerType` 归属当前 `pluginId`，自动打上 `trustLevel: 'untrusted-trigger'`）；
     - `replyTriggerCommand(reqId, result)`（回传 `start / stop / probe` 结果）；
     - `listTriggers()` / `getStatus()`（校验 `'router.read'` 权限）。
   - `tier2-worker.ts` 通过 `parentPort.postMessage({ type: 'router:emitTrigger' | 'router:replyTriggerCommand', ... })` 对接 `SandboxHostService` 同一门禁逻辑。
4. **生命周期自动同步**：
   - `AgentRouterService` 监听 `ctx.on('sandbox:status-changed')`，自动将启用中插件声明的 `routerTriggers` 同步注册为 `plugin.<pluginId>.<name>`；插件禁用、熔断或卸载时自动下发 `stop`、注销 Provider 并清理挂起 `reqId`。
   - 广播 `router:updated`、`router:event`、`router:status` 到 IPC Gateway，便于后续通过 `edge-dock` 顶部下拉抽屉或桌面挂件制作「路由调度台 / 事件流监控面板」。

---

## 七、 首期内置触发器规范

### 7.1 本地 Git 仓库触发器（`git.local`）
- **定位**：监控绑定工作区的 `rootPath` 或显式 `repoPath`（均强制通过 `ScopeGuard` 的 Windows `realpath` 校验；`trustLevel: 'trusted-user'`）。
- **参数校验**：使用 `zod` Schema 权威校验（强制 `workspaceId` 与 `repoPath` 至少其一有效），并导出 JSON Schema 供 LLM 工具与设置 UI 使用。
- **支持事件（`events`）**：
  - `commit`：`HEAD` 提交 SHA 变化（新提交 / pull / rebase / amend）
  - `branch-switch`：当前检出分支名称变化
  - `merge-conflict`：出现合并或变基冲突（检测 `MERGE_HEAD` / `REBASE_HEAD` / 冲突状态）
  - `tag-created`：本地新增 Git Tag
  - `status-dirty`：工作区存在未提交改动（默认不勾选，避免编码过程高频触发）
- **Windows 实操与 Worktree 兼容要点**：
  - **零锁争抢**：执行 `git status` 等命令必须携带 `GIT_OPTIONAL_LOCKS=0` 环境变量（或 `--no-optional-locks`），防止与用户 `git commit / rebase` 争抢 `.git/index.lock`；
  - **零控制台闪烁**：Windows 下 `execFile('git', ...)` 必须显式传入 `windowsHide: true` 与超时强杀（默认 `5000ms`）；
  - **Worktree 双目录监听**：通过 `git rev-parse --git-dir --git-common-dir` 同时解析两个路径，监听 `gitdir`（`HEAD`、`MERGE_HEAD`、`REBASE_HEAD`）与 `commondir`（`refs/heads`、`refs/tags`、`packed-refs`），避免 Worktree 下漏检 `tag-created` 等事件；
  - **轮询兜底**：默认 `watchGitDir = true` + `pollIntervalMs = 15000`（最小 `3000`）兜底 `packed-refs` 与网络盘。
- **防误爆与幂等**：首次启动仅采集基线快照写入 `userdata/agent/trigger-state.json`（不回放历史提交）；`dedupeKey = git.local:<triggerId>:<eventName>:<headSha|branch|tag>`，默认 `debounceMs = 1000`。
- **可测性**：支持注入命令执行器/文件系统适配器，单测使用真实临时 Git 仓库（含 worktree 场景）验证。

### 7.2 GitHub 仓库触发器（`github.repo`）
- **定位**：通过 GitHub REST API 轮询监控指定仓库活动，零外部依赖（复用 Node 内置 `fetch`），**固定标记 `trustLevel: 'untrusted-trigger'`**。
- **端点聚合与配额保护**：
  - 优先聚合轮询 **`GET /repos/{owner}/{repo}/events?per_page=30`**（仅 1 次请求）覆盖 `push`、`pr-opened`、`pr-updated`、`issue-opened`、`issue-comment`、`release-published`；
  - 仅在订阅了 `workflow-failed` 时额外请求 **`GET /repos/{owner}/{repo}/actions/runs?status=failure&per_page=10`**（合计最多 2 个端点）；
  - 所有请求自动携带 `ETag` / `If-None-Match`（命中 `304 Not Modified` 不消耗配额），解析 `X-RateLimit-Remaining` / `X-RateLimit-Reset` 并在受限时自动退避；
  - `authMode: 'anonymous'`（60 次/小时/IP）下强制 `pollIntervalMs >= 300_000`（5 分钟）；`'gh-cli'`（默认）与 `'token-env'` 默认 `60_000`（最小 `15_000`）。
- **鉴权容错**：
  - `'gh-cli'` 动态调用 `gh auth token`（Windows 下同样传 `windowsHide: true`）并内存缓存、绝不落盘明文；收到 HTTP **`401`** 时自动失效缓存并重取一次；
  - `'token-env'` 读取指定环境变量（如 `GITHUB_TOKEN`）；
  - 网络断开、`gh` 未登录、404 或鉴权失败仅将该实例置为 `error` 并记录 `lastError`，不影响宿主及其他触发器。
- **防误爆与幂等**：首次启动仅记录各端点 `ETag` 与最新事件游标至 `trigger-state.json`（不重放历史事件）；`dedupeKey = github.repo:<owner>/<repo>:<eventName>:<entityId>:<updatedAt>`。
- **可测性**：支持注入 `fetchFn` 与 `tokenProvider` 进行完整单元测试。

---

## 八、 文件落盘与实施计划

### 8.1 新增文件清单
| 文件路径 | 职责 |
| :--- | :--- |
| `packages/shared/src/router.ts` | 路由配置、Scope、Trigger Provider/Instance、Hook 点、通信信封（含 `fromRouterSessionId / visitedRouterIds / trustLevel`）与事件协议 |
| `packages/builtin-plugins/src/plugin-agent/router/store.ts` | `RouterStore`（`routers.json` / `triggers.json` / `trigger-state.json` / `router-dispatches.json` 原子持久化 + 启动孤儿对账 + 500 条终态淘汰） |
| `packages/builtin-plugins/src/plugin-agent/router/scope-guard.ts` | `ScopeGuard`（Windows `realpath` / junction 校验 + 禁止操作 `sessionKind === 'router'`） |
| `packages/builtin-plugins/src/plugin-agent/router/hook-engine.ts` | `RouterHookEngine`（6 个宿主 Hook 切面执行器 + 随机 Nonce 防注入渲染 + 污点降权 + 6 阶段触发调度管线） |
| `packages/builtin-plugins/src/plugin-agent/router/comm-bus.ts` | `AgentCommBus`（同步 Ask、异步 Dispatch、Mailbox 不可丢弃批处理唤醒、满载防死锁、级联取消、反向回报） |
| `packages/builtin-plugins/src/plugin-agent/router/trigger-registry.ts` | `TriggerProviderRegistry` + 沙箱插件 `routerTriggers` 双向适配器同步 |
| `packages/builtin-plugins/src/plugin-agent/router/triggers/git-local.ts` | `git.local` 内置触发器（`GIT_OPTIONAL_LOCKS=0`、`windowsHide: true`、worktree 双目录监听、Zod 校验） |
| `packages/builtin-plugins/src/plugin-agent/router/triggers/github-repo.ts` | `github.repo` 内置触发器（`/events` 聚合 + 按需 `/actions/runs`、`ETag 304`、匿名 5m 下限、401 刷新 `gh` token） |
| `packages/builtin-plugins/src/plugin-agent/router/router-tools.ts` | 全部 `router.workspace.* / session.* / comm.* / trigger.* / approval.* / notify.*` 工具注册（含长超时与 `running-async` 降级） |
| `packages/builtin-plugins/src/plugin-agent/router/service.ts` | `AgentRouterService`（Cordis `ctx.agentRouter`、RPC 暴露与急停清理） |
| `tests/phase13-agent-router.test.ts` | 端到端单测矩阵（覆盖全部 P0/P1/P2 边界） |

### 8.2 修改文件清单
- `packages/shared/src/index.ts`：导出 `./router`
- `packages/shared/src/agent.ts`：`AgentWorkspace` / `AgentSessionMeta` / `AgentSessionMessage` / `AgentRoleBinding` 增量字段
- `packages/shared/src/manifest.ts`：新增 `router.trigger.emit / router.read / router.manage` 权限并同步更新 **`SENSITIVE_PERMISSIONS`** 与 **`PERMISSION_LABELS`**；新增 `agentTools[].visibility` 与 `routerTriggers`（**不包含 `routerHooks`**）
- `packages/shared/src/rpc-protocol.ts`：扩展 `SandboxBridge.router` 与 `IframeToHostMessage` / `HostToIframeMessage` 触发器双向帧类型
- `packages/preload/src/sandbox-preload.ts`：为 Tier 2 渲染视图暴露 `window.superagent.router`（`emitTrigger / replyTriggerCommand / onTriggerCommand / listTriggers / getStatus`）
- `packages/host-kernel/src/services/protocol.ts`：为 Tier 1 `iframe` shim 同步暴露 `window.superagent.router`
- `packages/client-shell/src/compositor/iframe-slot.tsx`：转发 Tier 1 `trigger:command` 下行与 `router:*` 上行消息
- `packages/host-kernel/src/workers/tier2-worker.ts`：扩展 `parentPort` 与 `superagentHost` 支持 `trigger:command` / `router:emitTrigger` / `router:replyTriggerCommand`
- `packages/host-kernel/src/services/sandbox-host.ts`：在 `handlePluginCall` 中打通 `router.emitTrigger / replyTriggerCommand / listTriggers / getStatus` 权限与归属校验，并支持下发 `trigger:command`
- `packages/host-kernel/src/types.ts`：新增 `AgentRouterServiceContract`、Cordis `ctx.agentRouter` 与 `router:*` 事件、扩展 `AgentTool` / `AgentToolContext`
- `packages/host-kernel/src/bootstrap.ts`：在 `activatePanicHatch()` 与 `performFullShutdownCleanup()` 中显式调用 `hostCtx?.get('agentRouter')?.emergencyStop()`
- `packages/builtin-plugins/src/plugin-agent/session-store.ts`：`extractMeta / createSession / appendMessage` 持久化 `sessionKind / routerId / parentRouterId / tags / provenance`
- `packages/builtin-plugins/src/plugin-agent/tool-registry.ts`：支持按 `visibility` 与最小权限 `toolPolicy`（默认 `['router.*']`）过滤工具，并与 Zod 校验协同
- `packages/builtin-plugins/src/plugin-agent/host.ts`：单会话串行排队锁（含 `waiting-approval` 短路）、per-tool `AbortController` 超时联动、`agents.searchAgent` 深合并、按 `sessionKind === 'router'` 路由与搜索转发、`session.report_to_router` 支持
- `packages/builtin-plugins/src/plugin-agent/WorkspaceSidebar.tsx`：过滤后台 `sessionKind === 'router'` 会话，隔离展示持久化搜索主路由并禁用普通移动操作
- `packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx`：搜索态不预建孤儿会话、设置页 `agents` 标签页路由绑定/管理 UI 与触发器管理、消息 `provenance` 来源标签
- `packages/builtin-plugins/src/host.ts`：在 `AgentService` 之后注册 `AgentRouterService`

### 8.3 分阶段里程碑与验证矩阵
1. **Phase 13.1（契约 + 存储 + Scope + 通信 + 工具）**：落地 `router.ts`、`RouterStore`（含孤儿对账与 500 条淘汰）、`ScopeGuard`（含 Windows realpath/junction 防逃逸与禁止操作路由会话）、Per-Session Turn Queue（含 `waiting-approval` 短路）、per-tool 超时取消联动、`AgentCommBus`（含 `fromRouterSessionId` / `visitedRouterIds` / 满载防互等 / Mailbox 不可丢弃）及 `router.*` 工具；单测覆盖越权拦截、自我派发/环死锁拒绝、长等待 `running-async` 降级与启动对账。
2. **Phase 13.2（宿主 Hook 埋点 + 沙箱双向触发器桥 + `git.local` / `github.repo`）**：落地 `RouterHookEngine`（随机 Nonce 边界 + 外部污点审批降权到 `balanced`）、`TriggerProviderRegistry`、`router.trigger.*` 自管理工具、`git.local`（`GIT_OPTIONAL_LOCKS=0` + worktree 双目录）与 `github.repo`（`/events` 聚合 + `ETag 304` + 匿名 5m + 401 token 刷新），并打通 `manifest.ts / rpc-protocol.ts / sandbox-preload.ts / protocol.ts / iframe-slot.tsx / tier2-worker.ts / sandbox-host.ts`；单测覆盖 6 个 Hook 切面容错、污点钳制、沙箱触发器启停/熔断清理、临时 Git worktree 与 mock GitHub API。
3. **Phase 13.3（搜索入口接入 + Panic Hatch + 侧栏隔离与设置 UI）**：接通 `role: 'search'` 与 `sessionKind === 'router'` 追问身份锁定、`AgentPanel` 无孤儿会话提交流程、`agents.searchAgent` 深合并、`WorkspaceSidebar` 路由会话隔离、`bootstrap.ts` Panic Hatch 联动停止触发器，以及路由/触发器管理界面与消息来源标签；全量通过 `pnpm typecheck && pnpm build && pnpm test`。
