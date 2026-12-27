import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { useI18n } from '../i18n'

export type TableAlignment = 'left' | 'center' | 'right'

export interface MarkdownListItem {
  text: string
  checked?: boolean
  children?: MarkdownBlock[]
}

export type MarkdownBlock =
  | { type: 'code'; lang: string; body: string }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'hr' }
  | { type: 'table'; headers: string[]; alignments: TableAlignment[]; rows: string[][] }
  | { type: 'blockquote'; blocks: MarkdownBlock[] }
  | { type: 'list'; ordered: boolean; start?: number; items: MarkdownListItem[] }
  | { type: 'paragraph'; text: string }

function splitTableCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1)
  }
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1)
  }
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}

function parseTableAlignments(line: string): TableAlignment[] | null {
  const trimmed = line.trim()
  if (!trimmed.includes('-')) return null
  if (!trimmed.includes('|') && !/^:?-{3,}:?$/.test(trimmed)) return null
  const cells = splitTableCells(trimmed)
  if (cells.length === 0) return null
  const alignments: TableAlignment[] = []
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null
    if (cell.startsWith(':') && cell.endsWith(':')) alignments.push('center')
    else if (cell.endsWith(':')) alignments.push('right')
    else alignments.push('left')
  }
  return alignments
}

function isHorizontalRule(line: string): boolean {
  return /^\s{0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})\s*$/.test(line)
}

function matchHeading(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
  if (!m) return null
  return {
    level: m[1].length as 1 | 2 | 3 | 4 | 5 | 6,
    text: m[2],
  }
}

function matchFenceOpen(line: string): { char: '`' | '~'; count: number; lang: string } | null {
  const m = /^\s{0,3}(`{3,}|~{3,})([^\n`]*)$/.exec(line)
  if (!m) return null
  return {
    char: m[1][0] as '`' | '~',
    count: m[1].length,
    lang: m[2].trim().split(/\s+/)[0] ?? '',
  }
}

function isFenceClose(line: string, char: '`' | '~', count: number): boolean {
  const re = new RegExp(`^\\s{0,3}${char}{${count},}\\s*$`)
  return re.test(line)
}

interface RawListMatch {
  indent: number
  ordered: boolean
  start?: number
  text: string
  checked?: boolean
}

function matchListItem(line: string): RawListMatch | null {
  const unordered = /^(\s*)([-*+])\s+(.*)$/.exec(line)
  if (unordered) {
    const indent = unordered[1].replace(/\t/g, '  ').length
    const rest = unordered[3]
    const task = /^\[([ xX])\]\s+(.*)$/.exec(rest)
    if (task) {
      return {
        indent,
        ordered: false,
        checked: task[1].toLowerCase() === 'x',
        text: task[2],
      }
    }
    return { indent, ordered: false, text: rest }
  }
  const ordered = /^(\s*)(\d+)\.\s+(.*)$/.exec(line)
  if (ordered) {
    const indent = ordered[1].replace(/\t/g, '  ').length
    return {
      indent,
      ordered: true,
      start: Number(ordered[2]),
      text: ordered[3],
    }
  }
  return null
}

function isSafeLinkUrl(rawUrl: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(rawUrl.trim())
}

function renderFormattedText(segment: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const re =
    /(\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|~~([^~]+)~~|\*([^*\n]+)\*|(?<![a-zA-Z0-9_])__([^_]+)__(?![a-zA-Z0-9_]))/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let seq = 0

  while ((match = re.exec(segment)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(segment.slice(lastIndex, match.index))
    }
    const key = `${keyPrefix}-fmt-${seq++}`
    if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2]
      const url = match[3]
      if (isSafeLinkUrl(url)) {
        nodes.push(
          <a
            key={key}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-dotted underline-offset-2 hover:opacity-80"
            style={{ color: 'var(--desk-accent)' }}
          >
            {label}
          </a>
        )
      } else {
        // 拒绝 javascript: 等非安全协议，退化为纯文本
        nodes.push(`${label} (${url})`)
      }
    } else if (match[4] !== undefined) {
      nodes.push(<strong key={key} className="font-semibold">{match[4]}</strong>)
    } else if (match[5] !== undefined) {
      nodes.push(<del key={key} className="opacity-70">{match[5]}</del>)
    } else if (match[6] !== undefined) {
      nodes.push(<em key={key} className="italic">{match[6]}</em>)
    } else if (match[7] !== undefined) {
      nodes.push(<strong key={key} className="font-semibold">{match[7]}</strong>)
    }
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < segment.length) {
    nodes.push(segment.slice(lastIndex))
  }
  return nodes
}

export function renderInlineMarkdown(text: string, keyPrefix: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let i = 0
  let buf = ''
  let seq = 0

  const flushText = () => {
    if (!buf) return
    out.push(...renderFormattedText(buf, `${keyPrefix}-t-${seq++}`))
    buf = ''
  }

  while (i < text.length) {
    if (text[i] === '`') {
      let tickLen = 1
      while (text[i + tickLen] === '`') tickLen += 1
      const closing = text.indexOf('`'.repeat(tickLen), i + tickLen)
      if (closing >= 0) {
        flushText()
        const codeText = text.slice(i + tickLen, closing)
        out.push(
          <code
            key={`${keyPrefix}-c-${seq++}`}
            className="px-1 py-0.5 rounded font-mono break-all"
            style={{
              fontSize: 'var(--desk-fs-code)',
              background: 'var(--desk-bg-control)',
              border: '1px solid var(--desk-separator)',
            }}
          >
            {codeText}
          </code>
        )
        i = closing + tickLen
        continue
      }
    }
    buf += text[i]
    i += 1
  }
  flushText()
  return out
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const blocks: MarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }

    // 1) 围栏代码块（支持未闭合流式围栏）
    const fence = matchFenceOpen(line)
    if (fence) {
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !isFenceClose(lines[i], fence.char, fence.count)) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ type: 'code', lang: fence.lang, body: codeLines.join('\n') })
      continue
    }

    // 2) 分割线
    if (isHorizontalRule(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // 3) ATX 标题
    const heading = matchHeading(line)
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, text: heading.text })
      i += 1
      continue
    }

    // 4) GFM 表格（表头行 + 对齐分隔行 + 数据行）
    if (i + 1 < lines.length && line.includes('|')) {
      const alignments = parseTableAlignments(lines[i + 1])
      if (alignments) {
        const headers = splitTableCells(line)
        const colCount = Math.max(headers.length, alignments.length)
        const normalizedHeaders = Array.from({ length: colCount }, (_, c) => headers[c] ?? '')
        const normalizedAligns = Array.from({ length: colCount }, (_, c) => alignments[c] ?? 'left')
        i += 2
        const rows: string[][] = []
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const cells = splitTableCells(lines[i])
          rows.push(Array.from({ length: colCount }, (_, c) => cells[c] ?? ''))
          i += 1
        }
        blocks.push({
          type: 'table',
          headers: normalizedHeaders,
          alignments: normalizedAligns,
          rows,
        })
        continue
      }
    }

    // 5) 引用块（递归解析内部块级结构）
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''))
        i += 1
      }
      blocks.push({
        type: 'blockquote',
        blocks: parseMarkdownBlocks(quoteLines.join('\n')),
      })
      continue
    }

    // 6) 列表（无序 / 有序 / 任务列表，支持缩进子列表）
    const firstItem = matchListItem(line)
    if (firstItem) {
      const baseIndent = firstItem.indent
      const ordered = firstItem.ordered
      const items: MarkdownListItem[] = []
      while (i < lines.length) {
        const cur = matchListItem(lines[i])
        if (!cur || cur.indent < baseIndent) break
        if (cur.indent === baseIndent) {
          if (cur.ordered !== ordered) break
          const item: MarkdownListItem = {
            text: cur.text,
            ...(cur.checked !== undefined ? { checked: cur.checked } : {}),
          }
          i += 1
          const childLines: string[] = []
          while (i < lines.length) {
            if (!lines[i].trim()) {
              const nextMatch = i + 1 < lines.length ? matchListItem(lines[i + 1]) : null
              if (nextMatch && nextMatch.indent > baseIndent) {
                childLines.push('')
                i += 1
                continue
              }
              break
            }
            const nextList = matchListItem(lines[i])
            if (nextList && nextList.indent <= baseIndent) break
            const stripped = lines[i].replace(
              new RegExp(`^\\s{1,${Math.max(2, baseIndent + 2)}}`),
              ''
            )
            childLines.push(stripped)
            i += 1
          }
          if (childLines.some((l) => l.trim())) {
            item.children = parseMarkdownBlocks(childLines.join('\n'))
          }
          items.push(item)
        } else {
          break
        }
      }
      blocks.push({
        type: 'list',
        ordered,
        ...(ordered && firstItem.start !== undefined ? { start: firstItem.start } : {}),
        items,
      })
      continue
    }

    // 7) 段落（合并连续普通行）
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length) {
      const next = lines[i]
      if (!next.trim()) break
      if (matchFenceOpen(next) || isHorizontalRule(next) || matchHeading(next)) break
      if (/^\s{0,3}>\s?/.test(next) || matchListItem(next)) break
      if (i + 1 < lines.length && next.includes('|') && parseTableAlignments(lines[i + 1])) break
      paraLines.push(next)
      i += 1
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') })
  }

  return blocks
}

const CodeBlockView: React.FC<{
  lang: string
  body: string
  onCopyText?: (text: string) => Promise<void> | void
}> = ({ lang, body, onCopyText }) => {
  const { t, l } = useI18n()
  const [copied, setCopied] = useState(false)
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current)
        resetTimerRef.current = null
      }
    }
  }, [])

  const handleCopy = () => {
    const runCopy = async () => {
      if (onCopyText) {
        try {
          await onCopyText(body)
          return true
        } catch {
          // 降级到浏览器剪贴板 API
        }
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(body)
        return true
      }
      return false
    }
    void runCopy()
      .then((ok) => {
        if (!ok) return
        setCopied(true)
        if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current)
        resetTimerRef.current = setTimeout(() => {
          resetTimerRef.current = null
          setCopied(false)
        }, 1400)
      })
      .catch(() => undefined)
  }

  return (
    <div
      className="rounded-lg overflow-hidden min-w-0 max-w-full"
      style={{
        background: 'var(--desk-bg-surface)',
        border: '1px solid var(--desk-separator)',
      }}
    >
      <div
        className="select-none flex items-center justify-between gap-2 px-2.5 py-1 text-[10.5px]"
        style={{
          background: 'var(--desk-bg-control)',
          borderBottom: '1px solid var(--desk-separator)',
          color: 'var(--desk-text-secondary)',
        }}
      >
        <span className="font-mono uppercase tracking-wider">{lang || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:opacity-80 cursor-pointer"
          aria-label={l('复制代码', 'Copy code')}
        >
          {copied ? <Check size={11} style={{ color: 'var(--desk-success)' }} /> : <Copy size={11} />}
          <span>{copied ? t('common.copied') : t('common.copy')}</span>
        </button>
      </div>
      <pre
        className="desk-chat-selectable select-text cursor-text p-2.5 overflow-x-auto max-w-full font-mono leading-snug m-0"
        style={{ fontSize: 'var(--desk-fs-code)' }}
      >
        <code>{body}</code>
      </pre>
    </div>
  )
}

const HEADING_CLASSES: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
  1: 'font-semibold leading-snug mt-1.5',
  2: 'font-semibold leading-snug mt-1',
  3: 'font-semibold leading-snug mt-0.5',
  4: 'font-semibold leading-snug',
  5: 'font-semibold leading-snug',
  6: 'font-semibold leading-snug opacity-80',
}

const HEADING_FONT_SIZES: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
  1: 'calc(15.5px * var(--desk-font-scale, 1))',
  2: 'calc(14px * var(--desk-font-scale, 1))',
  3: 'calc(13px * var(--desk-font-scale, 1))',
  4: 'calc(12.5px * var(--desk-font-scale, 1))',
  5: 'calc(12px * var(--desk-font-scale, 1))',
  6: 'calc(12px * var(--desk-font-scale, 1))',
}

function renderMarkdownBlocks(
  blocks: MarkdownBlock[],
  keyPrefix: string,
  onCopyText?: (text: string) => Promise<void> | void
): React.ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-b-${idx}`
    switch (block.type) {
      case 'code':
        return <CodeBlockView key={key} lang={block.lang} body={block.body} onCopyText={onCopyText} />
      case 'hr':
        return (
          <hr
            key={key}
            className="my-1 border-0 h-px w-full"
            style={{ background: 'var(--desk-separator)' }}
          />
        )
      case 'heading': {
        const cls = `${HEADING_CLASSES[block.level]} [overflow-wrap:anywhere]`
        const hStyle = { fontSize: HEADING_FONT_SIZES[block.level] }
        const content = renderInlineMarkdown(block.text, key)
        if (block.level === 1) return <h1 key={key} className={cls} style={hStyle}>{content}</h1>
        if (block.level === 2) return <h2 key={key} className={cls} style={hStyle}>{content}</h2>
        if (block.level === 3) return <h3 key={key} className={cls} style={hStyle}>{content}</h3>
        if (block.level === 4) return <h4 key={key} className={cls} style={hStyle}>{content}</h4>
        if (block.level === 5) return <h5 key={key} className={cls} style={hStyle}>{content}</h5>
        return <h6 key={key} className={cls} style={hStyle}>{content}</h6>
      }
      case 'table':
        return (
          <div
            key={key}
            className="overflow-x-auto max-w-full rounded-lg min-w-0"
            style={{ border: '1px solid var(--desk-separator)' }}
          >
            <table className="w-full border-collapse" style={{ fontSize: 'var(--desk-fs-sm)' }}>
              <thead style={{ background: 'var(--desk-bg-control)' }}>
                <tr>
                  {block.headers.map((h, ci) => (
                    <th
                      key={`${key}-h-${ci}`}
                      className="px-3 py-1.5 font-semibold whitespace-nowrap"
                      style={{
                        textAlign: block.alignments[ci] ?? 'left',
                        borderBottom: '1px solid var(--desk-separator)',
                      }}
                    >
                      {renderInlineMarkdown(h, `${key}-h-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr
                    key={`${key}-r-${ri}`}
                    style={{
                      background: ri % 2 === 1 ? 'var(--desk-bg-control)' : 'transparent',
                      borderTop: ri > 0 ? '1px solid var(--desk-separator)' : undefined,
                    }}
                  >
                    {row.map((cell, ci) => (
                      <td
                        key={`${key}-r-${ri}-c-${ci}`}
                        className="px-3 py-1.5 align-top [overflow-wrap:anywhere]"
                        style={{ textAlign: block.alignments[ci] ?? 'left' }}
                      >
                        {renderInlineMarkdown(cell, `${key}-r-${ri}-c-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      case 'blockquote':
        return (
          <blockquote
            key={key}
            className="pl-3 pr-2.5 py-1.5 rounded-r-lg flex flex-col gap-1.5 min-w-0 max-w-full"
            style={{
              borderLeft: '3px solid var(--desk-accent)',
              background: 'var(--desk-bg-control)',
              color: 'var(--desk-text-secondary)',
            }}
          >
            {renderMarkdownBlocks(block.blocks, key, onCopyText)}
          </blockquote>
        )
      case 'list': {
        const ListTag = block.ordered ? 'ol' : 'ul'
        return (
          <ListTag
            key={key}
            start={block.ordered ? block.start : undefined}
            className={`flex flex-col gap-1 min-w-0 ${
              block.ordered ? 'list-decimal pl-5' : 'list-none pl-1'
            }`}
          >
            {block.items.map((item, ii) => {
              const itemKey = `${key}-i-${ii}`
              return (
                <li key={itemKey} className="min-w-0 [overflow-wrap:anywhere]">
                  {block.ordered ? (
                    <div className="min-w-0">{renderInlineMarkdown(item.text, itemKey)}</div>
                  ) : item.checked !== undefined ? (
                    <div className="flex items-start gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={item.checked}
                        readOnly
                        tabIndex={-1}
                        className="mt-1 shrink-0 pointer-events-none"
                      />
                      <span className={`min-w-0 flex-1 ${item.checked ? 'line-through opacity-70' : ''}`}>
                        {renderInlineMarkdown(item.text, itemKey)}
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-start gap-2 min-w-0">
                      <span
                        className="shrink-0 select-none leading-relaxed"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        •
                      </span>
                      <span className="min-w-0 flex-1">{renderInlineMarkdown(item.text, itemKey)}</span>
                    </div>
                  )}
                  {item.children && item.children.length > 0 && (
                    <div className="mt-1 pl-3 flex flex-col gap-1 min-w-0">
                      {renderMarkdownBlocks(item.children, `${itemKey}-ch`, onCopyText)}
                    </div>
                  )}
                </li>
              )
            })}
          </ListTag>
        )
      }
      case 'paragraph': {
        const lines = block.text.split('\n')
        return (
          <p key={key} className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere] min-w-0">
            {lines.map((ln, li) => (
              <React.Fragment key={`${key}-l-${li}`}>
                {li > 0 && <br />}
                {renderInlineMarkdown(ln, `${key}-l-${li}`)}
              </React.Fragment>
            ))}
          </p>
        )
      }
    }
  })
}

export const MarkdownMessage: React.FC<{
  content: string
  className?: string
  onCopyText?: (text: string) => Promise<void> | void
}> = ({ content, className = '', onCopyText }) => {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content])
  return (
    <div
      className={`desk-chat-selectable select-text cursor-text flex flex-col gap-2 leading-relaxed min-w-0 max-w-full ${className}`}
      style={{ fontSize: 'var(--desk-fs-base)' }}
    >
      {renderMarkdownBlocks(blocks, 'md', onCopyText)}
    </div>
  )
}
