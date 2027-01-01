import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, List } from 'lucide-react'
import type { SessionPaneDetail } from '@superagent/shared'
import { useI18n } from '../../i18n'
import {
  MarkdownMessage,
  safeMarkdownUrlTransform,
  type MarkdownCodeBlockRenderContext,
} from '../MarkdownMessage'

const LazyMermaidBlockView = React.lazy(() => import('./MermaidBlockView'))

export interface MarkdownHeadingItem {
  index: number
  level: 1 | 2 | 3 | 4 | 5 | 6
  text: string
}

const CONTROLLED_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i

/**
 * 不可信触发源纵深防御 urlTransform：
 * 当 key === 'src' 时仅放行受控位图 data:image/*;base64,...，硬拒绝一切 http(s)://、// 与 SVG。
 */
export function buildUntrustedMarkdownUrlTransform(): (url: string, key: string) => string {
  return (url: string, key: string): string => {
    const trimmed = url.trim()
    if (!trimmed) return ''
    if (key === 'src') {
      return CONTROLLED_DATA_IMAGE_RE.test(trimmed) ? trimmed : ''
    }
    return safeMarkdownUrlTransform(trimmed, key)
  }
}

export function extractMarkdownHeadings(markdown: string): MarkdownHeadingItem[] {
  if (!markdown) return []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const headings: MarkdownHeadingItem[] = []
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  for (const line of lines) {
    if (fenceChar !== null) {
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) fenceChar = null
      continue
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
      fenceChar = openMatch[1][0] as '`' | '~'
      fenceLen = openMatch[1].length
      continue
    }
    const hMatch = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line)
    if (hMatch) {
      headings.push({
        index: headings.length,
        level: hMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6,
        text: hMatch[2].trim(),
      })
    }
  }
  return headings
}

export function isTrailingMermaidFenceUnclosed(markdown: string, blockCode: string): boolean {
  if (!markdown) return false
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let inMermaid = false
  let fenceChar: '`' | '~' = '`'
  let fenceLen = 0
  let buf: string[] = []
  let lastUnclosedBody: string | null = null

  for (const line of lines) {
    if (inMermaid) {
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        inMermaid = false
        buf = []
      } else {
        buf.push(line)
      }
      continue
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*mermaid\b/i.exec(line)
    if (openMatch) {
      inMermaid = true
      fenceChar = openMatch[1][0] as '`' | '~'
      fenceLen = openMatch[1].length
      buf = []
    }
  }
  if (inMermaid) {
    lastUnclosedBody = buf.join('\n').replace(/\n$/, '')
  }
  return lastUnclosedBody !== null && lastUnclosedBody === blockCode.replace(/\n$/, '')
}

export interface MarkdownPaneViewProps {
  pane: SessionPaneDetail
  onCopyText?: (text: string) => Promise<void> | void
}

export const MarkdownPaneView: React.FC<MarkdownPaneViewProps> = ({ pane, onCopyText }) => {
  const { l, t } = useI18n()
  const scrollRef = useRef<HTMLDivElement>(null)
  const content = pane.payload.kind === 'markdown' ? pane.payload.content : ''
  const defaultTocOpen = pane.payload.kind === 'markdown' && Boolean(pane.payload.tocEnabled)
  const [tocOpen, setTocOpen] = useState(defaultTocOpen)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setTocOpen(defaultTocOpen)
  }, [pane.id, defaultTocOpen])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const isUntrusted = pane.trustLevel === 'untrusted-trigger'
  const headings = useMemo(() => extractMarkdownHeadings(content), [content])
  const untrustedUrlTransform = useMemo(
    () => (isUntrusted ? buildUntrustedMarkdownUrlTransform() : undefined),
    [isUntrusted]
  )

  const renderCodeBlock = useCallback(
    (ctx: MarkdownCodeBlockRenderContext) => {
      if (ctx.lang.toLowerCase() !== 'mermaid') {
        return ctx.defaultRender()
      }
      const unclosed = isTrailingMermaidFenceUnclosed(content, ctx.rawCode)
      return (
        <Suspense fallback={ctx.defaultRender()}>
          <LazyMermaidBlockView
            code={ctx.rawCode}
            unclosed={unclosed}
            untrusted={isUntrusted}
            onCopyText={onCopyText}
          />
        </Suspense>
      )
    },
    [content, isUntrusted, onCopyText]
  )

  const handleJumpHeading = (index: number) => {
    const root = scrollRef.current
    if (!root) return
    const nodes = root.querySelectorAll('h1, h2, h3, h4, h5, h6')
    const el = nodes.item(index)
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  const handleCopyMarkdown = () => {
    const run = async () => {
      if (onCopyText) {
        await onCopyText(content)
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content)
      }
    }
    void run()
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => undefined)
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0">
      <div
        className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5"
        style={{
          background: 'var(--desk-bg-sunken)',
          borderBottom: '1px solid var(--desk-separator)',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {headings.length > 0 && (
            <button
              type="button"
              onClick={() => setTocOpen((v) => !v)}
              className={`desk-btn desk-btn-sm desk-pressable ${
                tocOpen ? 'desk-btn-primary' : 'desk-btn-ghost'
              }`}
            >
              <List size={12} />
              <span>{l('目录', 'TOC')}</span>
              <span className="tabular-nums opacity-80">{headings.length}</span>
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={handleCopyMarkdown}
          className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? t('common.copied') : l('复制全文', 'Copy')}</span>
        </button>
      </div>

      <div className="flex flex-1 min-h-0 min-w-0">
        {tocOpen && headings.length > 0 && (
          <nav
            aria-label={l('文档目录', 'Document outline')}
            className="w-44 shrink-0 overflow-y-auto desk-reply-scroll p-2 flex flex-col gap-0.5"
            style={{
              background: 'var(--desk-bg-sunken)',
              borderRight: '1px solid var(--desk-separator)',
            }}
          >
            {headings.map((h) => (
              <button
                key={h.index}
                type="button"
                onClick={() => handleJumpHeading(h.index)}
                className="text-left px-2 py-1 rounded-xs truncate cursor-pointer desk-pressable text-[length:var(--desk-fs-sm)]"
                style={{
                  paddingLeft: `${8 + (h.level - 1) * 10}px`,
                  color:
                    h.level <= 2 ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
                }}
                title={h.text}
              >
                {h.text}
              </button>
            ))}
          </nav>
        )}

        <div
          ref={scrollRef}
          className="flex-1 min-w-0 overflow-y-auto desk-reply-scroll px-4 py-3"
          style={{ background: 'var(--desk-bg-surface)' }}
        >
          <MarkdownMessage
            content={content}
            streaming={pane.status === 'streaming'}
            onCopyText={onCopyText}
            renderCodeBlock={renderCodeBlock}
            urlTransform={untrustedUrlTransform}
          />
        </div>
      </div>
    </div>
  )
}

export default MarkdownPaneView
