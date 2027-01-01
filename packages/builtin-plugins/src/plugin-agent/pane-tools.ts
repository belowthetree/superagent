import type { AgentTool } from '@superagent/host-kernel'
import type {
  SessionPaneCloseInput,
  SessionPaneOpenInput,
  SessionPaneUpdateInput,
} from '@superagent/shared'
import type { AgentToolRegistry } from './tool-registry'
import type { SessionPaneStore } from './pane-store'

export const SESSION_PANE_PROMPT_GUIDANCE =
  '动态分栏指引：长文档、方案、架构图（Mermaid）、多文件 Diff 或对比图优先调用 `session.pane.open` 放入当前会话动态分栏，并用 `session.pane.update` 复用 `paneId` 增量更新（支持 `replace`/`append`/`patch`/`refresh`），主对话流保持精炼结论；简短回答直接输出文本，勿滥用分栏。'

export const SESSION_PANE_MCP_PROMPT_GUIDANCE =
  '动态分栏指引：宿主已通过 `superagent-host` MCP 提供当前会话专属动态分栏工具（`session__pane__open` / `session__pane__update` / `session__pane__close` / `session__pane__list`）。长文档、方案、架构图（Mermaid）、多文件 Diff 或对比图优先放入动态分栏并用 `paneId` 增量更新，主对话流保持精炼结论；简短回答直接输出文本，勿滥用分栏。'

function hasForeignSessionId(rawInput: unknown, currentSessionId: string): boolean {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return false
  const candidate = (rawInput as Record<string, unknown>).sessionId
  return typeof candidate === 'string' && candidate.trim().length > 0 && candidate.trim() !== currentSessionId
}

export function registerSessionPaneTools(
  registry: AgentToolRegistry,
  paneStore: SessionPaneStore
): void {
  const add = <T = Record<string, unknown>>(tool: AgentTool<T, unknown>) => {
    registry.register(tool as AgentTool)
  }

  add({
    name: 'session.pane.open',
    source: 'builtin',
    visibility: 'all',
    requiresUiSession: true,
    risk: 'read',
    timeoutMs: 15_000,
    description:
      '在当前会话打开或按 paneId 幂等替换一个动态富内容分栏（支持 markdown / code / image / diff / structured）。严禁跨会话传入 sessionId。',
    inputSchema: {
      type: 'object',
      required: ['title', 'kind'],
      properties: {
        paneId: {
          type: 'string',
          description: '可选稳定 ID（同 ID 幂等替换），仅限 [a-zA-Z0-9._-]',
        },
        title: { type: 'string', description: '分栏标题（1..64 字）' },
        kind: {
          type: 'string',
          enum: ['markdown', 'image', 'diff', 'code', 'structured'],
          description: '分栏内容类型',
        },
        placement: {
          type: 'string',
          enum: ['auto', 'tab', 'split-right', 'maximize'],
          description: '可选放置方式',
        },
        focus: {
          type: 'boolean',
          description: '是否切到该分栏（默认 true；untrusted-trigger 与用户手动折叠态强制忽略）',
        },
        pinned: { type: 'boolean', description: '是否固定页签' },
        content: { type: 'string', description: 'markdown 正文内容' },
        tocEnabled: { type: 'boolean', description: 'markdown 是否启用目录大纲' },
        code: { type: 'string', description: 'code 源码内容' },
        language: { type: 'string', description: 'code 语言标识' },
        filePath: { type: 'string', description: '工作区受控相对/绝对路径（code/diff before-after 使用）' },
        highlightLines: {
          type: 'array',
          description: 'code 高亮行区间 [startLine, endLine]',
          items: { type: 'number' },
        },
        snapshot: { type: 'boolean', description: '是否将工作区文件/图片快照拷贝入会话分栏存储' },
        imageMode: {
          type: 'string',
          enum: ['single', 'gallery', 'compare'],
          description: 'image 展示模式',
        },
        images: {
          type: 'array',
          description: 'image 列表，每项含 source(workspace-file|session-attachment|pane-asset) 及 path/attachmentId/dataBase64',
        },
        diffSource: {
          type: 'string',
          enum: ['inline', 'before-after', 'git'],
          description: 'diff 来源',
        },
        unifiedDiff: { type: 'string', description: 'inline 模式下的 Unified Diff 文本' },
        before: { type: 'string', description: 'before-after 模式下的旧文本' },
        after: { type: 'string', description: 'before-after 模式下的新文本' },
        gitScope: {
          type: 'string',
          enum: ['working-tree', 'staged', 'range'],
          description: 'git 模式下的范围',
        },
        baseRef: { type: 'string', description: 'git range 起始 ref' },
        headRef: { type: 'string', description: 'git range 结束 ref' },
        paths: {
          type: 'array',
          description: 'git diff 限定路径列表（必须位于当前工作区内）',
          items: { type: 'string' },
        },
        diffViewMode: {
          type: 'string',
          enum: ['unified', 'split'],
          description: 'diff 默认视图模式',
        },
        format: {
          type: 'string',
          enum: ['json', 'table', 'log'],
          description: 'structured 格式类型',
        },
        data: {
          description: 'structured 载荷（json 允许任意值/数组/标量，table 为 { columns, rows }，log 为 { entries }）',
        },
      },
    },
    execute: async (rawInput, toolCtx) => {
      if (hasForeignSessionId(rawInput, toolCtx.sessionId)) {
        return {
          ok: false,
          code: 'CROSS_SESSION_FORBIDDEN',
          error: '禁止跨会话操作动态分栏，工具仅作用于当前会话',
        }
      }
      const res = await paneStore.openPane(
        toolCtx.sessionId,
        rawInput as unknown as SessionPaneOpenInput,
        { trustLevel: toolCtx.trustLevel }
      )
      if (!res.ok) {
        return { ok: false, code: res.code, error: res.error }
      }
      return {
        ok: true,
        paneId: res.pane.id,
        revision: res.pane.revision,
        paneRevision: res.paneRevision,
        focus: res.focus,
        pane: res.pane,
      }
    },
  })

  add({
    name: 'session.pane.update',
    source: 'builtin',
    visibility: 'all',
    requiresUiSession: true,
    risk: 'read',
    timeoutMs: 15_000,
    description:
      '更新当前会话中已有动态分栏（支持 replace / append / patch / meta / refresh 与 expectedRevision 乐观锁）。严禁跨会话传入 sessionId。',
    inputSchema: {
      type: 'object',
      required: ['paneId'],
      properties: {
        paneId: { type: 'string', description: '目标分栏 ID' },
        op: {
          type: 'string',
          enum: ['replace', 'append', 'patch', 'meta', 'refresh'],
          description: '更新模式，默认 replace',
        },
        expectedRevision: { type: 'number', description: '可选乐观并发版本号' },
        title: { type: 'string', description: '更新后的标题' },
        pinned: { type: 'boolean', description: '是否固定页签' },
        focus: { type: 'boolean', description: '是否切到该分栏' },
        tocEnabled: { type: 'boolean', description: 'markdown 是否启用目录大纲' },
        content: { type: 'string', description: 'markdown/code replace 或 append 内容' },
        code: { type: 'string', description: 'code 内容' },
        language: { type: 'string', description: 'code 语言' },
        filePath: { type: 'string', description: '受控工作区路径' },
        highlightLines: {
          type: 'array',
          items: { type: 'number' },
          description: 'code 高亮行区间 [startLine, endLine]',
        },
        separator: { type: 'string', description: 'append 拼接分隔符' },
        oldText: { type: 'string', description: 'patch 待替换原文' },
        newText: { type: 'string', description: 'patch 替换后文本' },
        replaceAll: { type: 'boolean', description: 'patch 是否替换全部命中项' },
        imageMode: { type: 'string', enum: ['single', 'gallery', 'compare'] },
        images: { type: 'array', description: '更新后的图片列表' },
        diffSource: { type: 'string', enum: ['inline', 'before-after', 'git'] },
        diffViewMode: { type: 'string', enum: ['unified', 'split'] },
        unifiedDiff: { type: 'string' },
        before: { type: 'string' },
        after: { type: 'string' },
        gitScope: { type: 'string', enum: ['working-tree', 'staged', 'range'] },
        baseRef: { type: 'string' },
        headRef: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        format: { type: 'string', enum: ['json', 'table', 'log'] },
        data: {
          description: 'structured 更新载荷（省略顶层 type，由 schemas.ts 按 kind+format 精确校验）',
        },
      },
    },
    execute: async (rawInput, toolCtx) => {
      if (hasForeignSessionId(rawInput, toolCtx.sessionId)) {
        return {
          ok: false,
          code: 'CROSS_SESSION_FORBIDDEN',
          error: '禁止跨会话操作动态分栏，工具仅作用于当前会话',
        }
      }
      const res = await paneStore.updatePane(
        toolCtx.sessionId,
        rawInput as unknown as SessionPaneUpdateInput,
        { trustLevel: toolCtx.trustLevel }
      )
      if (!res.ok) {
        return {
          ok: false,
          code: res.code,
          error: res.error,
          ...(res.currentRevision !== undefined ? { currentRevision: res.currentRevision } : {}),
        }
      }
      return {
        ok: true,
        paneId: res.pane.id,
        revision: res.pane.revision,
        paneRevision: res.paneRevision,
        ...(res.focus !== undefined ? { focus: res.focus } : {}),
        pane: res.pane,
      }
    },
  })

  add({
    name: 'session.pane.close',
    source: 'builtin',
    visibility: 'all',
    requiresUiSession: true,
    risk: 'read',
    timeoutMs: 10_000,
    description: '关闭当前会话中的指定动态分栏或全部动态分栏。严禁跨会话传入 sessionId。',
    inputSchema: {
      type: 'object',
      properties: {
        paneId: { type: 'string', description: '待关闭的分栏 ID（all !== true 时必填）' },
        all: { type: 'boolean', description: '为 true 时关闭当前会话全部动态分栏' },
      },
    },
    execute: async (rawInput, toolCtx) => {
      if (hasForeignSessionId(rawInput, toolCtx.sessionId)) {
        return {
          ok: false,
          code: 'CROSS_SESSION_FORBIDDEN',
          error: '禁止跨会话操作动态分栏，工具仅作用于当前会话',
        }
      }
      const res = await paneStore.closePane(
        toolCtx.sessionId,
        rawInput as unknown as SessionPaneCloseInput
      )
      if (!res.ok) {
        return {
          ok: false,
          code: res.errorCode ?? 'INVALID_PARAMS',
          error: res.error ?? '关闭分栏失败',
        }
      }
      return {
        ok: true,
        paneRevision: res.paneRevision,
        closedIds: res.closedIds,
      }
    },
  })

  add({
    name: 'session.pane.list',
    source: 'builtin',
    visibility: 'all',
    requiresUiSession: true,
    risk: 'read',
    timeoutMs: 10_000,
    description: '列出当前会话已打开动态分栏的轻量摘要（不含大正文、Diff 原文与 Base64）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    execute: async (rawInput, toolCtx) => {
      if (hasForeignSessionId(rawInput, toolCtx.sessionId)) {
        return {
          ok: false,
          code: 'CROSS_SESSION_FORBIDDEN',
          error: '禁止跨会话操作动态分栏，工具仅作用于当前会话',
        }
      }
      const res = await paneStore.listPanes(toolCtx.sessionId)
      return {
        ok: true,
        paneRevision: res.paneRevision,
        panes: res.panes,
      }
    },
  })
}
