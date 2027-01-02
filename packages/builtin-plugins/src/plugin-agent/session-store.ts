import fsp from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '@superagent/host-kernel'
import {
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGE_MAX_COUNT_PER_MESSAGE,
  AGENT_IMAGE_MAX_TOTAL_BYTES,
  DEFAULT_WORKSPACE_DIR_NAME,
  DEFAULT_WORKSPACE_ID,
  MAX_ACTIVE_AGENTS_PER_SESSION,
  MAX_MEMORY_LINES,
  MAX_TOTAL_AGENTS_PER_SESSION,
  SessionTabLabelSchema,
  formatAcpModelDisplay,
  isDefaultSessionTitle,
  isSessionUntrustedTainted,
  normalizeMemoryLine,
  type AddAgentToSessionOptions,
  type AddAgentToSessionResult,
  type AgentApprovalRecord,
  type AgentAttachmentInput,
  type AgentImageAttachment,
  type AgentImageMimeType,
  type AgentMemoryEntry,
  type AgentMessageBlock,
  type AgentResolvedImageAttachment,
  type AgentSessionAttachment,
  type AgentSessionDetail,
  type AgentSessionGroupSummary,
  type AgentSessionMemorySnapshot,
  type AgentSessionMessage,
  type AgentSessionMeta,
  type AgentSessionOlderMessagesOptions,
  type AgentSessionOlderMessagesResult,
  type AgentSessionViewCursor,
  type AgentSessionViewOptions,
  type AgentSessionViewPagination,
  type AgentSessionViewResult,
  type AgentToolCallDetailPayload,
  type AgentToolCallRecord,
  type AgentWorkspace,
  type ArchiveAgentTabResult,
  type CreateSessionGroupOptions,
  type CreateSessionGroupResult,
  type DeleteSessionGroupResult,
  type ForkSessionTurnResult,
  type LlmImagePart,
  type LlmMessage,
  type ReplaceAgentTabResult,
  type RestoreAgentTabResult,
} from '@superagent/shared'
import { buildToolCallDetail, compactLargeEditDetail } from './tool-detail-parser'
import { computeConversationEntryRanges, formatToolCallDisplay } from './conversation-model'

const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/
const ATTACHMENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/
const MAX_CONTEXT_IMAGES = 8

function isValidSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id) && !id.includes('..') && !id.includes('/') && !id.includes('\\')
}

export function stripDataUrlPrefix(raw: string): { base64: string; declaredMime?: string } {
  const trimmed = raw.trim()
  if (trimmed.startsWith('data:')) {
    const match = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]*)$/i.exec(trimmed)
    if (match) {
      return {
        declaredMime: match[1]?.trim().toLowerCase(),
        base64: match[2].replace(/\s+/g, ''),
      }
    }
    const commaIdx = trimmed.indexOf(',')
    if (commaIdx >= 0) {
      return { base64: trimmed.slice(commaIdx + 1).replace(/\s+/g, '') }
    }
  }
  return { base64: trimmed.replace(/\s+/g, '') }
}

function parseJpegDimensions(buf: Buffer): { width?: number; height?: number } {
  let offset = 2
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buf[offset + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) break
    const segLen = buf.readUInt16BE(offset + 2)
    if (segLen < 2) break
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 9 <= buf.length) {
        return {
          height: buf.readUInt16BE(offset + 5),
          width: buf.readUInt16BE(offset + 7),
        }
      }
      break
    }
    offset += 2 + segLen
  }
  return {}
}

function parseWebpDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 30) return {}
  const chunk = buf.toString('ascii', 12, 16)
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + buf.readUIntLE(24, 3)
    const height = 1 + buf.readUIntLE(27, 3)
    return { width, height }
  }
  if (chunk === 'VP8 ' && buf.length >= 30) {
    const width = buf.readUInt16LE(26) & 0x3fff
    const height = buf.readUInt16LE(28) & 0x3fff
    return { width, height }
  }
  if (chunk === 'VP8L' && buf.length >= 25) {
    const bits = buf.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return { width, height }
  }
  return {}
}

export function detectImageFormatFromBuffer(buf: Buffer): {
  mimeType: AgentImageMimeType
  ext: 'png' | 'jpg' | 'webp' | 'gif'
  width?: number
  height?: number
} | null {
  if (!buf || buf.length < 8) return null
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    if (buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') {
      return {
        mimeType: 'image/png',
        ext: 'png',
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20),
      }
    }
    return { mimeType: 'image/png', ext: 'png' }
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg', ...parseJpegDimensions(buf) }
  }
  // GIF: GIF87a / GIF89a
  if (buf.length >= 10) {
    const sig = buf.toString('ascii', 0, 6)
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return {
        mimeType: 'image/gif',
        ext: 'gif',
        width: buf.readUInt16LE(6),
        height: buf.readUInt16LE(8),
      }
    }
  }
  // WEBP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp', ...parseWebpDimensions(buf) }
  }
  return null
}

export function sanitizeAttachmentName(name: string, ext: string): string {
  const base = path
    .basename(name || `image.${ext}`)
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .trim()
  if (!base) return `image.${ext}`
  return base.length > 80 ? base.slice(0, 80) : base
}

export async function writeAtomicBinary(filePath: string, data: Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  await fsp.writeFile(tmpPath, data)
  try {
    await fsp.rename(tmpPath, filePath)
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

const MAX_FIRST_USER_PROMPT_CHARS = 48

function truncatePromptText(raw: string, maxChars: number): string {
  const clean = raw.trim().replace(/\s+/g, ' ')
  if (!clean) return ''
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean
}

function extractFirstUserPrompt(messages: readonly AgentSessionMessage[]): string | undefined {
  const firstUser = messages.find(
    (m) =>
      m.role === 'user' &&
      m.kind !== 'summary' &&
      m.kind !== 'error' &&
      (!m.provenance || m.provenance.senderKind === 'user') &&
      (m.content.trim().length > 0 || Boolean(m.attachments?.length))
  )
  if (!firstUser) return undefined
  const text = truncatePromptText(firstUser.content, MAX_FIRST_USER_PROMPT_CHARS)
  if (text) return text
  if (firstUser.attachments?.length) {
    const fallback =
      firstUser.attachments.length === 1
        ? `[图片] ${firstUser.attachments[0].name}`
        : `[图片 ×${firstUser.attachments.length}]`
    return truncatePromptText(fallback, MAX_FIRST_USER_PROMPT_CHARS)
  }
  return undefined
}

function makeTitleFromPrompt(prompt: string): string {
  const clean = prompt.trim().replace(/\s+/g, ' ')
  if (!clean) return '新对话'
  return clean.length > 28 ? `${clean.slice(0, 28)}…` : clean
}

function makeGroupId(): string {
  return `grp-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
}

function makeSessionId(): string {
  return `ses-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
}

const MAX_SEED_SUMMARY_CHARS = 8000

function deriveTabLabelFromDetail(meta: Partial<AgentSessionMeta>): string {
  const explicit = meta.tabLabel?.trim()
  if (explicit) return explicit
  const sub = meta.subagentName?.trim()
  if (sub) return sub
  if (meta.modelId && meta.modelId !== 'default') {
    const formatted = formatAcpModelDisplay(meta.modelId)
    const slashIdx = formatted.lastIndexOf('/')
    const short = slashIdx >= 0 ? formatted.slice(slashIdx + 1) : formatted
    if (short.trim()) return short.trim().slice(0, 32)
  }
  const rt = meta.runtimeId?.trim()
  if (rt && rt !== 'builtin') return rt.slice(0, 32)
  return 'Agent'
}

function deriveBranchTabLabel(sourceLabel: string, existingLabels: readonly string[]): string {
  const taken = new Set(existingLabels.map((s) => s.trim()))
  const cleanBase = sourceLabel.trim() || 'Agent'
  for (let n = 1; n <= 99; n += 1) {
    const suffix = n === 1 ? ' · 分支' : ` · 分支 ${n}`
    const maxBase = Math.max(1, 32 - suffix.length)
    const candidate = `${cleanBase.slice(0, maxBase).trim()}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  return `分支 ${Date.now().toString(36).slice(-4)}`.slice(0, 32)
}

function escapeResumeContextTag(text: string): string {
  return text.replace(/<\/previous_session_context>/gi, '&lt;/previous_session_context&gt;')
}

function buildSeedSummaryMessage(source: AgentSessionDetail): AgentSessionMessage | null {
  const hasUntrusted = isSessionUntrustedTainted(source.messages)
  const relevant = source.messages
    .filter(
      (m) =>
        m.kind !== 'summary' &&
        m.kind !== 'error' &&
        (m.role === 'user' || m.role === 'assistant') &&
        m.content.trim().length > 0
    )
    .slice(-6)
  if (relevant.length === 0 && !hasUntrusted) return null
  const lines = relevant.map(
    (m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.trim().slice(0, 1500)}`
  )
  const priorSeedContent = hasUntrusted
    ? source.messages
        .find((m) => m.kind === 'summary' && m.seedMeta?.trustLevel === 'untrusted-trigger')
        ?.content.trim()
    : undefined
  const rawJoined =
    lines.length > 0
      ? lines.join('\n\n')
      : priorSeedContent ?? (hasUntrusted ? '[历史会话含来自外部不可信触发器的数据]' : '')
  const joined = escapeResumeContextTag(rawJoined)
  const content =
    joined.length > MAX_SEED_SUMMARY_CHARS
      ? `${joined.slice(0, MAX_SEED_SUMMARY_CHARS)}…`
      : joined
  if (!content) return null
  return {
    id: `sum-seed-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
    role: 'system',
    kind: 'summary',
    content,
    summarizedThroughIndex: 0,
    createdAt: Date.now(),
    seedMeta: {
      fromSessionId: source.id,
      ...(hasUntrusted ? { trustLevel: 'untrusted-trigger' as const } : {}),
      syncedToExternal: false,
    },
  }
}

function estimateMessageChars(msg: AgentSessionMessage): number {
  let n = (msg.content ?? '').length + (msg.reasoning ?? '').length
  if (msg.attachments?.length) {
    n += msg.attachments.length * 400
  }
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      n += tc.name.length + JSON.stringify(tc.args ?? {}).length + JSON.stringify(tc.result ?? '').length
    }
  }
  return n
}

function toSummaryLine(msg: AgentSessionMessage): string {
  const roleLabel =
    msg.role === 'user' ? '用户' : msg.role === 'assistant' ? '智体' : msg.role === 'tool' ? `工具(${msg.toolName ?? 'tool'})` : '系统'
  const text = (msg.content ?? '').replace(/\s+/g, ' ').trim()
  const clipped = text.length > 180 ? `${text.slice(0, 180)}…` : text
  const attSuffix = msg.attachments?.length ? ` [附带 ${msg.attachments.length} 张图片]` : ''
  if (msg.role === 'assistant' && msg.toolCalls?.length) {
    const names = msg.toolCalls.map((tc) => tc.name).join(', ')
    return `- ${roleLabel}: ${clipped || '[调用工具]'} [tools: ${names}]${attSuffix}`
  }
  return `- ${roleLabel}: ${clipped}${attSuffix}`
}

export function toLlmMessages(
  messages: AgentSessionMessage[],
  imagesByMessageId?: ReadonlyMap<string, LlmImagePart[]>
): LlmMessage[] {
  const out: LlmMessage[] = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]
    if (msg.kind === 'summary') {
      out.push({
        role: 'system',
        content: `【历史对话摘要检查点】\n${msg.content}`,
      })
      i += 1
      continue
    }
    if (msg.kind === 'error') {
      i += 1
      continue
    }
    // 跳过没有紧邻前置匹配 assistant.toolCalls 的孤立 tool 消息（兼容旧版 ACP 提前写入或中断残留）
    if (msg.role === 'tool') {
      i += 1
      continue
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const callIds = new Set(msg.toolCalls.map((tc) => tc.id))
      const matchedById = new Map<string, AgentSessionMessage>()
      let j = i + 1
      while (j < messages.length && messages[j].role === 'tool') {
        const tMsg = messages[j]
        if (tMsg.toolCallId && callIds.has(tMsg.toolCallId) && !matchedById.has(tMsg.toolCallId)) {
          matchedById.set(tMsg.toolCallId, tMsg)
        }
        j += 1
      }
      i = j

      if (matchedById.size === 0) {
        const text = msg.content?.trim()
          ? msg.content
          : `[已执行工具: ${msg.toolCalls.map((tc) => tc.name).join(', ')}]`
        out.push({ role: 'assistant', content: text })
        continue
      }

      out.push({
        role: 'assistant',
        content: msg.content || null,
        toolCalls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args ?? {}),
          },
        })),
      })
      for (const tc of msg.toolCalls) {
        const matched = matchedById.get(tc.id)
        if (matched) {
          out.push({
            role: 'tool',
            toolCallId: tc.id,
            name: matched.toolName ?? tc.name,
            content: matched.content,
          })
        } else {
          const fallbackContent =
            tc.result !== undefined
              ? typeof tc.result === 'string'
                ? tc.result
                : JSON.stringify(tc.result)
              : JSON.stringify({
                  ok: false,
                  interrupted: true,
                  error: tc.error || '工具调用未完成或已取消',
                })
          out.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: fallbackContent,
          })
        }
      }
      continue
    }
    if (msg.role === 'user') {
      const hydrated = imagesByMessageId?.get(msg.id)
      if (hydrated && hydrated.length > 0) {
        out.push({
          role: 'user',
          content: msg.content,
          images: hydrated,
        })
      } else if (msg.attachments && msg.attachments.length > 0) {
        const names = msg.attachments.map((a) => a.name).join(', ')
        const placeholder = `[已附带图片: ${names}]`
        out.push({
          role: 'user',
          content: msg.content.trim() ? `${msg.content}\n\n${placeholder}` : placeholder,
        })
      } else {
        out.push({
          role: 'user',
          content: msg.content,
        })
      }
      i += 1
      continue
    }
    out.push({
      role: msg.role,
      content: msg.content,
    })
    i += 1
  }
  return out
}

/**
 * 面向智体多会话（`userdata/agent/sessions/`）、自动上下文压缩检查点（保留原始历史）
 * 与透明长期记忆（`userdata/agent/memory.json`）的原子化文件持久化存储。
 */
const SESSION_CACHE_LRU_MAX = 48

function canRebuildToolDetail(tc: AgentToolCallRecord): boolean {
  return tc.source === 'builtin' || tc.source === 'mcp'
}

function isEmptyArgsRecord(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  )
}

function canRebuildAcpReadDetail(tc: AgentToolCallRecord): boolean {
  if (tc.source !== 'acp' || tc.status !== 'ok' || tc.detail?.type !== 'read') return false
  if (typeof tc.result !== 'string' || tc.result.length === 0) return false
  if (tc.detail.content !== tc.result) return false
  const rebuilt = buildToolCallDetail({
    name: tc.name,
    kind: tc.kind,
    args: tc.args,
    result: tc.result,
    locations: tc.locations,
  })
  return Boolean(
    rebuilt &&
      rebuilt.type === 'read' &&
      rebuilt.filePath === tc.detail.filePath &&
      rebuilt.content === tc.detail.content &&
      rebuilt.offset === tc.detail.offset &&
      rebuilt.limit === tc.detail.limit
  )
}

/**
 * 落盘瘦身视图：消除单条工具调用在 `msg.toolCalls`、`msg.blocks[].toolCall` 与 `role: 'tool'`
 * 消息之间 3～5 倍的重复 `result` / `detail` 字段，不修改内存对象引用。
 */
function serializeSessionForDisk(detail: AgentSessionDetail): string {
  const toolContentByCallId = new Map<string, string>()
  for (const m of detail.messages) {
    if (m.role === 'tool' && m.toolCallId && typeof m.content === 'string') {
      toolContentByCallId.set(m.toolCallId, m.content)
    }
  }

  let anyChanged = false
  const slimMessages = detail.messages.map((msg) => {
    if (msg.role !== 'assistant' || (!msg.toolCalls?.length && !msg.blocks?.length)) {
      return msg
    }
    const blockToolIds = new Set<string>()
    let slimBlocks: AgentMessageBlock[] | undefined = msg.blocks
    if (msg.blocks && msg.blocks.length > 0) {
      let blocksChanged = false
      const nextBlocks = msg.blocks.map((blk) => {
        if (blk.kind !== 'tool-call') return blk
        const tc = blk.toolCall
        blockToolIds.add(tc.id)
        const compactedDetail = compactLargeEditDetail(tc.detail)
        const omitDetail =
          compactedDetail !== undefined &&
          (canRebuildToolDetail(tc) || canRebuildAcpReadDetail(tc))
        const detailCompacted = !omitDetail && compactedDetail !== tc.detail
        const omitResult =
          tc.status === 'ok' &&
          typeof tc.result === 'string' &&
          toolContentByCallId.get(tc.id) === tc.result
        if (!omitDetail && !detailCompacted && !omitResult) return blk
        blocksChanged = true
        const slimTc: AgentToolCallRecord = { ...tc }
        if (omitDetail) delete slimTc.detail
        else if (detailCompacted) slimTc.detail = compactedDetail
        if (omitResult) delete slimTc.result
        return { ...blk, toolCall: slimTc }
      })
      if (blocksChanged) {
        slimBlocks = nextBlocks
      }
    }

    let slimToolCalls: AgentToolCallRecord[] | undefined = msg.toolCalls
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      let tcChanged = false
      const nextCalls = msg.toolCalls.map((tc) => {
        const inBlocks = blockToolIds.has(tc.id)
        const compactedDetail = inBlocks ? undefined : compactLargeEditDetail(tc.detail)
        const omitDetail =
          tc.detail !== undefined &&
          (inBlocks || canRebuildToolDetail(tc) || canRebuildAcpReadDetail(tc))
        const detailCompacted = !inBlocks && !omitDetail && compactedDetail !== tc.detail
        const omitResult =
          tc.status === 'ok' &&
          tc.result !== undefined &&
          (inBlocks || (typeof tc.result === 'string' && toolContentByCallId.get(tc.id) === tc.result))
        const omitArgs = inBlocks && !isEmptyArgsRecord(tc.args)
        if (!omitDetail && !detailCompacted && !omitResult && !omitArgs) return tc
        tcChanged = true
        const slimTc: AgentToolCallRecord = { ...tc }
        if (omitDetail) delete slimTc.detail
        else if (detailCompacted) slimTc.detail = compactedDetail
        if (omitResult) delete slimTc.result
        if (omitArgs) slimTc.args = {}
        return slimTc
      })
      if (tcChanged) {
        slimToolCalls = nextCalls
      }
    }

    if (slimBlocks === msg.blocks && slimToolCalls === msg.toolCalls) {
      return msg
    }
    anyChanged = true
    return {
      ...msg,
      ...(slimToolCalls ? { toolCalls: slimToolCalls } : {}),
      ...(slimBlocks ? { blocks: slimBlocks } : {}),
    }
  })

  return JSON.stringify(anyChanged ? { ...detail, messages: slimMessages } : detail)
}

/**
 * 向前兼容还原：同时支持旧版完整冗余 JSON 与新版去重 JSON，在内存中恢复 `result` 与 `detail`。
 */
function hydrateSessionFromDisk(detail: AgentSessionDetail): AgentSessionDetail {
  detail.approvals ??= []
  if (!Array.isArray(detail.messages) || detail.messages.length === 0) return detail

  const toolContentByCallId = new Map<string, string>()
  for (const m of detail.messages) {
    if (m.role === 'tool' && m.toolCallId && typeof m.content === 'string') {
      toolContentByCallId.set(m.toolCallId, m.content)
    }
  }

  for (const msg of detail.messages) {
    if (msg.role !== 'assistant' || (!msg.toolCalls?.length && !msg.blocks?.length)) continue
    const blockToolById = new Map<string, AgentToolCallRecord>()
    if (msg.blocks) {
      for (const blk of msg.blocks) {
        if (blk.kind !== 'tool-call') continue
        const tc = blk.toolCall
        if (tc.result === undefined && tc.status === 'ok' && toolContentByCallId.has(tc.id)) {
          tc.result = toolContentByCallId.get(tc.id)
        }
        if (tc.detail !== undefined) {
          tc.detail = compactLargeEditDetail(tc.detail)
        } else if (canRebuildToolDetail(tc) || tc.source === 'acp') {
          const rebuilt = buildToolCallDetail({
            name: tc.name,
            kind: tc.kind,
            args: tc.args,
            result: tc.status === 'ok' ? tc.result : undefined,
            locations: tc.locations,
          })
          if (rebuilt) tc.detail = rebuilt
        }
        blockToolById.set(tc.id, tc)
      }
    }
    if (msg.toolCalls) {
      for (let i = 0; i < msg.toolCalls.length; i += 1) {
        const tc = msg.toolCalls[i]
        const fromBlock = blockToolById.get(tc.id)
        if (fromBlock) {
          if (tc.result === undefined && fromBlock.result !== undefined) {
            tc.result = fromBlock.result
          }
          if (tc.detail === undefined && fromBlock.detail !== undefined) {
            tc.detail = fromBlock.detail
          } else if (tc.detail !== undefined) {
            tc.detail = compactLargeEditDetail(tc.detail)
          }
          if (isEmptyArgsRecord(tc.args) && !isEmptyArgsRecord(fromBlock.args)) {
            tc.args = fromBlock.args
          }
        } else {
          if (tc.result === undefined && tc.status === 'ok' && toolContentByCallId.has(tc.id)) {
            tc.result = toolContentByCallId.get(tc.id)
          }
          if (tc.detail !== undefined) {
            tc.detail = compactLargeEditDetail(tc.detail)
          } else if (canRebuildToolDetail(tc) || tc.source === 'acp') {
            const rebuilt = buildToolCallDetail({
              name: tc.name,
              kind: tc.kind,
              args: tc.args,
              result: tc.status === 'ok' ? tc.result : undefined,
              locations: tc.locations,
            })
            if (rebuilt) tc.detail = rebuilt
          }
        }
      }
    }
  }
  if (detail.firstUserPrompt === undefined) {
    const firstPrompt = extractFirstUserPrompt(detail.messages)
    if (firstPrompt) detail.firstUserPrompt = firstPrompt
  }
  return detail
}

const UI_DEFER_THRESHOLD_BYTES = 2048

function isHeavyToolCall(tc: AgentToolCallRecord): boolean {
  if (
    tc.status === 'running' ||
    tc.status === 'pending' ||
    tc.status === 'waiting-approval'
  ) {
    return false
  }
  if (tc.detail !== undefined) return true
  if (typeof tc.result === 'string' && tc.result.length > UI_DEFER_THRESHOLD_BYTES) return true
  if (tc.result !== undefined && typeof tc.result !== 'string') return true
  if (typeof tc.args === 'string') {
    if (tc.args.length > UI_DEFER_THRESHOLD_BYTES) return true
  } else if (tc.args !== undefined && tc.args !== null) {
    try {
      if (JSON.stringify(tc.args).length > UI_DEFER_THRESHOLD_BYTES) return true
    } catch {
      return true
    }
  }
  return false
}

function slimToolCallForUi(tc: AgentToolCallRecord): AgentToolCallRecord {
  if (!isHeavyToolCall(tc)) {
    return { ...tc }
  }
  const display = formatToolCallDisplay(tc)
  const slim: AgentToolCallRecord = {
    id: tc.id,
    name: tc.name,
    source: tc.source,
    risk: tc.risk,
    kind: tc.kind ?? display.kind,
    ...(tc.title !== undefined ? { title: tc.title } : {}),
    ...(tc.summary !== undefined
      ? { summary: tc.summary }
      : display.summary !== undefined
        ? { summary: display.summary }
        : {}),
    ...(tc.locations !== undefined ? { locations: tc.locations } : {}),
    args: {},
    status: tc.status,
    ...(tc.error !== undefined ? { error: tc.error } : {}),
    ...(tc.truncated !== undefined ? { truncated: tc.truncated } : {}),
    ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
    detailDeferred: true,
  }
  return slim
}

export function buildSessionViewCursor(raw: AgentSessionDetail): AgentSessionViewCursor {
  const lastMsg = raw.messages.length > 0 ? raw.messages[raw.messages.length - 1] : null
  return {
    updatedAt: raw.updatedAt,
    rawMessageCount: raw.messages.length,
    lastRawMessageId: lastMsg?.id ?? null,
    unread: Boolean(raw.unread),
    title: raw.title,
    ...(raw.tabLabel !== undefined ? { tabLabel: raw.tabLabel } : {}),
    ...(raw.groupId !== undefined ? { groupId: raw.groupId } : {}),
    ...(raw.groupTitle !== undefined ? { groupTitle: raw.groupTitle } : {}),
    ...(raw.tabOrder !== undefined ? { tabOrder: raw.tabOrder } : {}),
    ...(raw.archived !== undefined ? { archived: raw.archived } : {}),
    ...(raw.tabArchived !== undefined ? { tabArchived: raw.tabArchived } : {}),
    pinned: Boolean(raw.pinned),
    ...(raw.modeId !== undefined ? { modeId: raw.modeId } : {}),
    ...(raw.modelId !== undefined ? { modelId: raw.modelId } : {}),
    ...(raw.providerKind !== undefined ? { providerKind: raw.providerKind } : {}),
    ...(raw.providerId !== undefined ? { providerId: raw.providerId } : {}),
    ...(raw.reasoningEffort !== undefined ? { reasoningEffort: raw.reasoningEffort } : {}),
    ...(raw.workspaceId !== undefined ? { workspaceId: raw.workspaceId } : {}),
  }
}

export function sessionViewCursorsMatch(
  a: AgentSessionViewCursor | null | undefined,
  b: AgentSessionViewCursor | null | undefined
): boolean {
  if (!a || !b) return false
  return (
    a.updatedAt === b.updatedAt &&
    a.rawMessageCount === b.rawMessageCount &&
    a.lastRawMessageId === b.lastRawMessageId &&
    a.unread === b.unread &&
    a.title === b.title &&
    a.tabLabel === b.tabLabel &&
    a.groupId === b.groupId &&
    a.groupTitle === b.groupTitle &&
    a.tabOrder === b.tabOrder &&
    a.archived === b.archived &&
    a.tabArchived === b.tabArchived &&
    a.pinned === b.pinned &&
    a.modeId === b.modeId &&
    a.modelId === b.modelId &&
    a.providerKind === b.providerKind &&
    a.providerId === b.providerId &&
    a.reasoningEffort === b.reasoningEffort &&
    a.workspaceId === b.workspaceId
  )
}

function projectMessageForUi(msg: AgentSessionMessage): AgentSessionMessage {
  if (msg.role !== 'assistant' || (!msg.blocks?.length && !msg.toolCalls?.length)) {
    return msg
  }
  if (msg.blocks && msg.blocks.length > 0) {
    const { toolCalls: _dropToolCalls, ...rest } = msg
    return {
      ...rest,
      blocks: msg.blocks.map((blk) =>
        blk.kind === 'tool-call'
          ? { kind: 'tool-call', toolCall: slimToolCallForUi(blk.toolCall) }
          : blk
      ),
    }
  }
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    return {
      ...msg,
      toolCalls: msg.toolCalls.map(slimToolCallForUi),
    }
  }
  return msg
}

export function projectSessionDetailSliceForUi(
  raw: AgentSessionDetail,
  opts?: { limitEntries?: number; anchorEntryId?: string }
): { detail: AgentSessionDetail; pagination: AgentSessionViewPagination } {
  const ranges = computeConversationEntryRanges(raw.messages)
  const totalEntryCount = ranges.length
  let startEntryIdx = 0
  if (
    typeof opts?.limitEntries === 'number' &&
    Number.isFinite(opts.limitEntries) &&
    opts.limitEntries > 0
  ) {
    const limit = Math.max(1, Math.floor(opts.limitEntries))
    startEntryIdx = Math.max(0, totalEntryCount - limit)
    if (opts.anchorEntryId) {
      const anchorIdx = ranges.findIndex((r) => r.id === opts.anchorEntryId)
      if (anchorIdx >= 0) {
        startEntryIdx = Math.max(0, Math.min(startEntryIdx, anchorIdx - 2))
      }
    }
  }
  const projectedMessages: AgentSessionMessage[] = []
  for (let i = startEntryIdx; i < totalEntryCount; i += 1) {
    for (const msgIdx of ranges[i].messageIndices) {
      projectedMessages.push(projectMessageForUi(raw.messages[msgIdx]))
    }
  }
  return {
    detail: {
      ...raw,
      messages: projectedMessages,
    },
    pagination: {
      totalEntryCount,
      loadedEntryCount: totalEntryCount - startEntryIdx,
      olderEntryCount: startEntryIdx,
      hasOlder: startEntryIdx > 0,
      oldestMessageId: projectedMessages[0]?.id ?? null,
    },
  }
}

export function projectSessionDetailForUi(raw: AgentSessionDetail): AgentSessionDetail {
  return projectSessionDetailSliceForUi(raw).detail
}

export class AgentSessionStore {
  readonly agentDir: string
  readonly defaultWorkspaceDir: string
  readonly attachmentsDir: string
  readonly sessionsDir: string
  readonly indexPath: string
  readonly memoryPath: string
  readonly workspacesPath: string

  private writeTail: Promise<unknown> = Promise.resolve()
  private onMemoriesChanged: ((entries: AgentMemoryEntry[]) => void) | null = null
  private indexCache: AgentSessionMeta[] | null = null
  private workspacesCache: AgentWorkspace[] | null = null
  private memoriesCache: { mtimeMs: number; size: number; entries: AgentMemoryEntry[] } | null = null
  private readonly sessionCache = new Map<string, AgentSessionDetail>()

  constructor(userdataDir: string) {
    this.agentDir = path.join(userdataDir, 'agent')
    this.defaultWorkspaceDir = path.join(userdataDir, DEFAULT_WORKSPACE_DIR_NAME)
    this.attachmentsDir = path.join(this.agentDir, 'attachments')
    this.sessionsDir = path.join(this.agentDir, 'sessions')
    this.indexPath = path.join(this.sessionsDir, 'index.json')
    this.memoryPath = path.join(this.agentDir, 'memory.json')
    this.workspacesPath = path.join(this.agentDir, 'workspaces.json')
  }

  private rememberSessionCache(detail: AgentSessionDetail): void {
    if (this.sessionCache.has(detail.id)) {
      this.sessionCache.delete(detail.id)
    } else if (this.sessionCache.size >= SESSION_CACHE_LRU_MAX) {
      const oldest = this.sessionCache.keys().next().value
      if (oldest !== undefined) this.sessionCache.delete(oldest)
    }
    this.sessionCache.set(detail.id, detail)
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeTail.then(fn, fn)
    this.writeTail = task.then(() => undefined, () => undefined)
    return task
  }

  private sessionFile(sessionId: string): string {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid sessionId: ${sessionId}`)
    }
    return path.join(this.sessionsDir, `${sessionId}.json`)
  }

  private sessionAttachmentsDir(sessionId: string): string {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid sessionId: ${sessionId}`)
    }
    return path.join(this.attachmentsDir, sessionId)
  }

  async saveImageAttachments(
    sessionId: string,
    inputs: readonly AgentAttachmentInput[]
  ): Promise<AgentResolvedImageAttachment[]> {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid sessionId: ${sessionId}`)
    }
    if (!Array.isArray(inputs) || inputs.length === 0) return []
    if (inputs.length > AGENT_IMAGE_MAX_COUNT_PER_MESSAGE) {
      throw new Error(`单条消息最多支持 ${AGENT_IMAGE_MAX_COUNT_PER_MESSAGE} 张图片`)
    }
    const dir = this.sessionAttachmentsDir(sessionId)
    const prepared: Array<{
      att: AgentResolvedImageAttachment
      buf: Buffer
    }> = []
    let totalBytes = 0

    for (let idx = 0; idx < inputs.length; idx += 1) {
      const raw = inputs[idx]
      if (!raw || raw.kind !== 'image' || typeof raw.dataBase64 !== 'string') {
        throw new Error(`第 ${idx + 1} 个附件格式无效`)
      }
      const { base64 } = stripDataUrlPrefix(raw.dataBase64)
      if (!base64) {
        throw new Error(`第 ${idx + 1} 张图片内容为空`)
      }
      const buf = Buffer.from(base64, 'base64')
      if (buf.length === 0) {
        throw new Error(`第 ${idx + 1} 张图片解码后为空`)
      }
      if (buf.length > AGENT_IMAGE_MAX_BYTES) {
        throw new Error(`图片「${raw.name || idx + 1}」超过单张上限 10 MB`)
      }
      totalBytes += buf.length
      if (totalBytes > AGENT_IMAGE_MAX_TOTAL_BYTES) {
        throw new Error('单条消息图片总大小超过上限 24 MB')
      }
      const detected = detectImageFormatFromBuffer(buf)
      if (!detected) {
        throw new Error(`不支持或已损坏的图片格式：${raw.name || idx + 1}`)
      }
      const attId =
        raw.id && ATTACHMENT_ID_RE.test(raw.id.trim())
          ? raw.id.trim()
          : `img-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}-${idx}`
      const fileName = `${attId}.${detected.ext}`
      const relativePath = `attachments/${sessionId}/${fileName}`
      const absolutePath = path.join(dir, fileName)
      const resolvedDir = path.resolve(dir)
      const resolvedAbs = path.resolve(absolutePath)
      if (!resolvedAbs.startsWith(`${resolvedDir}${path.sep}`)) {
        throw new Error('非法附件路径')
      }
      const att: AgentResolvedImageAttachment = {
        id: attId,
        kind: 'image',
        name: sanitizeAttachmentName(raw.name, detected.ext),
        mimeType: detected.mimeType,
        sizeBytes: buf.length,
        ...(detected.width ?? raw.width ? { width: detected.width ?? raw.width } : {}),
        ...(detected.height ?? raw.height ? { height: detected.height ?? raw.height } : {}),
        relativePath,
        absolutePath: resolvedAbs,
        dataBase64: buf.toString('base64'),
      }
      prepared.push({ att, buf })
    }

    for (const item of prepared) {
      await writeAtomicBinary(item.att.absolutePath, item.buf)
    }
    return prepared.map((item) => item.att)
  }

  async readImageAttachment(
    sessionId: string,
    attachmentId: string
  ): Promise<{
    attachment: AgentImageAttachment
    absolutePath: string
    buffer: Buffer
    dataBase64: string
    dataUrl: string
  } | null> {
    if (!isValidSessionId(sessionId)) return null
    const cleanId = attachmentId.trim()
    if (!ATTACHMENT_ID_RE.test(cleanId)) return null
    const detail = await this.getSession(sessionId).catch(() => null)
    if (!detail) return null
    let matched: AgentSessionAttachment | undefined
    for (const msg of detail.messages) {
      const found = msg.attachments?.find((a) => a.id === cleanId)
      if (found) {
        matched = found
        break
      }
    }
    if (!matched) return null
    const dir = path.resolve(this.sessionAttachmentsDir(sessionId))
    const absPath = path.resolve(this.agentDir, matched.relativePath)
    if (!absPath.startsWith(`${dir}${path.sep}`)) return null
    try {
      const buffer = await fsp.readFile(absPath)
      const dataBase64 = buffer.toString('base64')
      return {
        attachment: matched,
        absolutePath: absPath,
        buffer,
        dataBase64,
        dataUrl: `data:${matched.mimeType};base64,${dataBase64}`,
      }
    } catch {
      return null
    }
  }

  async resolveMessageAttachments(
    sessionId: string,
    attachments?: readonly AgentSessionAttachment[]
  ): Promise<AgentResolvedImageAttachment[]> {
    if (!attachments || attachments.length === 0) return []
    if (!isValidSessionId(sessionId)) return []
    const dir = path.resolve(this.sessionAttachmentsDir(sessionId))
    const out: AgentResolvedImageAttachment[] = []
    for (const att of attachments) {
      if (att.kind !== 'image') continue
      const absPath = path.resolve(this.agentDir, att.relativePath)
      if (!absPath.startsWith(`${dir}${path.sep}`)) continue
      try {
        const buffer = await fsp.readFile(absPath)
        out.push({
          ...att,
          absolutePath: absPath,
          dataBase64: buffer.toString('base64'),
        })
      } catch {
        // 磁盘附件被外部清理时跳过
      }
    }
    return out
  }

  private async readIndex(): Promise<AgentSessionMeta[]> {
    if (this.indexCache) {
      return this.indexCache.map((m) => ({ ...m }))
    }
    try {
      const raw = await fsp.readFile(this.indexPath, 'utf8')
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed) ? (parsed as AgentSessionMeta[]) : []
      this.indexCache = list
      return list.map((m) => ({ ...m }))
    } catch {
      return []
    }
  }

  private async writeIndex(index: AgentSessionMeta[]): Promise<void> {
    const sorted = [...index].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
    this.indexCache = sorted.map((m) => ({ ...m }))
    await writeAtomic(this.indexPath, JSON.stringify(sorted))
  }

  private extractMeta(detail: AgentSessionDetail): AgentSessionMeta {
    let lastVisible: AgentSessionMessage | undefined
    let messageCount = 0
    for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
      const m = detail.messages[i]
      if (m.kind !== 'summary' && m.kind !== 'error') {
        messageCount += 1
      }
      if (
        !lastVisible &&
        m.kind !== 'summary' &&
        (m.role === 'user' || m.role === 'assistant') &&
        (m.content.trim().length > 0 || Boolean(m.attachments?.length))
      ) {
        lastVisible = m
      }
    }
    const preview = lastVisible?.content.trim()
      ? lastVisible.content.trim().replace(/\s+/g, ' ').slice(0, 80)
      : lastVisible?.attachments?.length
        ? lastVisible.attachments.length === 1
          ? `[图片] ${lastVisible.attachments[0].name}`
          : `[图片 ×${lastVisible.attachments.length}]`
        : undefined
    const firstUserPrompt =
      extractFirstUserPrompt(detail.messages) ?? (detail.firstUserPrompt?.trim() || undefined)
    return {
      id: detail.id,
      title: detail.title,
      pinned: detail.pinned,
      ...(detail.archived ? { archived: true } : {}),
      ...(detail.archivedAt !== undefined ? { archivedAt: detail.archivedAt } : {}),
      runtimeId: detail.runtimeId,
      ...(detail.workspaceId ? { workspaceId: detail.workspaceId } : {}),
      ...(detail.unread ? { unread: true } : {}),
      ...(detail.sessionKind ? { sessionKind: detail.sessionKind } : {}),
      ...(detail.routerId ? { routerId: detail.routerId } : {}),
      ...(detail.parentRouterId ? { parentRouterId: detail.parentRouterId } : {}),
      ...(detail.subagentId ? { subagentId: detail.subagentId } : {}),
      ...(detail.subagentName ? { subagentName: detail.subagentName } : {}),
      ...(detail.providerKind ? { providerKind: detail.providerKind } : {}),
      ...(detail.providerId ? { providerId: detail.providerId } : {}),
      ...(detail.modelId ? { modelId: detail.modelId } : {}),
      ...(detail.reasoningEffort ? { reasoningEffort: detail.reasoningEffort } : {}),
      ...(detail.modeId ? { modeId: detail.modeId } : {}),
      ...(detail.routerTargetOverridden ? { routerTargetOverridden: true } : {}),
      ...(detail.tags && detail.tags.length > 0 ? { tags: detail.tags } : {}),
      ...(detail.groupId ? { groupId: detail.groupId } : {}),
      ...(detail.groupTitle !== undefined ? { groupTitle: detail.groupTitle } : {}),
      ...(!detail.tabArchived && detail.tabOrder !== undefined ? { tabOrder: detail.tabOrder } : {}),
      ...(detail.tabLabel ? { tabLabel: detail.tabLabel } : {}),
      ...(detail.tabLabelCustom ? { tabLabelCustom: true } : {}),
      ...(firstUserPrompt ? { firstUserPrompt } : {}),
      ...(detail.tabArchived ? { tabArchived: true } : {}),
      ...(detail.tabArchived && detail.tabArchivedAt !== undefined
        ? { tabArchivedAt: detail.tabArchivedAt }
        : {}),
      ...(detail.openPaneCount && detail.openPaneCount > 0
        ? { openPaneCount: detail.openPaneCount }
        : {}),
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      messageCount,
      lastPreview: preview,
    }
  }

  private async writeSessionUnlocked(
    detail: AgentSessionDetail,
    opts?: { skipIndexIfMetaUnchanged?: boolean }
  ): Promise<void> {
    const meta = this.extractMeta(detail)
    detail.messageCount = meta.messageCount
    detail.lastPreview = meta.lastPreview
    if (meta.firstUserPrompt !== undefined) detail.firstUserPrompt = meta.firstUserPrompt
    else delete detail.firstUserPrompt
    this.rememberSessionCache(detail)
    await writeAtomic(this.sessionFile(detail.id), serializeSessionForDisk(detail))
    const index = await this.readIndex()
    const pos = index.findIndex((item) => item.id === detail.id)
    if (pos >= 0) {
      const prev = index[pos]
      if (
        opts?.skipIndexIfMetaUnchanged &&
        prev.title === meta.title &&
        prev.messageCount === meta.messageCount &&
        prev.lastPreview === meta.lastPreview &&
        prev.firstUserPrompt === meta.firstUserPrompt &&
        prev.tabLabelCustom === meta.tabLabelCustom &&
        prev.pinned === meta.pinned &&
        prev.unread === meta.unread &&
        prev.archived === meta.archived &&
        prev.tabArchived === meta.tabArchived &&
        prev.openPaneCount === meta.openPaneCount
      ) {
        index[pos] = meta
        this.indexCache = index
        return
      }
      index[pos] = meta
    } else {
      index.push(meta)
    }
    await this.writeIndex(index)
  }

  private async batchWriteDetailsUnlocked(
    details: AgentSessionDetail[],
    existingIndex?: AgentSessionMeta[]
  ): Promise<void> {
    const index = existingIndex ? [...existingIndex] : await this.readIndex()
    const byId = new Map<string, AgentSessionMeta>()
    for (const detail of details) {
      const meta = this.extractMeta(detail)
      detail.messageCount = meta.messageCount
      detail.lastPreview = meta.lastPreview
      if (meta.firstUserPrompt !== undefined) detail.firstUserPrompt = meta.firstUserPrompt
      else delete detail.firstUserPrompt
      this.rememberSessionCache(detail)
      await writeAtomic(this.sessionFile(detail.id), serializeSessionForDisk(detail))
      byId.set(detail.id, meta)
    }
    const updatedIndex = index.map((item) => {
      const next = byId.get(item.id)
      if (next) {
        byId.delete(item.id)
        return next
      }
      return item
    })
    for (const added of byId.values()) {
      updatedIndex.push(added)
    }
    await this.writeIndex(updatedIndex)
  }

  private compactActiveTabOrders(details: AgentSessionDetail[]): void {
    const active = details
      .filter((d) => !d.tabArchived)
      .sort((a, b) => {
        const ao = a.tabOrder ?? Number.MAX_SAFE_INTEGER
        const bo = b.tabOrder ?? Number.MAX_SAFE_INTEGER
        if (ao !== bo) return ao - bo
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
        return a.id.localeCompare(b.id)
      })
    active.forEach((d, idx) => {
      d.tabOrder = idx
    })
    for (const d of details) {
      if (d.tabArchived) {
        delete d.tabOrder
      }
    }
  }

  private buildGroupSummaryFromMetas(
    groupId: string,
    metas: AgentSessionMeta[]
  ): AgentSessionGroupSummary | null {
    if (metas.length === 0) return null
    const activeTabs = metas
      .filter((m) => !m.tabArchived)
      .sort((a, b) => {
        const ao = a.tabOrder ?? Number.MAX_SAFE_INTEGER
        const bo = b.tabOrder ?? Number.MAX_SAFE_INTEGER
        if (ao !== bo) return ao - bo
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
        return a.id.localeCompare(b.id)
      })
    const archivedTabs = metas
      .filter((m) => Boolean(m.tabArchived))
      .sort((a, b) => (b.tabArchivedAt ?? b.updatedAt) - (a.tabArchivedAt ?? a.updatedAt))
    const primary = activeTabs[0] ?? archivedTabs[0] ?? metas[0]
    const updatedAt = Math.max(...metas.map((m) => m.updatedAt))
    const archived = metas.every((m) => Boolean(m.archived))
    const archivedAtCandidates = metas
      .map((m) => m.archivedAt)
      .filter((v): v is number => typeof v === 'number')
    return {
      groupId,
      title: primary.groupTitle ?? primary.title,
      ...(primary.workspaceId ? { workspaceId: primary.workspaceId } : {}),
      pinned: metas.some((m) => m.pinned),
      archived,
      ...(archived && archivedAtCandidates.length > 0
        ? { archivedAt: Math.max(...archivedAtCandidates) }
        : {}),
      updatedAt,
      activeTabs,
      archivedTabs,
    }
  }

  private async resolveGroupMembersUnlocked(
    targetId: string,
    index: AgentSessionMeta[]
  ): Promise<{ groupId: string | undefined; details: AgentSessionDetail[] }> {
    const loadShallow = async (id: string): Promise<AgentSessionDetail | null> => {
      const raw = await this.loadSessionRaw(id)
      return raw ? { ...raw } : null
    }
    const byGroup = index.filter((m) => m.groupId === targetId)
    if (byGroup.length > 0) {
      const details: AgentSessionDetail[] = []
      for (const m of byGroup) {
        const d = await loadShallow(m.id)
        if (d) details.push(d)
      }
      return { groupId: targetId, details }
    }
    const singleMeta = index.find((m) => m.id === targetId)
    if (!singleMeta) {
      const direct = await loadShallow(targetId)
      if (!direct) return { groupId: undefined, details: [] }
      if (!direct.groupId) return { groupId: undefined, details: [direct] }
      const siblings = index.filter((m) => m.groupId === direct.groupId && m.id !== direct.id)
      const details: AgentSessionDetail[] = [direct]
      for (const m of siblings) {
        const d = await loadShallow(m.id)
        if (d) details.push(d)
      }
      return { groupId: direct.groupId, details }
    }
    if (singleMeta.groupId) {
      const groupMetas = index.filter((m) => m.groupId === singleMeta.groupId)
      const details: AgentSessionDetail[] = []
      for (const m of groupMetas) {
        const d = await loadShallow(m.id)
        if (d) details.push(d)
      }
      return { groupId: singleMeta.groupId, details }
    }
    const single = await loadShallow(singleMeta.id)
    return { groupId: undefined, details: single ? [single] : [] }
  }

  async listSessions(): Promise<AgentSessionMeta[]> {
    const index = await this.readIndex()
    return [...index].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
  }

  async getSessionMeta(sessionId: string): Promise<AgentSessionMeta | null> {
    if (!isValidSessionId(sessionId)) return null
    const index = await this.readIndex()
    return index.find((m) => m.id === sessionId) ?? null
  }

  /**
   * 仅更新会话轻量分栏计数 `openPaneCount`（`0` 时移除字段），走串行写队列同步
   * `sessionCache`、`<sessionId>.json` 与 `index.json`，避免后续消息 `extractMeta` 覆盖抹除。
   */
  async updateSessionOpenPaneCount(
    sessionId: string,
    openPaneCount: number
  ): Promise<AgentSessionMeta | null> {
    if (!isValidSessionId(sessionId)) return null
    const normalized =
      typeof openPaneCount === 'number' && Number.isFinite(openPaneCount) && openPaneCount > 0
        ? Math.floor(openPaneCount)
        : 0
    return this.enqueue(async () => {
      const raw = await this.loadSessionRaw(sessionId)
      if (!raw) return null
      const prev = raw.openPaneCount && raw.openPaneCount > 0 ? raw.openPaneCount : 0
      if (prev === normalized) {
        return this.extractMeta(raw)
      }
      const detail: AgentSessionDetail = { ...raw }
      if (normalized > 0) {
        detail.openPaneCount = normalized
      } else {
        delete detail.openPaneCount
      }
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  private async loadSessionRaw(sessionId: string): Promise<AgentSessionDetail | null> {
    let targetPath: string
    try {
      targetPath = this.sessionFile(sessionId)
    } catch {
      return null
    }
    const cached = this.sessionCache.get(sessionId)
    if (cached) {
      this.rememberSessionCache(cached)
      return cached
    }
    try {
      const raw = await fsp.readFile(targetPath, 'utf8')
      const parsed = JSON.parse(raw) as AgentSessionDetail
      if (!parsed || typeof parsed.id !== 'string' || !Array.isArray(parsed.messages)) {
        return null
      }
      const hydrated = hydrateSessionFromDisk(parsed)
      this.rememberSessionCache(hydrated)
      return hydrated
    } catch {
      return null
    }
  }

  async getSession(sessionId: string): Promise<AgentSessionDetail | null> {
    const raw = await this.loadSessionRaw(sessionId)
    return raw ? structuredClone(raw) : null
  }

  async getSessionReadOnly(sessionId: string): Promise<Readonly<AgentSessionDetail> | null> {
    return this.loadSessionRaw(sessionId)
  }

  async getSessionView(
    sessionId: string,
    opts?: AgentSessionViewOptions
  ): Promise<AgentSessionViewResult | null> {
    const raw = await this.loadSessionRaw(sessionId)
    if (!raw) return null
    const cursor = buildSessionViewCursor(raw)
    if (opts?.cursor && sessionViewCursorsMatch(opts.cursor, cursor)) {
      return { unchanged: true, cursor }
    }
    const { detail, pagination } = projectSessionDetailSliceForUi(raw, {
      limitEntries: opts?.limitEntries,
      anchorEntryId: opts?.anchorEntryId,
    })
    return {
      unchanged: false,
      cursor,
      detail,
      pagination,
    }
  }

  async getSessionOlderMessages(
    sessionId: string,
    opts: AgentSessionOlderMessagesOptions
  ): Promise<AgentSessionOlderMessagesResult | null> {
    const raw = await this.loadSessionRaw(sessionId)
    if (!raw) return null
    const ranges = computeConversationEntryRanges(raw.messages)
    const endEntryIdx = ranges.findIndex((r) =>
      r.messageIndices.some((idx) => raw.messages[idx].id === opts.beforeMessageId)
    )
    if (endEntryIdx <= 0) {
      return {
        messages: [],
        loadedEntryCount: 0,
        olderEntryCount: 0,
        hasOlder: false,
        oldestMessageId: null,
        totalEntryCount: ranges.length,
      }
    }
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limitEntries ?? 10)))
    const startEntryIdx = Math.max(0, endEntryIdx - limit)
    const projectedOlder: AgentSessionMessage[] = []
    for (let i = startEntryIdx; i < endEntryIdx; i += 1) {
      for (const msgIdx of ranges[i].messageIndices) {
        projectedOlder.push(projectMessageForUi(raw.messages[msgIdx]))
      }
    }
    return {
      messages: projectedOlder,
      loadedEntryCount: endEntryIdx - startEntryIdx,
      olderEntryCount: startEntryIdx,
      hasOlder: startEntryIdx > 0,
      oldestMessageId: projectedOlder[0]?.id ?? null,
      totalEntryCount: ranges.length,
    }
  }

  async getToolCallDetail(
    sessionId: string,
    toolCallId: string
  ): Promise<AgentToolCallDetailPayload | null> {
    if (!toolCallId) return null
    const raw = await this.loadSessionRaw(sessionId)
    if (!raw) return null
    for (let i = raw.messages.length - 1; i >= 0; i -= 1) {
      const msg = raw.messages[i]
      if (msg.blocks) {
        for (const blk of msg.blocks) {
          if (blk.kind === 'tool-call' && blk.toolCall.id === toolCallId) {
            const tc = blk.toolCall
            return structuredClone({
              id: tc.id,
              args: tc.args,
              ...(tc.result !== undefined ? { result: tc.result } : {}),
              ...(tc.detail !== undefined ? { detail: tc.detail } : {}),
              ...(tc.error !== undefined ? { error: tc.error } : {}),
              ...(tc.truncated !== undefined ? { truncated: tc.truncated } : {}),
              ...(tc.progressMessages !== undefined ? { progressMessages: tc.progressMessages } : {}),
            })
          }
        }
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          if (tc.id === toolCallId) {
            return structuredClone({
              id: tc.id,
              args: tc.args,
              ...(tc.result !== undefined ? { result: tc.result } : {}),
              ...(tc.detail !== undefined ? { detail: tc.detail } : {}),
              ...(tc.error !== undefined ? { error: tc.error } : {}),
              ...(tc.truncated !== undefined ? { truncated: tc.truncated } : {}),
              ...(tc.progressMessages !== undefined ? { progressMessages: tc.progressMessages } : {}),
            })
          }
        }
      }
    }
    return null
  }

  async getSessionTimelineSlice(
    sessionId: string,
    opts?: {
      beforeMessageId?: string
      limit?: number
      cursorLastMessageId?: string | null
    }
  ): Promise<{
    sessionMeta: AgentSessionMeta
    messages: AgentSessionMessage[]
    hasOlder: boolean
    nextBeforeMessageId: string | null
    latestMessageId: string | null
    cursorMatched: boolean
  } | null> {
    const raw = await this.loadSessionRaw(sessionId)
    if (!raw) return null
    const { messages: allMessages, approvals: _approvals, ...metaFields } = raw
    const sessionMeta: AgentSessionMeta = structuredClone(metaFields)
    const latestMessageId = allMessages.length > 0 ? allMessages[allMessages.length - 1].id : null

    if (
      !opts?.beforeMessageId &&
      opts?.cursorLastMessageId !== undefined &&
      opts.cursorLastMessageId === latestMessageId
    ) {
      return {
        sessionMeta,
        messages: [],
        hasOlder: false,
        nextBeforeMessageId: null,
        latestMessageId,
        cursorMatched: true,
      }
    }

    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 40)))
    const isTimelineVisibleMessage = (msg: AgentSessionMessage): boolean =>
      !(
        msg.role === 'tool' ||
        (msg.role === 'system' && msg.kind !== 'summary' && msg.kind !== 'error')
      )
    const visibleMessages = allMessages.filter(isTimelineVisibleMessage)
    let endIdx = visibleMessages.length
    if (opts?.beforeMessageId) {
      const visibleIdx = visibleMessages.findIndex((m) => m.id === opts.beforeMessageId)
      if (visibleIdx >= 0) {
        endIdx = visibleIdx
      } else {
        const rawIdx = allMessages.findIndex((m) => m.id === opts.beforeMessageId)
        if (rawIdx >= 0) {
          let countBefore = 0
          for (let i = 0; i < rawIdx; i += 1) {
            if (isTimelineVisibleMessage(allMessages[i])) countBefore += 1
          }
          endIdx = countBefore
        }
      }
    }
    const startIdx = Math.max(0, endIdx - limit)
    const messages = structuredClone(visibleMessages.slice(startIdx, endIdx))
    const hasOlder = startIdx > 0
    return {
      sessionMeta,
      messages,
      hasOlder,
      nextBeforeMessageId: hasOlder && messages.length > 0 ? messages[0].id : null,
      latestMessageId,
      cursorMatched: false,
    }
  }

  async createSession(opts?: {
    title?: string
    runtimeId?: string
    workspaceId?: string
    sessionKind?: 'worker' | 'router'
    routerId?: string
    parentRouterId?: string
    subagentId?: string
    subagentName?: string
    providerKind?: 'llm' | 'acp'
    providerId?: string
    modelId?: string
    reasoningEffort?: string
    modeId?: string
    tags?: string[]
  }): Promise<AgentSessionDetail> {
    return this.enqueue(async () => {
      const now = Date.now()
      const id = makeSessionId()
      const tags = opts?.tags
        ? Array.from(new Set(opts.tags.map((t) => t.trim()).filter(Boolean)))
        : undefined
      const detail: AgentSessionDetail = {
        id,
        title: opts?.title?.trim() || '新对话',
        pinned: false,
        runtimeId: opts?.runtimeId || 'builtin',
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts?.sessionKind ? { sessionKind: opts.sessionKind } : {}),
        ...(opts?.routerId ? { routerId: opts.routerId } : {}),
        ...(opts?.parentRouterId ? { parentRouterId: opts.parentRouterId } : {}),
        ...(opts?.subagentId ? { subagentId: opts.subagentId } : {}),
        ...(opts?.subagentName ? { subagentName: opts.subagentName } : {}),
        ...(opts?.providerKind ? { providerKind: opts.providerKind } : {}),
        ...(opts?.providerId ? { providerId: opts.providerId } : {}),
        ...(opts?.modelId ? { modelId: opts.modelId } : {}),
        ...(opts?.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        ...(opts?.modeId ? { modeId: opts.modeId } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
        messages: [],
        approvals: [],
      }
      await this.writeSessionUnlocked(detail)
      return detail
    })
  }

  async appendMessage(
    sessionId: string,
    msg: Omit<AgentSessionMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
    opts?: {
      markUnreadIfActive?: boolean | (() => boolean)
      onWritten?: (info: { unreadChanged: boolean; unread: boolean; groupId?: string }) => void
    }
  ): Promise<AgentSessionMessage> {
    return this.enqueue(async () => {
      const raw = await this.loadSessionRaw(sessionId)
      if (!raw) throw new Error(`Session not found: ${sessionId}`)
      const prevUnread = Boolean(raw.unread)
      const entry: AgentSessionMessage = {
        ...msg,
        id: msg.id ?? `msg-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
        createdAt: msg.createdAt ?? Date.now(),
      }
      const detail: AgentSessionDetail = {
        ...raw,
        messages: [...raw.messages, entry],
        updatedAt: Date.now(),
      }
      const wantUnread =
        typeof opts?.markUnreadIfActive === 'function'
          ? Boolean(opts.markUnreadIfActive())
          : Boolean(opts?.markUnreadIfActive)
      if (wantUnread && !detail.archived && !detail.tabArchived) {
        detail.unread = true
      }
      if (
        entry.role === 'user' &&
        (entry.content.trim().length > 0 || Boolean(entry.attachments?.length))
      ) {
        const titleSource = entry.content.trim().length > 0
          ? entry.content
          : `图片 · ${entry.attachments![0].name}`
        if (detail.groupId) {
          const index = await this.readIndex()
          const { details } = await this.resolveGroupMembersUnlocked(detail.groupId, index)
          const allMembers = details.map((d) => (d.id === detail.id ? detail : d))
          const currentGroupTitle = detail.groupTitle ?? detail.title
          const anyNonDefaultGroupTitle = allMembers.some(
            (m) => m.groupTitle !== undefined && !isDefaultSessionTitle(m.groupTitle)
          )
          if (isDefaultSessionTitle(currentGroupTitle) && !anyNonDefaultGroupTitle) {
            const nextTitle = makeTitleFromPrompt(titleSource)
            for (const m of allMembers) {
              m.groupTitle = nextTitle
              if (isDefaultSessionTitle(m.title)) {
                m.title = nextTitle
              }
            }
            await this.batchWriteDetailsUnlocked(allMembers, index)
            opts?.onWritten?.({
              unreadChanged: !prevUnread && Boolean(detail.unread),
              unread: Boolean(detail.unread),
              ...(detail.groupId ? { groupId: detail.groupId } : {}),
            })
            return entry
          }
        } else if (isDefaultSessionTitle(detail.title)) {
          detail.title = makeTitleFromPrompt(titleSource)
        }
      }
      await this.writeSessionUnlocked(detail)
      opts?.onWritten?.({
        unreadChanged: !prevUnread && Boolean(detail.unread),
        unread: Boolean(detail.unread),
        ...(detail.groupId ? { groupId: detail.groupId } : {}),
      })
      return entry
    })
  }

  async updateMessage(
    sessionId: string,
    messageId: string,
    patch: Partial<Pick<AgentSessionMessage, 'content' | 'reasoning' | 'toolCalls' | 'blocks'>>
  ): Promise<AgentSessionMessage | null> {
    return this.enqueue(async () => {
      const raw = await this.loadSessionRaw(sessionId)
      if (!raw) return null
      const idx = raw.messages.findIndex((m) => m.id === messageId)
      if (idx < 0) return null
      const updated: AgentSessionMessage = {
        ...raw.messages[idx],
        ...patch,
      }
      const nextMessages = [...raw.messages]
      nextMessages[idx] = updated
      const detail: AgentSessionDetail = {
        ...raw,
        messages: nextMessages,
        updatedAt: Date.now(),
      }
      await this.writeSessionUnlocked(detail, { skipIndexIfMetaUnchanged: true })
      return updated
    })
  }

  async recordApproval(sessionId: string, record: AgentApprovalRecord): Promise<void> {
    await this.enqueue(async () => {
      const raw = await this.loadSessionRaw(sessionId)
      if (!raw) return
      const detail: AgentSessionDetail = {
        ...raw,
        approvals: [...raw.approvals, record],
        updatedAt: Date.now(),
      }
      await this.writeSessionUnlocked(detail)
    })
  }

  async renameSession(sessionId: string, title: string): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(sessionId, index)
      if (details.length === 0) return null
      const clean = title.trim()
      const now = Date.now()
      if (groupId && !details.some((d) => d.sessionKind === 'router')) {
        for (const d of details) {
          const next = clean || d.groupTitle || d.title
          d.groupTitle = next
          d.title = next
          d.updatedAt = now
        }
        await this.batchWriteDetailsUnlocked(details, index)
        const target = details.find((d) => d.id === sessionId) ?? details[0]
        return this.extractMeta(target)
      }
      const target = details[0]
      target.title = clean || target.title
      target.updatedAt = now
      await this.writeSessionUnlocked(target)
      return this.extractMeta(target)
    })
  }

  async pinSession(sessionId: string, pinned: boolean): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(sessionId, index)
      if (details.length === 0) return null
      const now = Date.now()
      if (groupId && !details.some((d) => d.sessionKind === 'router')) {
        for (const d of details) {
          d.pinned = Boolean(pinned)
          d.updatedAt = now
        }
        await this.batchWriteDetailsUnlocked(details, index)
        const target = details.find((d) => d.id === sessionId) ?? details[0]
        return this.extractMeta(target)
      }
      const target = details[0]
      target.pinned = Boolean(pinned)
      target.updatedAt = now
      await this.writeSessionUnlocked(target)
      return this.extractMeta(target)
    })
  }

  async archiveSession(sessionId: string, archived: boolean): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(sessionId, index)
      if (details.length === 0) return null
      const now = Date.now()
      if (groupId && !details.some((d) => d.sessionKind === 'router')) {
        for (const d of details) {
          if (archived) {
            d.archived = true
            d.archivedAt = now
            d.pinned = false
            delete d.unread
          } else {
            delete d.archived
            delete d.archivedAt
          }
          d.updatedAt = now
        }
        await this.batchWriteDetailsUnlocked(details, index)
        const target = details.find((d) => d.id === sessionId) ?? details[0]
        return this.extractMeta(target)
      }
      const target = details[0]
      if (archived) {
        target.archived = true
        target.archivedAt = now
        target.pinned = false
        delete target.unread
      } else {
        delete target.archived
        delete target.archivedAt
      }
      target.updatedAt = now
      await this.writeSessionUnlocked(target)
      return this.extractMeta(target)
    })
  }

  async moveSessionToWorkspace(
    sessionId: string,
    workspaceId: string | null
  ): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(sessionId, index)
      if (details.length === 0) return null
      const now = Date.now()
      const cleanWs = workspaceId && workspaceId.trim() ? workspaceId.trim() : null
      if (groupId && !details.some((d) => d.sessionKind === 'router')) {
        for (const d of details) {
          if (cleanWs) d.workspaceId = cleanWs
          else delete d.workspaceId
          d.updatedAt = now
        }
        await this.batchWriteDetailsUnlocked(details, index)
        const target = details.find((d) => d.id === sessionId) ?? details[0]
        return this.extractMeta(target)
      }
      const target = details[0]
      if (cleanWs) target.workspaceId = cleanWs
      else delete target.workspaceId
      target.updatedAt = now
      await this.writeSessionUnlocked(target)
      return this.extractMeta(target)
    })
  }

  // ---- 多 Agent 会话组与页签管理（6 条原子不变量） ----

  async getSessionGroupSummary(targetId: string): Promise<AgentSessionGroupSummary | null> {
    const index = await this.readIndex()
    const byGroup = index.filter((m) => m.groupId === targetId)
    if (byGroup.length > 0) {
      return this.buildGroupSummaryFromMetas(targetId, byGroup)
    }
    const single = index.find((m) => m.id === targetId)
    if (!single) return null
    if (single.groupId) {
      const members = index.filter((m) => m.groupId === single.groupId)
      return this.buildGroupSummaryFromMetas(single.groupId, members)
    }
    return this.buildGroupSummaryFromMetas(single.id, [single])
  }

  async getGroupMemberIds(targetId: string): Promise<string[]> {
    const index = await this.readIndex()
    const byGroup = index.filter((m) => m.groupId === targetId)
    if (byGroup.length > 0) return byGroup.map((m) => m.id)
    const single = index.find((m) => m.id === targetId)
    if (!single) return []
    if (single.groupId && single.sessionKind !== 'router') {
      return index.filter((m) => m.groupId === single.groupId).map((m) => m.id)
    }
    return [single.id]
  }

  async renameSessionGroup(
    targetId: string,
    title: string
  ): Promise<AgentSessionGroupSummary | null> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(targetId, index)
      if (details.length === 0) return null
      const clean = title.trim()
      const now = Date.now()
      const isGroup = Boolean(groupId) && !details.some((d) => d.sessionKind === 'router')
      for (const d of details) {
        const next = clean || d.groupTitle || d.title
        if (isGroup) d.groupTitle = next
        d.title = next
        d.updatedAt = now
      }
      await this.batchWriteDetailsUnlocked(details, index)
      return this.buildGroupSummaryFromMetas(
        groupId ?? details[0].id,
        details.map((d) => this.extractMeta(d))
      )
    })
  }

  async pinSessionGroup(
    targetId: string,
    pinned: boolean
  ): Promise<AgentSessionGroupSummary | null> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(targetId, index)
      if (details.length === 0) return null
      const now = Date.now()
      for (const d of details) {
        d.pinned = Boolean(pinned)
        d.updatedAt = now
      }
      await this.batchWriteDetailsUnlocked(details, index)
      return this.buildGroupSummaryFromMetas(
        groupId ?? details[0].id,
        details.map((d) => this.extractMeta(d))
      )
    })
  }

  async moveSessionGroupToWorkspace(
    targetId: string,
    workspaceId: string | null
  ): Promise<AgentSessionGroupSummary | null> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(targetId, index)
      if (details.length === 0) return null
      const now = Date.now()
      const cleanWs = workspaceId && workspaceId.trim() ? workspaceId.trim() : null
      for (const d of details) {
        if (cleanWs) d.workspaceId = cleanWs
        else delete d.workspaceId
        d.updatedAt = now
      }
      await this.batchWriteDetailsUnlocked(details, index)
      return this.buildGroupSummaryFromMetas(
        groupId ?? details[0].id,
        details.map((d) => this.extractMeta(d))
      )
    })
  }

  async archiveSessionGroup(
    targetId: string,
    archived: boolean
  ): Promise<AgentSessionGroupSummary | null> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(targetId, index)
      if (details.length === 0) return null
      const now = Date.now()
      for (const d of details) {
        if (archived) {
          d.archived = true
          d.archivedAt = now
          d.pinned = false
          delete d.unread
        } else {
          delete d.archived
          delete d.archivedAt
        }
        d.updatedAt = now
      }
      await this.batchWriteDetailsUnlocked(details, index)
      return this.buildGroupSummaryFromMetas(
        groupId ?? details[0].id,
        details.map((d) => this.extractMeta(d))
      )
    })
  }

  async addAgentToSession(
    targetId: string,
    opts: AddAgentToSessionOptions
  ): Promise<AddAgentToSessionResult> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const resolved = await this.resolveGroupMembersUnlocked(targetId, index)
      if (resolved.details.length === 0) {
        return { ok: false, errorCode: 'NOT_FOUND', error: `未找到会话或会话组: ${targetId}` }
      }
      if (resolved.details.some((d) => d.sessionKind === 'router')) {
        return {
          ok: false,
          errorCode: 'ROUTER_SESSION_FORBIDDEN',
          error: '路由自身会话不支持添加多 Agent 页签',
        }
      }

      const activeMembers = resolved.details.filter((d) => !d.tabArchived)
      if (activeMembers.length >= MAX_ACTIVE_AGENTS_PER_SESSION) {
        return {
          ok: false,
          errorCode: 'MAX_ACTIVE_TABS_REACHED',
          error: `单会话活跃 Agent 页签已达上限（最多 ${MAX_ACTIVE_AGENTS_PER_SESSION} 个）`,
        }
      }
      if (resolved.details.length >= MAX_TOTAL_AGENTS_PER_SESSION) {
        return {
          ok: false,
          errorCode: 'MAX_TOTAL_TABS_REACHED',
          error: `单会话 Agent 页签总数（含已归档）已达上限（最多 ${MAX_TOTAL_AGENTS_PER_SESSION} 个）`,
        }
      }

      // 强制校验种子同组边界
      let seedMessage: AgentSessionMessage | null = null
      if (opts.seedFromSessionId?.trim()) {
        const seedId = opts.seedFromSessionId.trim()
        const seedSource = resolved.details.find((d) => d.id === seedId)
        if (!seedSource) {
          return {
            ok: false,
            errorCode: 'OUT_OF_SCOPE',
            error: `seedFromSessionId (${seedId}) 不属于当前会话组，禁止跨组读取历史`,
          }
        }
        seedMessage = buildSeedSummaryMessage(seedSource)
      }

      let validatedLabel: string | undefined
      if (opts.tabLabel !== undefined && opts.tabLabel.trim().length > 0) {
        const parsedLabel = SessionTabLabelSchema.safeParse(opts.tabLabel)
        if (!parsedLabel.success) {
          return {
            ok: false,
            errorCode: 'INVALID_INPUT',
            error: parsedLabel.error.issues[0]?.message ?? '页签名称不合法',
          }
        }
        validatedLabel = parsedLabel.data
      }

      const now = Date.now()
      const groupId = resolved.groupId ?? makeGroupId()
      const anchor = activeMembers[0] ?? resolved.details[0]
      const groupTitle = anchor.groupTitle ?? anchor.title
      const inheritedParentRouterId =
        opts.parentRouterId?.trim() ||
        resolved.details.find((d) => Boolean(d.parentRouterId))?.parentRouterId

      // 懒升级单会话：回填原成员组信息、序号与默认标签
      if (!resolved.groupId) {
        for (const d of resolved.details) {
          d.groupId = groupId
          d.groupTitle = groupTitle
          if (d.tabOrder === undefined && !d.tabArchived) d.tabOrder = 0
          if (!d.tabLabel) d.tabLabel = deriveTabLabelFromDetail(d)
        }
      }

      const runtimeId = opts.runtimeId?.trim() || 'builtin'
      const providerKind = opts.providerKind ?? (runtimeId === 'builtin' ? 'llm' : 'acp')
      const providerId =
        opts.providerId?.trim() || (runtimeId !== 'builtin' ? runtimeId : undefined)
      const tags = opts.tags
        ? Array.from(new Set(opts.tags.map((t) => t.trim()).filter(Boolean)))
        : undefined
      const insertOrder =
        opts.insertAtOrder !== undefined && Number.isFinite(opts.insertAtOrder)
          ? Math.max(0, Math.min(activeMembers.length, Math.floor(opts.insertAtOrder)))
          : activeMembers.length

      const newSession: AgentSessionDetail = {
        id: makeSessionId(),
        title: groupTitle,
        pinned: resolved.details.some((d) => d.pinned),
        ...(anchor.archived ? { archived: true, archivedAt: anchor.archivedAt ?? now } : {}),
        runtimeId,
        ...(anchor.workspaceId ? { workspaceId: anchor.workspaceId } : {}),
        sessionKind: 'worker',
        ...(inheritedParentRouterId ? { parentRouterId: inheritedParentRouterId } : {}),
        ...(opts.subagentId?.trim() ? { subagentId: opts.subagentId.trim() } : {}),
        ...(opts.subagentName?.trim() ? { subagentName: opts.subagentName.trim() } : {}),
        providerKind,
        ...(providerId ? { providerId } : {}),
        ...(opts.modelId?.trim() ? { modelId: opts.modelId.trim() } : {}),
        ...(opts.reasoningEffort?.trim() && opts.reasoningEffort.trim() !== 'default'
          ? { reasoningEffort: opts.reasoningEffort.trim() }
          : {}),
        ...(opts.modeId?.trim() ? { modeId: opts.modeId.trim() } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        groupId,
        groupTitle,
        tabOrder: insertOrder,
        tabLabel:
          validatedLabel ??
          deriveTabLabelFromDetail({
            subagentName: opts.subagentName,
            modelId: opts.modelId,
            runtimeId,
          }),
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
        messages: seedMessage ? [seedMessage] : [],
        approvals: [],
      }

      // 将既有活跃成员插入点之后序号顺延后统一紧缩
      const sortedActive = [...activeMembers].sort(
        (a, b) => (a.tabOrder ?? 0) - (b.tabOrder ?? 0)
      )
      sortedActive.splice(insertOrder, 0, newSession)
      sortedActive.forEach((d, idx) => {
        d.tabOrder = idx
      })
      const allDetails = [...resolved.details, newSession]
      this.compactActiveTabOrders(allDetails)
      await this.batchWriteDetailsUnlocked(allDetails, index)

      const tabs = sortedActive.map((d) => this.extractMeta(d))
      return {
        ok: true,
        groupId,
        session: newSession,
        tabs,
      }
    })
  }

  async createSessionGroup(opts: CreateSessionGroupOptions): Promise<CreateSessionGroupResult> {
    return this.enqueue(async () => {
      if (!Array.isArray(opts.agents) || opts.agents.length === 0) {
        return { ok: false, errorCode: 'INVALID_INPUT', error: '至少需要 1 个 Agent 配置' }
      }
      if (opts.agents.length > MAX_ACTIVE_AGENTS_PER_SESSION) {
        return {
          ok: false,
          errorCode: 'MAX_ACTIVE_TABS_REACHED',
          error: `单会话活跃 Agent 页签最多 ${MAX_ACTIVE_AGENTS_PER_SESSION} 个`,
        }
      }
      const now = Date.now()
      const groupId = makeGroupId()
      const groupTitle = opts.title?.trim() || '新对话'
      const workspaceId = opts.workspaceId?.trim() || undefined
      const baseTags = opts.tags
        ? Array.from(new Set(opts.tags.map((t) => t.trim()).filter(Boolean)))
        : []
      const details: AgentSessionDetail[] = []

      for (let i = 0; i < opts.agents.length; i++) {
        const spec = opts.agents[i]
        let validatedLabel: string | undefined
        if (spec.tabLabel !== undefined && spec.tabLabel.trim().length > 0) {
          const parsedLabel = SessionTabLabelSchema.safeParse(spec.tabLabel)
          if (!parsedLabel.success) {
            return {
              ok: false,
              errorCode: 'INVALID_INPUT',
              error: parsedLabel.error.issues[0]?.message ?? '页签名称不合法',
            }
          }
          validatedLabel = parsedLabel.data
        }
        if (spec.seedFromSessionId?.trim()) {
          const seedId = spec.seedFromSessionId.trim()
          const seedSource = details.find((d) => d.id === seedId)
          if (!seedSource) {
            return {
              ok: false,
              errorCode: 'OUT_OF_SCOPE',
              error: `seedFromSessionId (${seedId}) 不属于新建会话组，禁止跨组读取历史`,
            }
          }
        }
        const runtimeId = spec.runtimeId?.trim() || 'builtin'
        const providerKind = spec.providerKind ?? (runtimeId === 'builtin' ? 'llm' : 'acp')
        const providerId =
          spec.providerId?.trim() || (runtimeId !== 'builtin' ? runtimeId : undefined)
        const tags = Array.from(
          new Set([
            ...baseTags,
            ...(spec.tags ?? []).map((t) => t.trim()).filter(Boolean),
          ])
        )
        const parentRouterId = spec.parentRouterId?.trim() || opts.parentRouterId?.trim()
        details.push({
          id: makeSessionId(),
          title: groupTitle,
          pinned: false,
          runtimeId,
          ...(workspaceId ? { workspaceId } : {}),
          sessionKind: 'worker',
          ...(parentRouterId ? { parentRouterId } : {}),
          ...(spec.subagentId?.trim() ? { subagentId: spec.subagentId.trim() } : {}),
          ...(spec.subagentName?.trim() ? { subagentName: spec.subagentName.trim() } : {}),
          providerKind,
          ...(providerId ? { providerId } : {}),
          ...(spec.modelId?.trim() ? { modelId: spec.modelId.trim() } : {}),
          ...(spec.reasoningEffort?.trim() && spec.reasoningEffort.trim() !== 'default'
            ? { reasoningEffort: spec.reasoningEffort.trim() }
            : {}),
          ...(spec.modeId?.trim() ? { modeId: spec.modeId.trim() } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          groupId,
          groupTitle,
          tabOrder: i,
          tabLabel:
            validatedLabel ??
            deriveTabLabelFromDetail({
              subagentName: spec.subagentName,
              modelId: spec.modelId,
              runtimeId,
            }),
          createdAt: now + i,
          updatedAt: now + i,
          messageCount: 0,
          messages: [],
          approvals: [],
        })
      }

      const index = await this.readIndex()
      await this.batchWriteDetailsUnlocked(details, index)
      const metas = details.map((d) => this.extractMeta(d))
      const group = this.buildGroupSummaryFromMetas(groupId, metas)!
      return { ok: true, groupId, group, sessions: details }
    })
  }

  async updateSessionTab(
    sessionId: string,
    patch: { tabLabel: string }
  ): Promise<AgentSessionMeta | null> {
    const parsed = SessionTabLabelSchema.safeParse(patch.tabLabel)
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? '页签名称不合法')
    }
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail || detail.sessionKind === 'router') return null
      detail.tabLabel = parsed.data
      detail.tabLabelCustom = true
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async reorderSessionTabs(
    targetId: string,
    orderedSessionIds: string[]
  ): Promise<AgentSessionMeta[]> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { details } = await this.resolveGroupMembersUnlocked(targetId, index)
      if (details.length === 0) {
        throw new Error('NOT_FOUND: 未找到会话组')
      }
      if (details.some((d) => d.sessionKind === 'router')) {
        throw new Error('ROUTER_SESSION_FORBIDDEN: 路由会话不支持重排页签')
      }
      const active = details.filter((d) => !d.tabArchived)
      const uniqueInput = Array.from(new Set(orderedSessionIds))
      const activeIds = new Set(active.map((d) => d.id))
      if (
        uniqueInput.length !== active.length ||
        orderedSessionIds.length !== active.length ||
        !uniqueInput.every((id) => activeIds.has(id))
      ) {
        throw new Error('INVALID_TAB_ORDER: 排序列表必须与组内全部活跃页签完全一致')
      }
      const byId = new Map(active.map((d) => [d.id, d]))
      const ordered = uniqueInput.map((id, idx) => {
        const d = byId.get(id)!
        d.tabOrder = idx
        return d
      })
      for (const d of details) {
        if (d.tabArchived) delete d.tabOrder
      }
      await this.batchWriteDetailsUnlocked(details, index)
      return ordered.map((d) => this.extractMeta(d))
    })
  }

  async archiveAgentTab(sessionId: string): Promise<ArchiveAgentTabResult> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(sessionId, index)
      const target = details.find((d) => d.id === sessionId)
      if (!target) {
        return { ok: false, errorCode: 'NOT_FOUND', error: `未找到页签会话: ${sessionId}` }
      }
      if (details.some((d) => d.sessionKind === 'router')) {
        return {
          ok: false,
          errorCode: 'ROUTER_SESSION_FORBIDDEN',
          error: '路由自身会话不支持页签级归档',
        }
      }
      const activeSorted = details
        .filter((d) => !d.tabArchived)
        .sort((a, b) => {
          const ao = a.tabOrder ?? Number.MAX_SAFE_INTEGER
          const bo = b.tabOrder ?? Number.MAX_SAFE_INTEGER
          if (ao !== bo) return ao - bo
          return a.createdAt - b.createdAt
        })
      if (target.tabArchived) {
        return {
          ok: true,
          groupId,
          archivedSession: this.extractMeta(target),
          nextActiveSessionId: activeSorted[0]?.id,
        }
      }
      if (activeSorted.length <= 1) {
        return {
          ok: false,
          errorCode: 'LAST_ACTIVE_TAB_FORBIDDEN',
          error: '至少保留一个活跃页签',
        }
      }
      const curIdx = activeSorted.findIndex((d) => d.id === sessionId)
      const nextActiveSessionId =
        activeSorted[curIdx + 1]?.id ?? activeSorted[curIdx - 1]?.id
      const now = Date.now()
      target.tabArchived = true
      target.tabArchivedAt = now
      delete target.tabOrder
      delete target.unread
      target.updatedAt = now
      this.compactActiveTabOrders(details)
      await this.batchWriteDetailsUnlocked(details, index)
      return {
        ok: true,
        groupId,
        archivedSession: this.extractMeta(target),
        nextActiveSessionId,
      }
    })
  }

  async restoreAgentTab(sessionId: string): Promise<RestoreAgentTabResult> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId, details } = await this.resolveGroupMembersUnlocked(sessionId, index)
      const target = details.find((d) => d.id === sessionId)
      if (!target) {
        return { ok: false, errorCode: 'NOT_FOUND', error: `未找到页签会话: ${sessionId}` }
      }
      if (details.some((d) => d.sessionKind === 'router')) {
        return {
          ok: false,
          errorCode: 'ROUTER_SESSION_FORBIDDEN',
          error: '路由自身会话不支持页签级恢复',
        }
      }
      if (!target.tabArchived) {
        return { ok: true, groupId, session: this.extractMeta(target) }
      }
      const activeCount = details.filter((d) => !d.tabArchived).length
      if (activeCount >= MAX_ACTIVE_AGENTS_PER_SESSION) {
        return {
          ok: false,
          errorCode: 'MAX_ACTIVE_TABS_REACHED',
          error: `单会话活跃 Agent 页签已达上限（最多 ${MAX_ACTIVE_AGENTS_PER_SESSION} 个）`,
        }
      }
      delete target.tabArchived
      delete target.tabArchivedAt
      target.tabOrder = activeCount
      target.updatedAt = Date.now()
      this.compactActiveTabOrders(details)
      await this.batchWriteDetailsUnlocked(details, index)
      return { ok: true, groupId, session: this.extractMeta(target) }
    })
  }

  async replaceAgentTab(sessionId: string): Promise<ReplaceAgentTabResult> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const { groupId: existingGroupId, details } = await this.resolveGroupMembersUnlocked(
        sessionId,
        index
      )
      const target = details.find((d) => d.id === sessionId)
      if (!target) {
        return { ok: false, errorCode: 'NOT_FOUND', error: `未找到页签会话: ${sessionId}` }
      }
      if (details.some((d) => d.sessionKind === 'router')) {
        return {
          ok: false,
          errorCode: 'ROUTER_SESSION_FORBIDDEN',
          error: '路由自身会话不支持页签替换',
        }
      }
      if (target.archived || target.tabArchived) {
        return {
          ok: false,
          errorCode: 'AGENT_TAB_ARCHIVED',
          error: target.archived
            ? '该会话已归档，请先恢复后再清理重开'
            : '该 Agent 页签已归档，请先恢复后再清理重开',
        }
      }
      if (details.length >= MAX_TOTAL_AGENTS_PER_SESSION) {
        return {
          ok: false,
          errorCode: 'MAX_TOTAL_TABS_REACHED',
          error: `单会话 Agent 页签总数（含已归档）已达上限（最多 ${MAX_TOTAL_AGENTS_PER_SESSION} 个）`,
        }
      }

      const now = Date.now()
      const groupId = existingGroupId ?? makeGroupId()
      const groupTitle = target.groupTitle ?? target.title
      if (!existingGroupId) {
        for (const d of details) {
          d.groupId = groupId
          d.groupTitle = groupTitle
          if (d.tabOrder === undefined && !d.tabArchived) d.tabOrder = 0
          if (!d.tabLabel) d.tabLabel = deriveTabLabelFromDetail(d)
        }
      }

      const activeSorted = details
        .filter((d) => !d.tabArchived)
        .sort((a, b) => (a.tabOrder ?? 0) - (b.tabOrder ?? 0))
      const targetIdx = activeSorted.findIndex((d) => d.id === target.id)
      const replaceOrder = targetIdx >= 0 ? targetIdx : activeSorted.length

      const inheritedParentRouterId =
        target.parentRouterId ||
        details.find((d) => Boolean(d.parentRouterId))?.parentRouterId

      const replacement: AgentSessionDetail = {
        id: makeSessionId(),
        title: groupTitle,
        pinned: target.pinned,
        runtimeId: target.runtimeId,
        ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
        sessionKind: 'worker',
        ...(inheritedParentRouterId ? { parentRouterId: inheritedParentRouterId } : {}),
        ...(target.subagentId ? { subagentId: target.subagentId } : {}),
        ...(target.subagentName ? { subagentName: target.subagentName } : {}),
        ...(target.providerKind ? { providerKind: target.providerKind } : {}),
        ...(target.providerId ? { providerId: target.providerId } : {}),
        ...(target.modelId ? { modelId: target.modelId } : {}),
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
        ...(target.modeId ? { modeId: target.modeId } : {}),
        ...(target.tags && target.tags.length > 0 ? { tags: [...target.tags] } : {}),
        groupId,
        groupTitle,
        tabOrder: replaceOrder,
        tabLabel: target.tabLabel ?? deriveTabLabelFromDetail(target),
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
        messages: [],
        approvals: [],
      }

      target.tabArchived = true
      target.tabArchivedAt = now
      delete target.tabOrder
      delete target.unread
      target.updatedAt = now

      const nextActive = activeSorted.filter((d) => d.id !== target.id)
      nextActive.splice(replaceOrder, 0, replacement)
      nextActive.forEach((d, idx) => {
        d.tabOrder = idx
      })
      const allDetails = [...details, replacement]
      this.compactActiveTabOrders(allDetails)
      await this.batchWriteDetailsUnlocked(allDetails, index)

      return {
        ok: true,
        groupId,
        session: replacement,
        archivedSession: this.extractMeta(target),
      }
    })
  }

  async forkSessionToNewTab(
    sourceSessionId: string,
    opts: { throughMessageIndex: number; tabLabel?: string }
  ): Promise<ForkSessionTurnResult> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const resolved = await this.resolveGroupMembersUnlocked(sourceSessionId, index)
      const source = resolved.details.find((d) => d.id === sourceSessionId)
      if (!source) {
        return { ok: false, errorCode: 'NOT_FOUND', error: `未找到会话: ${sourceSessionId}` }
      }
      if (resolved.details.some((d) => d.sessionKind === 'router')) {
        return {
          ok: false,
          errorCode: 'ROUTER_SESSION_FORBIDDEN',
          error: '路由自身会话不支持分支页签',
        }
      }
      const activeMembers = resolved.details.filter((d) => !d.tabArchived)
      if (activeMembers.length >= MAX_ACTIVE_AGENTS_PER_SESSION) {
        return {
          ok: false,
          errorCode: 'MAX_ACTIVE_TABS_REACHED',
          error: `单会话活跃 Agent 页签已达上限（最多 ${MAX_ACTIVE_AGENTS_PER_SESSION} 个）`,
        }
      }
      if (resolved.details.length >= MAX_TOTAL_AGENTS_PER_SESSION) {
        return {
          ok: false,
          errorCode: 'MAX_TOTAL_TABS_REACHED',
          error: `单会话 Agent 页签总数（含已归档）已达上限（最多 ${MAX_TOTAL_AGENTS_PER_SESSION} 个）`,
        }
      }
      const throughIdx = opts.throughMessageIndex
      if (!Number.isInteger(throughIdx) || throughIdx < 0 || throughIdx >= source.messages.length) {
        return {
          ok: false,
          errorCode: 'INVALID_INPUT',
          error: `无效的分支消息位置: ${throughIdx}`,
        }
      }

      let validatedLabel: string
      if (opts.tabLabel !== undefined && opts.tabLabel.trim().length > 0) {
        const parsedLabel = SessionTabLabelSchema.safeParse(opts.tabLabel)
        if (!parsedLabel.success) {
          return {
            ok: false,
            errorCode: 'INVALID_INPUT',
            error: parsedLabel.error.issues[0]?.message ?? '页签名称不合法',
          }
        }
        validatedLabel = parsedLabel.data
      } else {
        validatedLabel = deriveBranchTabLabel(
          source.tabLabel ?? deriveTabLabelFromDetail(source),
          resolved.details.map((d) => d.tabLabel ?? deriveTabLabelFromDetail(d))
        )
      }

      const now = Date.now()
      const groupId = resolved.groupId ?? makeGroupId()
      const anchor = activeMembers[0] ?? resolved.details[0]
      const groupTitle = anchor.groupTitle ?? anchor.title
      const inheritedParentRouterId =
        source.parentRouterId ||
        resolved.details.find((d) => Boolean(d.parentRouterId))?.parentRouterId

      if (!resolved.groupId) {
        for (const d of resolved.details) {
          d.groupId = groupId
          d.groupTitle = groupTitle
          if (d.tabOrder === undefined && !d.tabArchived) d.tabOrder = 0
          if (!d.tabLabel) d.tabLabel = deriveTabLabelFromDetail(d)
        }
      }

      const newSessionId = makeSessionId()
      const srcAttDir = path.resolve(this.sessionAttachmentsDir(source.id))
      const dstAttDir = path.resolve(this.sessionAttachmentsDir(newSessionId))
      const copiedRelPathMap = new Map<string, string>()
      let createdDstAttDir = false

      const slice = source.messages.slice(0, throughIdx + 1)
      const clonedMessages: AgentSessionMessage[] = []
      try {
        for (let i = 0; i < slice.length; i += 1) {
          const cloned = structuredClone(slice[i])
          cloned.id = `msg-${now.toString(36)}-${i}-${Math.random().toString(16).slice(2, 6)}`
          if (cloned.attachments && cloned.attachments.length > 0) {
            const nextAtts: AgentSessionAttachment[] = []
            for (const att of cloned.attachments) {
              if (att.kind !== 'image') {
                nextAtts.push(att)
                continue
              }
              const cachedRel = copiedRelPathMap.get(att.relativePath)
              if (cachedRel) {
                nextAtts.push({ ...att, relativePath: cachedRel })
                continue
              }
              const srcAbs = path.resolve(this.agentDir, att.relativePath)
              if (!srcAbs.startsWith(`${srcAttDir}${path.sep}`)) continue
              const fileName = path.basename(srcAbs)
              if (!createdDstAttDir) {
                await fsp.mkdir(dstAttDir, { recursive: true })
                createdDstAttDir = true
              }
              const dstAbs = path.join(dstAttDir, fileName)
              try {
                await fsp.copyFile(srcAbs, dstAbs)
              } catch {
                continue
              }
              const nextRel = path.posix.join('attachments', newSessionId, fileName)
              copiedRelPathMap.set(att.relativePath, nextRel)
              nextAtts.push({ ...att, relativePath: nextRel })
            }
            if (nextAtts.length > 0) cloned.attachments = nextAtts
            else delete cloned.attachments
          }
          clonedMessages.push(cloned)
        }

        const sortedActive = [...activeMembers].sort(
          (a, b) => (a.tabOrder ?? 0) - (b.tabOrder ?? 0)
        )
        const sourceIdx = sortedActive.findIndex((d) => d.id === source.id)
        const insertOrder = sourceIdx >= 0 ? sourceIdx + 1 : sortedActive.length

        const newSession: AgentSessionDetail = {
          id: newSessionId,
          title: groupTitle,
          pinned: resolved.details.some((d) => d.pinned),
          ...(anchor.archived ? { archived: true, archivedAt: anchor.archivedAt ?? now } : {}),
          runtimeId: source.runtimeId,
          ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
          sessionKind: 'worker',
          ...(inheritedParentRouterId ? { parentRouterId: inheritedParentRouterId } : {}),
          ...(source.subagentId ? { subagentId: source.subagentId } : {}),
          ...(source.subagentName ? { subagentName: source.subagentName } : {}),
          ...(source.providerKind ? { providerKind: source.providerKind } : {}),
          ...(source.providerId ? { providerId: source.providerId } : {}),
          ...(source.modelId ? { modelId: source.modelId } : {}),
          ...(source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}),
          ...(source.modeId ? { modeId: source.modeId } : {}),
          ...(source.tags && source.tags.length > 0 ? { tags: [...source.tags] } : {}),
          groupId,
          groupTitle,
          tabOrder: insertOrder,
          tabLabel: validatedLabel,
          tabLabelCustom: true,
          createdAt: now,
          updatedAt: now,
          messageCount: 0,
          messages: clonedMessages,
          approvals: [],
        }

        sortedActive.splice(insertOrder, 0, newSession)
        sortedActive.forEach((d, idx) => {
          d.tabOrder = idx
        })
        const allDetails = [...resolved.details, newSession]
        this.compactActiveTabOrders(allDetails)
        await this.batchWriteDetailsUnlocked(allDetails, index)

        return {
          ok: true,
          groupId,
          session: newSession,
          tabs: sortedActive.map((d) => this.extractMeta(d)),
        }
      } catch (err) {
        if (createdDstAttDir) {
          await fsp.rm(dstAttDir, { recursive: true, force: true }).catch(() => undefined)
        }
        throw err
      }
    })
  }

  async truncateMessagesBefore(
    sessionId: string,
    userMessageId: string
  ): Promise<{ detail: AgentSessionDetail; removedCount: number } | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      const idx = detail.messages.findIndex((m) => m.id === userMessageId)
      if (idx < 0) return null
      const removedCount = detail.messages.length - idx
      detail.messages = detail.messages.slice(0, idx)
      detail.updatedAt = Date.now()
      if (
        detail.lastDistilledMessageId &&
        !detail.messages.some((m) => m.id === detail.lastDistilledMessageId)
      ) {
        delete detail.lastDistilledMessageId
        delete detail.lastDistilledAt
      }
      await this.writeSessionUnlocked(detail)
      return { detail, removedCount }
    })
  }

  async truncateMessagesAfterTurn(
    sessionId: string,
    userMessageId: string
  ): Promise<{ detail: AgentSessionDetail; removedCount: number } | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      const userIdx = detail.messages.findIndex((m) => m.id === userMessageId)
      if (userIdx < 0) return null
      let nextUserIdx = -1
      for (let i = userIdx + 1; i < detail.messages.length; i += 1) {
        const m = detail.messages[i]
        if (m.role === 'user' && m.kind !== 'summary' && m.kind !== 'error') {
          nextUserIdx = i
          break
        }
      }
      const cutIdx = nextUserIdx >= 0 ? nextUserIdx : detail.messages.length
      const removedCount = detail.messages.length - cutIdx
      if (removedCount > 0) {
        detail.messages = detail.messages.slice(0, cutIdx)
        detail.updatedAt = Date.now()
        if (
          detail.lastDistilledMessageId &&
          !detail.messages.some((m) => m.id === detail.lastDistilledMessageId)
        ) {
          delete detail.lastDistilledMessageId
          delete detail.lastDistilledAt
        }
        await this.writeSessionUnlocked(detail)
      }
      return { detail, removedCount }
    })
  }

  async markSeedSyncedToExternal(sessionId: string, messageId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return false
      const msg = detail.messages.find((m) => m.id === messageId)
      if (!msg?.seedMeta) return false
      msg.seedMeta = { ...msg.seedMeta, syncedToExternal: true }
      this.rememberSessionCache(detail)
      await writeAtomic(this.sessionFile(detail.id), serializeSessionForDisk(detail))
      return true
    })
  }

  async deleteSessionGroup(targetId: string): Promise<DeleteSessionGroupResult> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const byGroup = index.filter((m) => m.groupId === targetId)
      let idsToDelete: string[] = []
      let resolvedGroupId: string | undefined
      if (byGroup.length > 0) {
        resolvedGroupId = targetId
        idsToDelete = byGroup.map((m) => m.id)
      } else {
        const single = index.find((m) => m.id === targetId)
        if (!single) {
          return { ok: false, deletedSessionIds: [], errorCode: 'NOT_FOUND', error: `未找到会话或会话组: ${targetId}` }
        }
        if (single.groupId && single.sessionKind !== 'router') {
          resolvedGroupId = single.groupId
          idsToDelete = index.filter((m) => m.groupId === single.groupId).map((m) => m.id)
        } else {
          idsToDelete = [single.id]
        }
      }
      const deleteSet = new Set(idsToDelete)
      for (const id of idsToDelete) {
        this.sessionCache.delete(id)
        await fsp.rm(this.sessionFile(id), { force: true }).catch(() => undefined)
        await fsp.rm(this.sessionAttachmentsDir(id), { recursive: true, force: true }).catch(() => undefined)
      }
      const nextIndex = index.filter((m) => !deleteSet.has(m.id))
      await this.writeIndex(nextIndex)
      return { ok: true, groupId: resolvedGroupId, deletedSessionIds: idsToDelete }
    })
  }

  async setSessionParentRouter(sessionId: string, routerId: string): Promise<boolean> {
    const cleanRouterId = routerId.trim()
    if (!cleanRouterId) return false
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail || detail.sessionKind === 'router' || detail.parentRouterId) {
        return false
      }
      detail.parentRouterId = cleanRouterId
      await this.writeSessionUnlocked(detail)
      return true
    })
  }

  async markSessionUnread(sessionId: string, unread: boolean): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const raw = await this.loadSessionRaw(sessionId)
      if (!raw) return null
      const wantUnread = Boolean(unread)
      if (Boolean(raw.unread) === wantUnread) {
        return this.extractMeta(raw)
      }
      const detail: AgentSessionDetail = { ...raw }
      if (wantUnread) detail.unread = true
      else delete detail.unread
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async updateSessionMode(sessionId: string, modeId?: string): Promise<AgentSessionMeta | null> {
    const clean = modeId?.trim() || undefined
    return this.enqueue(async () => {
      const raw = await this.loadSessionRaw(sessionId)
      if (!raw) return null
      const detail: AgentSessionDetail = { ...raw }
      if (clean) detail.modeId = clean
      else delete detail.modeId
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async updateSessionTarget(
    sessionId: string,
    patch: {
      runtimeId: string
      providerKind?: 'llm' | 'acp'
      providerId?: string
      modelId?: string
      clearModelId?: boolean
      reasoningEffort?: string
      clearReasoningEffort?: boolean
      modeId?: string
      clearModeId?: boolean
      routerTargetOverridden?: boolean
    }
  ): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const raw = await this.loadSessionRaw(sessionId)
      if (!raw) return null
      const detail: AgentSessionDetail = { ...raw }
      detail.runtimeId = patch.runtimeId
      if (patch.providerKind) detail.providerKind = patch.providerKind
      else delete detail.providerKind
      if (patch.providerId) detail.providerId = patch.providerId
      else delete detail.providerId
      if (patch.modelId !== undefined && patch.modelId.trim()) {
        detail.modelId = patch.modelId.trim()
      } else if (patch.clearModelId) {
        delete detail.modelId
      }
      if (patch.reasoningEffort !== undefined && patch.reasoningEffort.trim()) {
        detail.reasoningEffort = patch.reasoningEffort.trim()
      } else if (patch.clearReasoningEffort) {
        delete detail.reasoningEffort
      }
      if (patch.modeId !== undefined && patch.modeId.trim()) {
        detail.modeId = patch.modeId.trim()
      } else if (patch.clearModeId) {
        delete detail.modeId
      }
      if (patch.routerTargetOverridden === true) {
        detail.routerTargetOverridden = true
      } else if (patch.routerTargetOverridden === false) {
        delete detail.routerTargetOverridden
      }
      if (detail.acpSessionRuntimeId && detail.acpSessionRuntimeId !== patch.runtimeId) {
        delete detail.acpSessionId
        delete detail.acpSessionCwd
        delete detail.acpSessionRuntimeId
      }
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async setSessionAcpBinding(
    sessionId: string,
    binding: { acpSessionId: string; cwd?: string; runtimeId: string } | null
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return false
      if (binding === null) {
        delete detail.acpSessionId
        delete detail.acpSessionCwd
        delete detail.acpSessionRuntimeId
      } else {
        detail.acpSessionId = binding.acpSessionId
        detail.acpSessionRuntimeId = binding.runtimeId
        if (binding.cwd && binding.cwd.trim()) detail.acpSessionCwd = binding.cwd.trim()
        else delete detail.acpSessionCwd
      }
      await this.writeSessionUnlocked(detail, { skipIndexIfMetaUnchanged: true })
      return true
    })
  }

  // ---- 本地工作区（`userdata/agent/workspaces.json`） ----

  private createDefaultWorkspace(now: number): AgentWorkspace {
    return {
      id: DEFAULT_WORKSPACE_ID,
      name: '默认工作区',
      rootPath: this.defaultWorkspaceDir,
      color: 'var(--desk-accent)',
      tags: ['default', 'daily', 'plugin'],
      description: '默认数据目录下的内置工作区（userdata/workspace），用于日常任务与插件编写。',
      isDefault: true,
      collapsed: false,
      sortOrder: -1,
      createdAt: now,
      updatedAt: now,
    }
  }

  private sortWorkspaces(list: AgentWorkspace[]): AgentWorkspace[] {
    return [...list].sort((a, b) => {
      const ao = a.sortOrder ?? Number.MAX_SAFE_INTEGER
      const bo = b.sortOrder ?? Number.MAX_SAFE_INTEGER
      if (ao !== bo) return ao - bo
      return a.createdAt - b.createdAt
    })
  }

  private cloneWorkspaces(list: AgentWorkspace[]): AgentWorkspace[] {
    return list.map((w) => ({ ...w, ...(w.tags ? { tags: [...w.tags] } : {}) }))
  }

  private async readWorkspacesUnlocked(): Promise<AgentWorkspace[]> {
    if (this.workspacesCache) {
      return this.cloneWorkspaces(this.workspacesCache)
    }
    await fsp.mkdir(this.defaultWorkspaceDir, { recursive: true })
    let list: AgentWorkspace[] = []
    try {
      const raw = await fsp.readFile(this.workspacesPath, 'utf8')
      const parsed = JSON.parse(raw)
      list = Array.isArray(parsed) ? (parsed as AgentWorkspace[]) : []
    } catch {
      list = []
    }
    let dirty = false
    const existingDefault = list.find((w) => w.id === DEFAULT_WORKSPACE_ID)
    if (!existingDefault) {
      list.unshift(this.createDefaultWorkspace(Date.now()))
      dirty = true
    } else {
      if (existingDefault.isDefault !== true) {
        existingDefault.isDefault = true
        dirty = true
      }
      if (existingDefault.rootPath !== this.defaultWorkspaceDir) {
        existingDefault.rootPath = this.defaultWorkspaceDir
        dirty = true
      }
    }
    const sorted = this.sortWorkspaces(list)
    if (dirty) {
      await this.writeWorkspacesUnlocked(sorted)
    } else {
      this.workspacesCache = this.cloneWorkspaces(sorted)
    }
    return this.cloneWorkspaces(sorted)
  }

  private async writeWorkspacesUnlocked(list: AgentWorkspace[]): Promise<void> {
    const sorted = this.sortWorkspaces(list)
    this.workspacesCache = this.cloneWorkspaces(sorted)
    await writeAtomic(this.workspacesPath, JSON.stringify(sorted))
  }

  async listWorkspaces(): Promise<AgentWorkspace[]> {
    const list =
      this.workspacesCache === null
        ? await this.enqueue(() => this.readWorkspacesUnlocked())
        : await this.readWorkspacesUnlocked()
    return this.sortWorkspaces(list)
  }

  async getWorkspace(id: string): Promise<AgentWorkspace | null> {
    const list =
      this.workspacesCache === null
        ? await this.enqueue(() => this.readWorkspacesUnlocked())
        : await this.readWorkspacesUnlocked()
    return list.find((w) => w.id === id) ?? null
  }

  async createWorkspace(input: {
    name: string
    rootPath?: string
    color?: string
    defaultRuntimeId?: string
    defaultModelId?: string
    tags?: string[]
    description?: string
    ownerRouterId?: string
  }): Promise<AgentWorkspace> {
    return this.enqueue(async () => {
      const name = input.name.trim()
      if (!name) throw new Error('工作区名称不能为空')
      const list = await this.readWorkspacesUnlocked()
      const now = Date.now()
      const tags = input.tags
        ? Array.from(new Set(input.tags.map((t) => t.trim()).filter(Boolean)))
        : undefined
      const ws: AgentWorkspace = {
        id: `ws-${now.toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
        name,
        ...(input.rootPath?.trim() ? { rootPath: input.rootPath.trim() } : {}),
        ...(input.color?.trim() ? { color: input.color.trim() } : {}),
        ...(input.defaultRuntimeId?.trim() ? { defaultRuntimeId: input.defaultRuntimeId.trim() } : {}),
        ...(input.defaultModelId?.trim() ? { defaultModelId: input.defaultModelId.trim() } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        ...(input.ownerRouterId?.trim() ? { ownerRouterId: input.ownerRouterId.trim() } : {}),
        collapsed: false,
        sortOrder: list.length,
        createdAt: now,
        updatedAt: now,
      }
      list.push(ws)
      await this.writeWorkspacesUnlocked(list)
      return ws
    })
  }

  async updateWorkspace(
    id: string,
    patch: Partial<
      Pick<
        AgentWorkspace,
        | 'name'
        | 'rootPath'
        | 'color'
        | 'defaultRuntimeId'
        | 'defaultModelId'
        | 'collapsed'
        | 'sortOrder'
        | 'tags'
        | 'description'
        | 'ownerRouterId'
      >
    >
  ): Promise<AgentWorkspace | null> {
    return this.enqueue(async () => {
      const list = await this.readWorkspacesUnlocked()
      const target = list.find((w) => w.id === id)
      if (!target) return null
      if (patch.name !== undefined) {
        const clean = patch.name.trim()
        if (!clean) throw new Error('工作区名称不能为空')
        target.name = clean
      }
      if (patch.rootPath !== undefined && target.id !== DEFAULT_WORKSPACE_ID) {
        if (patch.rootPath.trim()) target.rootPath = patch.rootPath.trim()
        else delete target.rootPath
      }
      if (target.id === DEFAULT_WORKSPACE_ID) {
        target.isDefault = true
        target.rootPath = this.defaultWorkspaceDir
      }
      if (patch.color !== undefined) {
        if (patch.color.trim()) target.color = patch.color.trim()
        else delete target.color
      }
      if (patch.defaultRuntimeId !== undefined) {
        if (patch.defaultRuntimeId.trim()) target.defaultRuntimeId = patch.defaultRuntimeId.trim()
        else delete target.defaultRuntimeId
      }
      if (patch.defaultModelId !== undefined) {
        if (patch.defaultModelId.trim()) target.defaultModelId = patch.defaultModelId.trim()
        else delete target.defaultModelId
      }
      if (patch.tags !== undefined) {
        const cleanTags = Array.from(new Set(patch.tags.map((t) => t.trim()).filter(Boolean)))
        if (cleanTags.length > 0) target.tags = cleanTags
        else delete target.tags
      }
      if (patch.description !== undefined) {
        if (patch.description.trim()) target.description = patch.description.trim()
        else delete target.description
      }
      if (patch.ownerRouterId !== undefined) {
        if (patch.ownerRouterId.trim()) target.ownerRouterId = patch.ownerRouterId.trim()
        else delete target.ownerRouterId
      }
      if (patch.collapsed !== undefined) target.collapsed = Boolean(patch.collapsed)
      if (patch.sortOrder !== undefined && Number.isFinite(patch.sortOrder)) {
        target.sortOrder = patch.sortOrder
      }
      target.updatedAt = Date.now()
      await this.writeWorkspacesUnlocked(list)
      return target
    })
  }

  async deleteWorkspace(id: string, opts?: { deleteSessions?: boolean }): Promise<boolean> {
    if (id === DEFAULT_WORKSPACE_ID) return false
    return this.enqueue(async () => {
      const list = await this.readWorkspacesUnlocked()
      const next = list.filter((w) => w.id !== id)
      if (next.length === list.length) return false
      await this.writeWorkspacesUnlocked(next)

      const index = await this.readIndex()
      let indexChanged = false
      const nextIndex: AgentSessionMeta[] = []
      for (const meta of index) {
        if (meta.workspaceId !== id) {
          nextIndex.push(meta)
          continue
        }
        indexChanged = true
        if (opts?.deleteSessions) {
          this.sessionCache.delete(meta.id)
          await fsp.rm(this.sessionFile(meta.id), { force: true }).catch(() => undefined)
        } else {
          const detail = await this.getSession(meta.id)
          if (detail) {
            delete detail.workspaceId
            this.rememberSessionCache(detail)
            await writeAtomic(this.sessionFile(detail.id), serializeSessionForDisk(detail))
            nextIndex.push(this.extractMeta(detail))
          }
        }
      }
      if (indexChanged) {
        await this.writeIndex(nextIndex)
      }
      return true
    })
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const index = await this.readIndex()
      const single = index.find((item) => item.id === sessionId)
      if (single?.groupId && single.sessionKind !== 'router') {
        const groupMembers = index.filter((item) => item.groupId === single.groupId)
        const deleteSet = new Set(groupMembers.map((m) => m.id))
        for (const id of deleteSet) {
          this.sessionCache.delete(id)
          await fsp.rm(this.sessionFile(id), { force: true }).catch(() => undefined)
          await fsp.rm(this.sessionAttachmentsDir(id), { recursive: true, force: true }).catch(() => undefined)
        }
        await this.writeIndex(index.filter((item) => !deleteSet.has(item.id)))
        return true
      }
      const file = this.sessionFile(sessionId)
      const next = index.filter((item) => item.id !== sessionId)
      const existed = next.length !== index.length
      this.sessionCache.delete(sessionId)
      await fsp.rm(file, { force: true }).catch(() => undefined)
      await fsp.rm(this.sessionAttachmentsDir(sessionId), { recursive: true, force: true }).catch(() => undefined)
      await this.writeIndex(next)
      return existed
    })
  }

  /**
   * 为 `sessionId` 构建面向模型的消息列表；当未摘要的活跃内容超过 `budgetChars` 的 70% 时，
   * 自动创建并持久化一个 `kind: 'summary'` 检查点。
   * `<sessionId>.json` 中的原始消息绝不会被删除。
   */
  async prepareModelContext(sessionId: string, budgetChars: number): Promise<LlmMessage[]> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return []

      const threshold = Math.max(400, Math.floor(budgetChars * 0.7))
      let lastSummary: AgentSessionMessage | null = null
      for (const m of detail.messages) {
        if (m.kind === 'summary') lastSummary = m
      }

      const rawStartIdx = lastSummary ? (lastSummary.summarizedThroughIndex ?? -1) + 1 : 0
      const activeRawEntries: Array<{ index: number; msg: AgentSessionMessage }> = []
      let activeChars = 0
      for (let i = rawStartIdx; i < detail.messages.length; i++) {
        const msg = detail.messages[i]
        if (msg.kind === 'summary' || msg.kind === 'error') continue
        activeRawEntries.push({ index: i, msg })
        activeChars += estimateMessageChars(msg)
      }

      const hydrateContextImages = async (slice: AgentSessionMessage[]) => {
        const imagesByMessageId = new Map<string, LlmImagePart[]>()
        let remaining = MAX_CONTEXT_IMAGES
        for (let i = slice.length - 1; i >= 0 && remaining > 0; i -= 1) {
          const msg = slice[i]
          if (msg.role !== 'user' || !msg.attachments || msg.attachments.length === 0) continue
          const resolved = await this.resolveMessageAttachments(sessionId, msg.attachments)
          if (resolved.length === 0) continue
          const picked = resolved.slice(-remaining)
          remaining -= picked.length
          imagesByMessageId.set(
            msg.id,
            picked.map((img) => ({
              mimeType: img.mimeType,
              dataBase64: img.dataBase64,
              name: img.name,
            }))
          )
        }
        return imagesByMessageId
      }

      const keepRecentCount = 4
      if (activeChars > threshold && activeRawEntries.length > keepRecentCount + 1) {
        let splitPos = activeRawEntries.length - keepRecentCount
        // 避免在 assistant 工具调用 / 工具结果序列中间截断。
        while (splitPos > 1 && activeRawEntries[splitPos].msg.role === 'tool') {
          splitPos -= 1
        }
        if (splitPos >= 1) {
          const toSummarize = activeRawEntries.slice(0, splitPos)
          const summarizedThroughIndex = toSummarize[toSummarize.length - 1].index
          const prevSummaryText = lastSummary?.content ? `${lastSummary.content}\n` : ''
          const newLines = toSummarize.map((e) => toSummaryLine(e.msg)).join('\n')
          const combined = `${prevSummaryText}${newLines}`
          // 当多轮对话累积时，保持检查点精简
          const maxSummaryChars = Math.max(600, Math.floor(budgetChars * 0.25))
          const summaryContent =
            combined.length > maxSummaryChars
              ? `${combined.slice(combined.length - maxSummaryChars)}`
              : combined

          const checkpoint: AgentSessionMessage = {
            id: `sum-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
            role: 'system',
            kind: 'summary',
            content: summaryContent,
            summarizedThroughIndex,
            createdAt: Date.now(),
          }
          detail.messages.push(checkpoint)
          detail.updatedAt = Date.now()
          await this.writeSessionUnlocked(detail)
          lastSummary = checkpoint

          const tailMessages = activeRawEntries.slice(splitPos).map((e) => e.msg)
          const modelSlice = [checkpoint, ...tailMessages]
          return toLlmMessages(modelSlice, await hydrateContextImages(modelSlice))
        }
      }

      const modelSlice: AgentSessionMessage[] = []
      if (lastSummary) modelSlice.push(lastSummary)
      for (const entry of activeRawEntries) modelSlice.push(entry.msg)
      return toLlmMessages(modelSlice, await hydrateContextImages(modelSlice))
    })
  }

  /**
   * 手动触发上下文压缩：保留最近 6 条活跃消息，将较早消息汇总写入 `kind: 'summary'` 检查点。
   */
  async compactSessionNow(
    sessionId: string
  ): Promise<{ ok: boolean; summarizedCount: number; message?: string }> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) {
        return { ok: false, summarizedCount: 0, message: '未找到当前会话' }
      }
      let lastSummary: AgentSessionMessage | null = null
      for (const m of detail.messages) {
        if (m.kind === 'summary') lastSummary = m
      }
      const rawStartIdx = lastSummary ? (lastSummary.summarizedThroughIndex ?? -1) + 1 : 0
      const activeRawEntries: Array<{ index: number; msg: AgentSessionMessage }> = []
      for (let i = rawStartIdx; i < detail.messages.length; i++) {
        const msg = detail.messages[i]
        if (msg.kind === 'summary' || msg.kind === 'error') continue
        activeRawEntries.push({ index: i, msg })
      }
      const keepRecentCount = 6
      if (activeRawEntries.length <= keepRecentCount) {
        return {
          ok: false,
          summarizedCount: 0,
          message: '当前会话消息较少，无需压缩',
        }
      }
      let splitPos = activeRawEntries.length - keepRecentCount
      while (splitPos > 1 && activeRawEntries[splitPos].msg.role === 'tool') {
        splitPos -= 1
      }
      if (splitPos < 1) {
        return {
          ok: false,
          summarizedCount: 0,
          message: '当前会话消息较少，无需压缩',
        }
      }
      const toSummarize = activeRawEntries.slice(0, splitPos)
      const summarizedThroughIndex = toSummarize[toSummarize.length - 1].index
      const prevSummaryText = lastSummary?.content ? `${lastSummary.content}\n` : ''
      const newLines = toSummarize.map((e) => toSummaryLine(e.msg)).join('\n')
      const combined = `${prevSummaryText}${newLines}`
      const maxSummaryChars = 12_000
      const summaryContent =
        combined.length > maxSummaryChars
          ? combined.slice(combined.length - maxSummaryChars)
          : combined
      const checkpoint: AgentSessionMessage = {
        id: `sum-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
        role: 'system',
        kind: 'summary',
        content: summaryContent,
        summarizedThroughIndex,
        createdAt: Date.now(),
      }
      detail.messages.push(checkpoint)
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
      return {
        ok: true,
        summarizedCount: toSummarize.length,
        message: `已压缩 ${toSummarize.length} 条较早消息`,
      }
    })
  }

  // ---- 透明长期记忆（`userdata/agent/memory.json`） ----

  setOnMemoriesChanged(cb: ((entries: AgentMemoryEntry[]) => void) | null): void {
    this.onMemoriesChanged = cb
  }

  private async readMemoriesUnlocked(): Promise<AgentMemoryEntry[]> {
    try {
      const st = await fsp.stat(this.memoryPath)
      if (
        this.memoriesCache &&
        this.memoriesCache.mtimeMs === st.mtimeMs &&
        this.memoriesCache.size === st.size
      ) {
        return this.memoriesCache.entries.map((m) => ({ ...m, tags: [...m.tags] }))
      }
      const raw = await fsp.readFile(this.memoryPath, 'utf8')
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed) ? (parsed as AgentMemoryEntry[]) : []
      this.memoriesCache = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        entries: list,
      }
      return list.map((m) => ({ ...m, tags: [...m.tags] }))
    } catch {
      this.memoriesCache = null
      return []
    }
  }

  private async writeMemoriesUnlocked(entries: AgentMemoryEntry[]): Promise<AgentMemoryEntry[]> {
    const sorted = [...entries].sort((a, b) => b.updatedAt - a.updatedAt)
    const serialized = JSON.stringify(sorted)
    await writeAtomic(this.memoryPath, serialized)
    const st = await fsp.stat(this.memoryPath).catch(() => null)
    this.memoriesCache = st
      ? {
          mtimeMs: st.mtimeMs,
          size: st.size,
          entries: sorted.map((m) => ({ ...m, tags: [...m.tags] })),
        }
      : null
    try {
      this.onMemoriesChanged?.(sorted)
    } catch {
      // 忽略监听器异常
    }
    return sorted
  }

  async listMemories(): Promise<AgentMemoryEntry[]> {
    const entries = await this.readMemoriesUnlocked()
    return [...entries].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async remember(
    text: string,
    tags: string[] = [],
    sourceSessionId?: string
  ): Promise<AgentMemoryEntry> {
    return this.enqueue(async () => {
      const clean = normalizeMemoryLine(text)
      if (!clean) throw new Error('记忆内容不能为空')
      const safeTags = Array.isArray(tags)
        ? tags.filter((t): t is string => typeof t === 'string')
        : []
      const cleanTags = Array.from(new Set(safeTags.map((t) => t.trim()).filter(Boolean)))
      const entries = await this.readMemoriesUnlocked()
      const key = clean.toLowerCase()
      const existing = entries.find((e) => normalizeMemoryLine(e.text).toLowerCase() === key)
      const now = Date.now()
      if (existing) {
        existing.text = clean
        existing.tags = Array.from(new Set([...existing.tags, ...cleanTags]))
        if (!existing.sourceSessionId && sourceSessionId) {
          existing.sourceSessionId = sourceSessionId
        }
        existing.updatedAt = now
        await this.writeMemoriesUnlocked(entries)
        return existing
      }
      if (entries.length >= MAX_MEMORY_LINES) {
        throw new Error(
          `MEMORY_LIMIT_REACHED: 长期记忆已达上限（最多 ${MAX_MEMORY_LINES} 行），请先编辑合并或删除旧条目`
        )
      }
      const entry: AgentMemoryEntry = {
        id: `mem-${now.toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
        text: clean,
        tags: cleanTags,
        sourceSessionId,
        createdAt: now,
        updatedAt: now,
      }
      entries.push(entry)
      await this.writeMemoriesUnlocked(entries)
      return entry
    })
  }

  async recall(query: string, limit = 6): Promise<AgentMemoryEntry[]> {
    const rawEntries = await this.readMemoriesUnlocked()
    if (rawEntries.length === 0) return []
    const entries = [...rawEntries]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((entry) => ({ ...entry, text: normalizeMemoryLine(entry.text) }))
      .filter((entry) => entry.text.length > 0)
      .slice(0, MAX_MEMORY_LINES)
    if (entries.length === 0) return []
    const cap = Math.min(MAX_MEMORY_LINES, Math.max(1, Math.floor(limit || 6)))
    const q = query.trim().toLowerCase()
    if (!q) return entries.slice(0, cap)
    const tokens = q.split(/[\s,，。；;、]+/).filter((t) => t.length >= 1)
    const scored = entries.map((entry) => {
      const hay = `${entry.text} ${entry.tags.join(' ')}`.toLowerCase()
      let score = 0
      if (hay.includes(q)) score += 5
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 1
      }
      return { entry, score }
    })
    const matched = scored.filter((s) => s.score > 0)
    matched.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt)
    return matched.slice(0, cap).map((m) => m.entry)
  }

  async updateMemory(
    id: string,
    patch: { text?: string; tags?: string[] }
  ): Promise<AgentMemoryEntry | null> {
    if (!patch || typeof patch !== 'object') return null
    return this.enqueue(async () => {
      const entries = await this.readMemoriesUnlocked()
      const target = entries.find((m) => m.id === id)
      if (!target) return null
      if (patch.text !== undefined) {
        const clean = normalizeMemoryLine(patch.text)
        if (!clean) throw new Error('记忆内容不能为空')
        const key = clean.toLowerCase()
        const conflict = entries.find(
          (m) => m.id !== id && normalizeMemoryLine(m.text).toLowerCase() === key
        )
        if (conflict) {
          throw new Error('MEMORY_DUPLICATE: 已存在相同内容的记忆条目，请合并或删除重复项')
        }
        target.text = clean
      }
      if (Array.isArray(patch.tags)) {
        target.tags = Array.from(
          new Set(
            patch.tags
              .filter((t): t is string => typeof t === 'string')
              .map((t) => t.trim())
              .filter(Boolean)
          )
        )
      }
      target.updatedAt = Date.now()
      await this.writeMemoriesUnlocked(entries)
      return target
    })
  }

  async replaceMemories(
    lines: Array<{ text: string; tags?: string[] }>,
    opts?: {
      sourceSessionId?: string
      maxLines?: number
      baseSnapshot?: Record<string, number>
    }
  ): Promise<AgentMemoryEntry[]> {
    if (!Array.isArray(lines)) {
      throw new Error('lines 必须是数组')
    }
    const safeOpts = opts && typeof opts === 'object' ? opts : undefined
    return this.enqueue(async () => {
      const cap = Math.min(
        MAX_MEMORY_LINES,
        Math.max(1, Math.floor(safeOpts?.maxLines ?? MAX_MEMORY_LINES))
      )
      const currentEntries = await this.readMemoriesUnlocked()
      const existingByKey = new Map<string, AgentMemoryEntry>()
      for (const e of currentEntries) {
        const k = normalizeMemoryLine(e.text).toLowerCase()
        if (k && !existingByKey.has(k)) {
          existingByKey.set(k, e)
        }
      }

      const result: AgentMemoryEntry[] = []
      const usedKeys = new Set<string>()
      const now = Date.now()

      // 保护蒸馏期间人工或工具并发新增/编辑的条目（置顶优先保留）
      if (safeOpts?.baseSnapshot && typeof safeOpts.baseSnapshot === 'object') {
        const snap = safeOpts.baseSnapshot
        const concurrent = currentEntries
          .filter((e) => {
            const baseTs = snap[e.id]
            return baseTs === undefined || e.updatedAt > baseTs
          })
          .sort((a, b) => b.updatedAt - a.updatedAt)
        for (const e of concurrent) {
          const clean = normalizeMemoryLine(e.text)
          const key = clean.toLowerCase()
          if (!key || usedKeys.has(key)) continue
          usedKeys.add(key)
          result.push({ ...e, text: clean })
          if (result.length >= cap) {
            return this.writeMemoriesUnlocked(result)
          }
        }
      }

      for (let i = 0; i < lines.length; i += 1) {
        if (result.length >= cap) break
        const item = lines[i]
        if (!item || typeof item !== 'object') continue
        const clean = normalizeMemoryLine(typeof item.text === 'string' ? item.text : '')
        const key = clean.toLowerCase()
        if (!key || usedKeys.has(key)) continue
        usedKeys.add(key)
        const hasValidTags = Array.isArray(item.tags)
        const parsedTags = hasValidTags
          ? Array.from(
              new Set(
                item.tags!
                  .filter((t): t is string => typeof t === 'string')
                  .map((t) => t.trim())
                  .filter(Boolean)
              )
            )
          : undefined
        const existing = existingByKey.get(key)
        if (existing) {
          const nextTags = parsedTags !== undefined ? parsedTags : existing.tags
          const tagsChanged =
            nextTags.length !== existing.tags.length ||
            nextTags.some((t, idx) => t !== existing.tags[idx])
          const textChanged = clean !== existing.text
          result.push({
            ...existing,
            text: clean,
            tags: nextTags,
            updatedAt: textChanged || tagsChanged ? now : existing.updatedAt,
          })
        } else {
          result.push({
            id: `mem-${now.toString(36)}-${i.toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
            text: clean,
            tags: parsedTags ?? [],
            sourceSessionId: safeOpts?.sourceSessionId,
            createdAt: now,
            updatedAt: now,
          })
        }
      }

      return this.writeMemoriesUnlocked(result)
    })
  }

  async forget(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const entries = await this.readMemoriesUnlocked()
      const next = entries.filter((m) => m.id !== id)
      if (next.length === entries.length) return false
      await this.writeMemoriesUnlocked(next)
      return true
    })
  }

  async updateSessionMemoryMeta(
    sessionId: string,
    patch: {
      injectedMemorySnapshot?: AgentSessionMemorySnapshot
      lastDistilledMessageId?: string
      lastDistilledAt?: number
    }
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const raw = await this.loadSessionRaw(sessionId)
      if (!raw) return false
      const detail: AgentSessionDetail = { ...raw }
      if (patch.injectedMemorySnapshot !== undefined) {
        detail.injectedMemorySnapshot = patch.injectedMemorySnapshot
      }
      if (patch.lastDistilledMessageId !== undefined) {
        detail.lastDistilledMessageId = patch.lastDistilledMessageId
      }
      if (patch.lastDistilledAt !== undefined) {
        detail.lastDistilledAt = patch.lastDistilledAt
      }
      // 直接写会话文件并更新内存缓存，不改变 updatedAt 与 index.json 排序
      this.rememberSessionCache(detail)
      await writeAtomic(this.sessionFile(detail.id), serializeSessionForDisk(detail))
      return true
    })
  }
}
