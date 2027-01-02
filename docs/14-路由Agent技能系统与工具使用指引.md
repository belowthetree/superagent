# 14. 路由 Agent 技能系统与工具使用指引

> 返回总览：[`设计方案.md`](./设计方案.md) ｜ 上游依赖：[`11-路由Agent与触发器架构.md`](./11-路由Agent与触发器架构.md)、[`12-路由Agent查看器与进度扩展架构.md`](./12-路由Agent查看器与进度扩展架构.md)、[`13-指令Hook与总控路由长期记忆策略.md`](./13-指令Hook与总控路由长期记忆策略.md)

## 一、 设计目标

为路由 Agent（Builtin LLM 与外部 ACP 双端）提供一套**渐进式加载（Progressive Disclosure）的技能系统**，解决两个核心问题：
1. **避免 System Prompt 膨胀**：平时仅向路由注入极精简的 `<available_skills>` 索引目录，仅在路由调用某类工具前或用户显式 `/<skill-id>` 调用时按需加载完整 Markdown 指引。
2. **工具能力与技能自动对齐**：按每个路由的 `toolPolicy`、全局 `toolsConfig` 以及单路由 `skillPolicy` 动态判定技能是否可用，避免向路由暴露它无权调用的工具指引。

---

## 二、 架构与数据流

```mermaid
flowchart LR
    B["内置工具指引技能 (builtin-skills.ts)"] --> R["RouterSkillRegistry"]
    U["用户自定义技能 userdata/agent/skills/*.md / */SKILL.md"] --> R
    P["router.skillPolicy + toolPolicy + toolsConfig"] --> R
    R --> IDX["系统提示词注入 <available_skills> 目录"]
    R --> TOOLS["只读工具 router.skill.list / router.skill.read"]
    R --> SLASH["trusted-user 消息 /<skill-id> 预加载"]
    IDX --> BUILTIN["Builtin LLM 循环"]
    IDX --> ACP["外部 ACP (首轮 <host_instructions> / 后续轮 <host_turn_context>)"]
    SLASH --> BUILTIN
    SLASH --> ACP
```

### 核心模块
- **类型与校验**：[`packages/shared/src/router.ts`](../packages/shared/src/router.ts)
  - `RouterSkillSource`、`RouterSkillDisabledReason`、`RouterSkillPolicy`（`DEFAULT_ROUTER_SKILL_POLICY`）、`RouterSkillMeta`、`RouterSkillDetail`、`RouterSkillPolicySchema`。
- **内置技能库**：[`packages/builtin-plugins/src/plugin-agent/router/skills/builtin-skills.ts`](../packages/builtin-plugins/src/plugin-agent/router/skills/builtin-skills.ts)
- **注册表与解析器**：[`packages/builtin-plugins/src/plugin-agent/router/skill-registry.ts`](../packages/builtin-plugins/src/plugin-agent/router/skill-registry.ts)
- **只读工具**：[`packages/builtin-plugins/src/plugin-agent/router/router-tools.ts`](../packages/builtin-plugins/src/plugin-agent/router/router-tools.ts) 注册 `router.skill.list`、`router.skill.read`（仅 `visibility: 'router'`，普通子会话不可见；当 `skillPolicy.enabled !== false` 且未被 `toolPolicy.deny` 显式拒绝、全局 `toolsConfig.enabled !== false` 时自动放行，避免细粒度 `toolPolicy.allow` 自锁）。
- **服务接入与 RPC**：[`packages/builtin-plugins/src/plugin-agent/router/service.ts`](../packages/builtin-plugins/src/plugin-agent/router/service.ts) 暴露 `router.listSkills`（支持 `query`、`tag`、`includeDisabled` 与编辑草稿实时评估 `draftOverride`）、`router.readSkill`、`router.reloadSkills`，并在 `executeRouterTurn` 注入目录与显式调用上下文。
- **双端提示词注入**：
  - Builtin：追加至 `effectiveSystemPrompt`。
  - ACP：新会话随 `<host_instructions>` 下发；已有会话通过 `internalRouterRun.turnSystemHint` 放入 `<host_turn_context>`，不污染持久化聊天记录。
- **UI 入口**：
  - 聊天输入框 `/` 菜单：在路由会话（或搜索入口新对话）下拉取可用技能并渲染「技能」标签（`kind: 'skill'`），并随 `router:updated` / `agentConfig` / `agent:tools-updated` 实时刷新。
  - 智体设置 → 路由编辑卡片：提供 `includeDesktopTools` / `includePluginTools` / `includeMcpTools` 三个门控开关，以及技能总开关、`重新扫描` 与按草稿实时计算的逐项启停开关（写入 `skillPolicy.deny`）。
  - 路由查看器轨道 ①：展示当前路由已启用的技能数量徽标。

---

## 三、 内置工具使用指引技能清单

| 技能 ID | 名称 | 触发能力要求 | 覆盖工具范围 |
| :--- | :--- | :--- | :--- |
| `guide-router-workspace` | 工作区与会话管理工具指引 | `router.workspace.*` / `router.session.*` | 工作区与子会话的先查后改、复用策略、作用域与危险审批 |
| `guide-router-comm` | 子会话派发、协作与路由委托指引 | `router.comm.*` / `router.approval.list` / `router.notify.user` | `ask`/`send`/`broadcast`/`wait`/`read_mailbox`/`delegate_router` 决策矩阵、防重派、`busyPolicy` 与事件安全围栏 |
| `guide-router-triggers` | 触发器订阅与事件监控指引 | `router.trigger.*` | `git.local`、`github.repo`、防抖冷却、`promptTemplate` 与创建后必探测流程 |
| `guide-plugin-development` | 插件编写与打包开发指引 | `widget.*` / `router.comm.*` / `router.session.*` | Tier 1/2 选型、`DeskPluginManifest` 与最小权限、`edge-dock`、Sandbox SDK、独立 `.deskp` v2 预构建打包与安全红线 |
| `guide-relay-deploy` | 零知识中继服务器部署指引 | `router.comm.*` | SSH 派发部署 `@superagent/remote-relay`（Docker Compose / Node.js 22+ `systemd` / Cloudflare Workers）、TLS 反代（`wss://`）、`/healthz` & `/ws` `426` 验收、安全红线与桌面端「设置 → 移动端连接」接入 |
| `guide-desktop-windows` | 桌面环境、窗口布局与牌堆翻页指引 | `desktop.*` / `os.*` / `wm.*` / `deck.*` / `explorer.*` / `clipboard.*` / `config.*` | 观察优先、模式选择、高风险操作说明与 `deniedByUser` 礼让 |
| `guide-widgets-memory` | 桌面挂件开发修复与长期记忆指引 | `widget.*` / `memory.*` / `plugin.destroy` | 先读源码再改/修挂件、最小权限、20 行长期记忆去重与容量管理 |
| `guide-mcp-plugins` | 外部 MCP 与插件扩展工具协作指引 | 来源 `mcp` 或 `plugin` | Schema 校验、故障降级、ACP 工具名映射（`.` → `__`） |

---

## 四、 自定义技能文件格式（`SKILL.md`）

放置路径：
- `userdata/agent/skills/<skill-id>/SKILL.md`
- 或平铺文件 `userdata/agent/skills/<skill-id>.md`

同 ID 自定义技能可覆盖内置技能（大小写不敏感归并，固定先加载平铺 `.md`、再加载 `<skill-id>/SKILL.md`）；解析前自动剥离 UTF-8 BOM 并兼容空 frontmatter `---\n---`；多行 `name` / `description` 自动折叠为单行；单文件上限 `64 KB`，并执行 `realpath` 边界校验以防符号链接逃逸。

```markdown
---
id: my-team-triage
name: 团队告警分诊指引
description: 收到 CI 失败事件时的分诊与派发流程
tags: [router, ci]
requiredTools: [router.comm.*]
alwaysOn: false
priority: 70
---

# 团队告警分诊指引

收到构建失败时先查对应工作区子会话，再使用 `router.comm.send` 异步派发排查。
```

支持字段：`id`、`name`、`description`、`tags`、`requiredTools`、`requiredSources`、`routerIds`、`alwaysOn`、`priority`（当同时声明 `requiredTools` 与 `requiredSources` 时按 `AND` 逻辑同时满足）。

---

## 五、 安全边界

1. **`untrusted-trigger` 隔离**：仅当 `turn.trustLevel === 'trusted-user'` 时才解析用户消息开头的 `/<skill-id>` 直调预加载，防止外部触发事件伪造 `/skill`。
2. **保留字保护**：`new`、`clear`、`compact`、`memory`、`tools`、`usage`、`settings`、`policy`、`help` 始终归客户端内置斜杠命令优先处理（解析自定义技能时直接拒绝同名 ID，与 `composer-commands.ts` 共享常量）。
3. **容器标签转义与去重提示**：对注入块中的 `</available_skills>`、`</always_on_skill>`、`</invoked_skill>`、`</host_instructions>`、`</host_turn_context>` 做反斜杠转义；`<invoked_skill>` 首行提示模型无需重复调用 `router.skill.read`；若 `router.skill.read` 被显式 `deny`，自动省略 `<available_skills>` 目录仅保留 `alwaysOn` 与直调能力。
4. **不污染历史消息**：`/<skill-id>` 预加载正文仅通过系统提示词 / `turnSystemHint` 注入当轮模型上下文，不篡改持久化用户消息。
5. **策略强制校验**：`router.skill.list`、`router.skill.read` 与 `/<skill-id>` 共用 `evaluateSkillForRouter`（大小写不敏感匹配 `allow` / `deny`），确保禁用的技能或工具未放行的技能不可读取。
