# 07. 智体 Agent 架构

> 返回总览：[`设计方案.md`](./设计方案.md)

## 一、 定位重塑：废除独立「AI 造物台」，收敛为统一桌面智体（`ctx.agent`）

在当前基线中，AI 能力分散在三处：`ctx.llm`（单轮非流式调用）、独立的「AI 造物台」面板（`plugin-ai-creator` / `AiCreatorPanel`）以及 Spotlight 中未接后端的「与智体对话」占位视图。本规范统一收敛为单一桌面智体（`plugin-agent`，提供 `ctx.agent` 能力接缝）：

### 1. 移除与收编边界

| 类别 | 模块 / 入口 | 处置方案 |
| :--- | :--- | :--- |
| **移除（不再独立存在）** | `AiCreatorPanel.tsx` 独立面板、顶栏「AI 造物」菜单、托盘「AI 造物台」项、Spotlight 造物指令、`plugin-ai-creator` 独立服务 | 彻底下线，避免多套 AI 入口割裂上下文与模型配置 |
| **保留并收编为 Agent 内置工具** | `JitCompilerService`（内存 `esbuild` JIT）、`TrialSandboxRunner`（1500ms 试挂载观察窗）、3 轮自动自愈循环 | 封装为 `widget.create` / `widget.modify` / `widget.repair` / `widget.get_source` 工具，由 `ctx.agent` 统一编排调用 |
| **保持独立基础设施** | `InspectHostService`（运行时自省）、`ConfigPatchService`（原子配置）、`SandboxHostService`（三级沙箱） | 作为 Agent 的环境感知与执行底座复用 |

### 2. 统一交互入口

1. **Spotlight 直达（`Alt + Space` → `Ctrl + Enter`）**：从搜索态携带当前输入平滑切入统一智体对话视图。
2. **顶栏「智体」菜单**：替代原「AI 造物」，展示运行中旋转指示与待审批角标（即使关闭浮层，后台运行态仍可见）。
3. **全局直达快捷键（`Alt + A`）**：由打开造物台改为直接唤出/收起统一智体对话视图。
4. **上下文快捷跳转**：挂件标题栏「魔改」按钮、熔断卡片「由 AI 修复」按钮改为打开统一智体对话并预填目标 `pluginId` 上下文，自动引导调用 `widget.modify` / `widget.repair` 工具。

---

## 二、 LLM 底座升级（`ctx.llm` v2：基于 Vercel AI SDK 的流式与 Tool Calling）

保持现有 `chat(messages, options?)` 向后兼容，优先基于成熟库重构底层推理与传输实现，避免手写 SSE 解码、分片聚合与重试状态机：

### 1. 选型与隔离边界（优先复用成熟库）

- **底层 SDK**：在 `packages/builtin-plugins/src/plugin-llm-router/` 内引入 **Vercel AI SDK**（`ai` + `@ai-sdk/openai-compatible`），替代手写 `fetch`、SSE 行解析、`tool_calls` 分片拼接与 `429`/`5xx` 退避重试逻辑。
- **Provider 映射**：现有的 `deepseek` / `openai` / `ollama` / `custom` 统一通过 `createOpenAICompatible({ name, baseURL, apiKey })` 接入；后续按需零侵入扩展原生 provider 包（如 `@ai-sdk/anthropic`、`@ai-sdk/google`、`@ai-sdk/deepseek`）以获得原生思考流或缓存特性，上层无需感知差异。
- **能力接缝隔离**：`ctx.llm`（`LlmServiceContract`）与 `packages/shared` 保持为**薄内部契约层**，绝不向 `packages/shared`、渲染进程或第三方插件泄露 `ai` / `@ai-sdk/*` 类型。
- **工程兼容性约束**：
  - 仓库使用 `zod ^4.6.7`：需锁定支持 Zod v4 / Standard Schema 的 `ai` SDK 版本，并在 `ctx.llm` 工具边界优先使用 AI SDK 的 `jsonSchema(...)` 包装 `ToolRegistry` / MCP 的原始 JSON Schema，避免 `zod-to-json-schema` 大版本冲突。
  - 主进程由 `electron.vite.config.ts` 以 `format: 'cjs'` + `externalizeDeps` 构建：Phase 9.1 需验证 `ai` / `@ai-sdk/*` 在 Electron CJS 主进程中的加载方式（如遇到 ESM-only 包，通过 `externalizeDeps.exclude` 打包内联或动态 `import()` 处理）。

### 2. 结构化消息与工具定义（项目自有契约）

```ts
export interface LlmToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string // JSON 字符串，执行前经 Schema 校验
  }
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  toolCalls?: LlmToolCall[]
  toolCallId?: string
  name?: string
}

export interface LlmToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown> // JSON Schema
  }
}

export interface LlmStreamCallbacks {
  onDelta?: (text: string) => void
  onReasoningDelta?: (text: string) => void
  onToolCallDelta?: (index: number, patch: Partial<LlmToolCall>) => void
  onUsage?: (usage: { promptTokens: number; completionTokens: number; totalTokens: number }) => void
}
```

### 3. `LlmServiceContract` 扩展与接入细节

- 保留 `chat(messages, options?): Promise<string>`。
- 新增 `chatStream(req: { messages: LlmMessage[]; tools?: LlmToolDefinition[]; temperature?: number; model?: string }, callbacks: LlmStreamCallbacks, signal?: AbortSignal): Promise<{ content: string; reasoning?: string; toolCalls: LlmToolCall[]; finishReason?: string }>`:
  - **控制权归属（不绕过审批自动执行）**：调用 `streamText({ model, messages, tools, temperature, abortSignal, maxRetries })` 时，通过 `tool({ description, inputSchema: jsonSchema(def.function.parameters) })` 注册工具定义且**不传 `execute` 回调**；由 `ctx.agent` 独占步进 ReAct 循环、参数校验、三级权限审批暂停与超时截断。
  - **流式消费**：遍历 `result.fullStream`，将 `text-delta`、`reasoning-delta`、`tool-input-start` / `tool-input-delta` / `tool-call` 与 `finish`（含 `usage`）映射为 `LlmStreamCallbacks` 与返回值。
  - **取消与重试**：将 `signal` 透传给 `streamText` 的 `abortSignal`，用户点击停止或触发逃生舱时立即中断底层流；通过 SDK 内置 `maxRetries` 负责 `429` / `5xx` 指数退避重试（可被 `signal` 取消）。
- **离线演示 `mock-demo` 升级**：继续保留在 `ctx.llm` 接缝之后（可基于 AI SDK 测试/Mock `LanguageModel` 或轻量本地异步生成器实现），支持分片流式文本输出与确定性 Tool Call 模拟（如 `os.list_windows`、`widget.create` 含自愈演示分支），保证免 Key 体验与自动化测试完整可用。

---

## 三、 Agent 执行引擎（`ctx.agent`：ReAct / Tool-Use 循环与后台运行态）

内置 Cordis 服务插件 `packages/builtin-plugins/src/plugin-agent/` 提供 `ctx.agent`（`AgentServiceContract`），驱动多步工具编排：

### 1. 执行循环（默认 `maxSteps = 12`）

1. **上下文组装**：
   - 系统提示词（角色约束、风险规则、工具使用规范）；
   - `InspectHostService` 精简桌面快照（受管显示器列表、当前前台窗口、已装插件 ID/状态与主题 Preset，控制 Token 预算）；
   - 按相关性召回的长期记忆条目（`memory.json`）；
   - 压缩后的当前会话历史。
2. **流式推理与工具分派**：
   - 调用 `ctx.llm.chatStream(...)` 或已选外部 `AgentRuntimeAdapter`；
   - 若返回 `toolCalls`，逐项执行：**参数 Zod/JSON Schema 校验 → 三级权限审批 → 带超时的工具执行 → 输出截断（单条默认上限 16 KB）**；
   - 将工具结果作为 `role: 'tool'` 消息追加回循环，进入下一步推理。
3. **防死循环守卫**：
   - 若连续 2 次以相同工具名与规范化参数调用失败，注入纠错提示要求模型更换策略或向用户说明阻塞原因，避免耗尽步数与 Token。
4. **事件流（`agent:event`）**：
   - 统一推送 `text-delta`、`reasoning-delta`、`tool-call`、`approval-required`、`tool-result`、`step-done`、`run-done`、`run-error`、`run-cancelled`。

### 2. 运行态生命周期与后台继续执行

- 状态机：`running` → `waiting-approval` ↔ `running` → `completed` | `cancelled` | `error`。
- 关闭 `overlayWindow` **不会中止**正在执行的运行：会话在主进程继续推进，顶栏「智体」按钮实时显示运行中或待审批数量徽标，重新打开即可无缝衔接流式进度与审批卡片。

---

## 四、 统一工具注册表（Tool Registry）与三级权限审批模型

### 1. 工具定义契约

```ts
export type ToolRiskLevel = 'read' | 'mutate' | 'dangerous'

export interface AgentToolContext {
  sessionId: string
  runId: string
  activeDisplayId?: string
  signal: AbortSignal
  emitProgress: (message: string) => void
}

export interface AgentTool<TInput = unknown, TOutput = unknown> {
  name: string                          // 如 "os.list_windows" / "widget.create" / "mcp.github.search"
  source: 'builtin' | 'plugin' | 'mcp'
  description: string
  inputSchema: Record<string, unknown>  // JSON Schema
  risk: ToolRiskLevel
  timeoutMs?: number
  execute(input: TInput, ctx: AgentToolContext): Promise<TOutput>
}
```

### 2. 内置桌面工具矩阵

| 风险级别 | 工具名 | 能力与来源映射 |
| :--- | :--- | :--- |
| **`read`**（只读感知） | `desktop.inspect` | 调用 `InspectHostService` 获取精简服务/主题/布局快照 |
| **`read`** | `os.list_windows` / `os.list_displays` / `os.search_files` / `os.scan_apps` | 查询窗口（含 `displayId`）、显示器拓扑、本地文件与已装应用 |
| **`read`** | `clipboard.read` | 读取当前剪贴板文本 |
| **`read`** | `widget.list` / `widget.get_source` | 查询已装挂件状态与可读 `sourceTsx`（原 `ai.getPluginSource`） |
| **`read`** | `memory.recall` | 检索用户长期记忆 |
| **`mutate`**（可逆变更） | `os.focus_window` / `os.launch_app` / `os.open_external` | 聚焦窗口、启动应用、打开外部链接 |
| **`mutate`** | `wm.set_mode` / `wm.move_focus` / `wm.swap_window` / `wm.move_to_display` / `wm.toggle_floating` | 外部窗口布局切换与跨屏调度（复用 `ctx.wm`） |
| **`mutate`** | `desktop.set_theme` | 切换深色/浅色主题 Preset 或局部 Token |
| **`mutate`** | `widget.create` / `widget.modify` / `widget.repair` / `widget.remove` | 收编原造物台 JIT 流水线：自省 → `esbuild` → 1500ms 试挂载 → 最多 3 轮自愈 → 原子落盘热挂载 |
| **`mutate`** | `memory.remember` / `memory.forget` | 新增或删除透明长期记忆条目 |
| **`dangerous`**（破坏性/系统级） | `os.close_window` | 发送 `WM_CLOSE` 关闭外部窗口 |
| **`dangerous`** | `config.patch` / `os.set_taskbar_mode` | 修改 `desk.patch.yml` 系统策略或切换底栏接管模式 |
| **`dangerous`** | `plugin.destroy` | 永久卸载/删除动态插件文件与数据 |
| **`dangerous`** | 标记为破坏性的外部 MCP 工具 | 外部文件删除、推送代码、写库等 |

### 3. 三级权限审批网关

- **`read`**：默认自动放行，不打断用户。
- **`mutate`**：依据 `agent.approvalPolicy` 决定：
  - `'strict'`：每次弹出内联审批；
  - `'balanced'`（默认）：弹出内联审批，提供 **「允许本次」/「本会话同类放行」/「拒绝」**；
  - `'trusted'`：自动放行并仅在工具卡片留痕。
- **`dangerous`**：**任何策略下均必须逐次人工确认**，审批卡片清晰展示工具名、来源与关键参数摘要。
- **拒绝回填**：用户拒绝后，不直接中断整个对话，而是返回结构化 `tool_result: { ok: false, deniedByUser: true }`，让模型自行调整方案或询问用户。

### 4. 插件扩展工具

Tier 1/2 插件（含 `.deskp` v2 Bundle）可在 `manifest` 中可选声明 `agentTools`，加载时注册到 `ToolRegistry`（命名空间为 `plugin.<pluginId>.<toolName>`），卸载或熔断时通过 Cordis `ctx.effect` 自动注销。

---

## 五、 会话持久化、上下文压缩与透明长期记忆

### 1. 磁盘存储结构（全部走 `writeAtomic`）

```text
userdata/agent/
├── workspaces.json         # （规划）本地工作区定义与侧栏折叠态（见 08-智体翻页窗口模式.md）
├── sessions/
│   ├── index.json          # 会话元数据索引（id / title / pinned / runtimeId / workspaceId? / updatedAt / messageCount）
│   └── <sessionId>.json    # 完整消息历史、工具调用摘要、压缩检查点与审批记录
└── memory.json             # 结构化透明长期记忆（id / text / tags / source / createdAt）
```

> 工作区 `workspaces.json` 与 `agent-deck` 模式下 Paseo 风格按工作区折叠分组的会话侧栏设计详见 [`08-智体翻页窗口模式.md`](./08-智体翻页窗口模式.md)。

### 2. 多会话管理
- 支持新建、切换、搜索、重命名、置顶与删除会话；重新唤出对话视图默认恢复最近活跃会话。

### 3. 自动上下文压缩
- 当会话消息估算 Token/字符数超过阈值（如模型上下文预算的 70%）时，将较早轮次摘要为 `kind: 'summary'` 检查点，保留最近 N 轮完整原文与工具结果；原始完整历史仍保留在 `<sessionId>.json` 中便于用户回溯。

### 4. 透明长期记忆
- 模型可通过 `memory.remember` / `memory.recall` / `memory.forget` 维护用户偏好（如常用屏布局、默认编程目录、称呼与语言风格）。
- 每条记忆均记录来源会话与时间戳，并在 Agent 设置面板中**完全可视化、可编辑、可一键删除**，杜绝黑盒记忆污染。

---

## 六、 外部生态桥接：MCP Client 与外部 Agent Runtime 适配层

### 1. MCP Client（`McpClientManager`）
- **复用官方 SDK**：基于 **`@modelcontextprotocol/sdk`**（`Client` + `StdioClientTransport` + `StreamableHTTPClientTransport`）实现，禁止手写 JSON-RPC 帧缓冲与 SSE 传输。
- **双传输支持**：
  - `stdio`：通过 `StdioClientTransport` 由主进程托管子进程（`command` / `args` / `env`），纳入退出与逃生舱清理名单（调用 `transport.close()` 并确保子进程终止，零孤儿进程）；
  - `streamable-http`：通过 `StreamableHTTPClientTransport` 支持自定义请求头并展开 `${ENV_VAR}` 环境变量，避免密钥明文写入 `desk.patch.yml`。
- **自动发现与治理**：
  - 连接后调用 `client.listTools()` 并以 `mcp.<serverId>.<toolName>` 注册进统一 `ToolRegistry`，直接透传原始 `inputSchema` 给 AI SDK 的 `jsonSchema(...)`；
  - 工具调用经权限审批与超时/截断包装后委托 `client.callTool(...)` 执行；
  - 风险级别支持按 Server 或按 Tool 配置覆写（默认 `mutate`，未知写入/删除类可强制标记 `dangerous`）；
  - 连接状态、延迟与最近错误接入 `HealthMonitor` 健康监控面板。

### 2. 外部 Agent Runtime 适配层（`AgentRuntimeAdapter`）

除了默认零依赖的内置 `builtin` Runtime，支持通过统一适配器接口桥接外部成熟 Agent（如 **Paseo**、**OpenCode / ACP**），用于重型多文件工程或复用用户已配置的外部智能体：

```ts
export interface AgentRuntimeAdapter {
  id: string                             // 'builtin' | 'paseo' | 'opencode-acp' | ...
  label: string
  kind: 'builtin' | 'external'
  isAvailable(): Promise<{ ok: boolean; reason?: string }>
  sendTurn(
    req: { sessionId: string; runId: string; prompt: string; attachments?: unknown[] },
    emit: (ev: AgentEvent) => void,
    signal: AbortSignal
  ): Promise<void>
  cancel?(runId: string): Promise<void>
}
```

- **统一交互体验**：外部 Runtime 的流式文本、工具进度、权限审批与取消动作统一映射为 `agent:event`，复用相同的对话界面、审批卡片与顶栏状态徽标。
- **故障降级**：外部 Runtime 不可用或断连时，界面明确提示原因并支持一键切回 `builtin` Runtime 继续对话（默认不静默改写用户正在进行的工程会话）。

---

## 七、 交互 UI、配置契约与逃生舱边界

### 1. 统一对话界面（运行于 `overlayWindow[activeDisplayId]`，规划在 `agent-deck` 下复用至常驻 `agentHomeWindow`）
- 遵循 [`06-多显示器屏幕支持.md`](./06-多显示器屏幕支持.md) 的活跃屏定位规则（默认 `focused-window`，无有效焦点窗口时回落至光标所在屏）；在规划的 `agent-deck` 模式下，将抽出共享 `AgentWorkbench` 内核直接承载于常驻 `agentHomeWindow`，使 `Alt + A` 与 Spotlight `Ctrl + Enter` 不再叠开重复模态浮层（详见 [`08-智体翻页窗口模式.md`](./08-智体翻页窗口模式.md)）。
- 核心元素：流式 Markdown / 代码块渲染、可折叠工具调用卡片（参数/耗时/截断输出）、内联权限审批卡片、停止生成按钮、会话抽屉/切换器、Runtime 与模型快速选择器、长期记忆管理入口。

### 2. `desk.patch.yml` 配置契约（`agent` 段）

```yaml
agent:
  defaultRuntime: builtin       # builtin | paseo | opencode-acp
  maxSteps: 12
  approvalPolicy: balanced      # strict | balanced | trusted
  memoryEnabled: true
  mcpServers:
    # 默认空列表；外部服务需显式启用
    # filesystem:
    #   transport: stdio
    #   enabled: false
    #   command: npx
    #   args: ["-y", "@modelcontextprotocol/server-filesystem", "E:/Docs"]
    #   defaultRisk: mutate
    # remote-docs:
    #   transport: streamable-http
    #   enabled: false
    #   url: https://example.com/mcp
    #   headers:
    #     Authorization: "Bearer ${DOCS_MCP_TOKEN}"
  externalRuntimes:
    paseo:
      enabled: false
    opencode-acp:
      enabled: false
```

### 3. 逃生舱与退出清理
- 触发 `Ctrl + Alt + Shift + Esc` 逃生舱或应用退出时：
  1. 立即 `abort()` 全部活跃运行的 `AbortController`；
  2. 将所有 `waiting-approval` 的挂起 Promise 拒绝为取消状态；
  3. 终止全部 `stdio` MCP 子进程并清理 IPC 管道；
  4. 断开外部 Agent Runtime 订阅，不残留后台线程或孤儿进程。

---

## 八、 测试与验收策略

### 1. Vitest 纯逻辑与集成单测
- **LLM 底座适配与流式桥接**：基于 mocked AI SDK `LanguageModel` / `streamText` 验证 `ctx.llm` 适配接缝的 `text-delta`、`reasoning-delta`、`tool-call` 映射、`jsonSchema` 工具桥接（无自动 `execute`）、`AbortSignal` 透传取消与 `mock-demo` 流式 Tool Call。
- **Agent 执行环**：多步 ReAct 工具往返、输出截断上限、连续相同参数失败的防死循环守卫、关闭浮层后后台继续推进。
- **工具与审批**：`strict` / `balanced` / `trusted` 策略矩阵、`dangerous` 永不自动放行、用户拒绝后模型收到 `deniedByUser` 优雅收敛。
- **造挂件工具收编**：`widget.create` / `widget.modify` / `widget.repair` 复用 `JitCompilerService` + 1500ms 试挂载 + 3 轮自愈闭环，且旧独立入口完全移除。
- **会话与记忆**：原子持久化、多会话切换/删除、超阈值上下文压缩保留原文、`memory.*` 增删查改与来源记录。
- **MCP 与外部 Runtime**：基于 mocked `@modelcontextprotocol/sdk` `Client`/Transport 验证 `listTools`/`callTool`、命名空间隔离、`defaultRisk` 映射与逃生舱 `transport.close()` 销毁；mock `AgentRuntimeAdapter` 流式事件映射、取消与断连降级提示。

### 2. 实机验收清单
- `Alt + Space` → `Ctrl + Enter` 或 `Alt + A` / 顶栏「智体」均进入同一统一对话视图（原「AI 造物台」入口已完全消失）。
- 实测流式回答、点击停止立即中断、关闭窗口后台续跑与顶栏角标实时同步。
- 实测自然语言完成组合任务（如“列出所有窗口并把 Chrome 移到副屏”）及一句话生成/魔改桌面挂件（含内联审批卡片）。
- 实测挂件「魔改」与熔断卡片「由 AI 修复」直接携带目标插件上下文进入对话并成功调用 `widget.modify` / `widget.repair`。
- 接入一个真实 MCP Server 与可选外部 Runtime，验证断连降级及 `Ctrl + Alt + Shift + Esc` 逃生舱退出后无残留子进程。
