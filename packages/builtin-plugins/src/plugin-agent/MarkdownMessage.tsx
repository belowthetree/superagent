import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import type { PluggableList } from 'unified'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkBreaks from 'remark-breaks'
import rehypeKatex from 'rehype-katex'
import rehypeHighlight from 'rehype-highlight'
import { common as lowlightCommon } from 'lowlight'
import {
  AlertTriangle,
  Check,
  Copy,
  FileText,
  ImageOff,
  Info,
  Lightbulb,
  MessageSquareWarning,
  OctagonAlert,
  PanelRight,
  WrapText,
} from 'lucide-react'
import {
  CHAT_PANE_FILE_LINK_PREFIX,
  parseChatFileLinkTarget,
  parseInlineCodeFileTarget,
  type ChatFileLinkTarget,
} from '@superagent/shared'
import { useI18n } from '../i18n'
import {
  createHastCachePlugins,
  isFenceCloseLine,
  isMermaidCodeLanguage,
  isSafeMarkdownImageUrl,
  isSafeMarkdownLinkUrl,
  isTrailingMermaidFenceUnclosed,
  matchFenceOpenLine,
  parseMarkdownBlocks,
  preprocessMarkdown,
  rehypeAnnotateCodeNodes,
  rehypeLinkBareFileRefs,
  remarkGfmAlerts,
  remarkSafeHtml,
  safeMarkdownUrlTransform,
  type MarkdownAlertType,
  type MarkdownBlock,
  type MarkdownListItem,
  type TableAlignment,
} from './markdown-plugins'

export {
  isSafeMarkdownImageUrl,
  isSafeMarkdownLinkUrl,
  parseMarkdownBlocks,
  preprocessMarkdown,
  safeMarkdownUrlTransform,
}
export type { MarkdownAlertType, MarkdownBlock, MarkdownListItem, TableAlignment }

export type MarkdownMessageVariant = 'default' | 'user' | 'compact'

export interface MarkdownCodeBlockRenderContext {
  lang: string
  rawCode: string
  unclosed?: boolean
  children: React.ReactNode
  defaultRender: () => React.ReactNode
}

export interface MarkdownMessageProps {
  content: string
  className?: string
  variant?: MarkdownMessageVariant
  streaming?: boolean
  onCopyText?: (text: string) => Promise<void> | void
  renderCodeBlock?: (ctx: MarkdownCodeBlockRenderContext) => React.ReactNode
  urlTransform?: (url: string, key: string) => string
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
}

function formatFileTargetLabel(target: ChatFileLinkTarget): string {
  if (target.startLine && target.endLine && target.endLine > target.startLine) {
    return `${target.filePath}:${target.startLine}-${target.endLine}`
  }
  if (target.startLine) {
    return `${target.filePath}:${target.startLine}`
  }
  return target.filePath
}

type UnifiedTransformer = (tree: unknown, file: unknown) => unknown

const katexTransformer = (
  rehypeKatex as unknown as (opts: Record<string, unknown>) => UnifiedTransformer
)({
  strict: false,
  throwOnError: false,
  errorColor: 'var(--desk-danger)',
})

const highlightTransformer = (
  rehypeHighlight as unknown as (opts: Record<string, unknown>) => UnifiedTransformer
)({
  languages: lowlightCommon,
  detect: false,
  ignoreMissing: true,
  aliases: {
    json: ['jsonc', 'json5'],
    xml: ['svelte', 'astro'],
    markdown: ['mdx'],
  },
})

const singletonKatexPlugin = () => katexTransformer
const singletonHighlightPlugin = () => highlightTransformer

const blockPlainCache = createHastCachePlugins('block-plain')
const blockFileRefsCache = createHastCachePlugins('block-filerefs')
const inlineCache = createHastCachePlugins('inline')

const REMARK_PLUGINS_PLAIN: PluggableList = [
  remarkGfm,
  remarkMath,
  remarkGfmAlerts,
  remarkBreaks,
  [remarkSafeHtml, { breaks: true }],
  blockPlainCache.remarkCacheLookup as unknown as PluggableList[number],
]

const REMARK_PLUGINS_WITH_FILE_REFS: PluggableList = [
  remarkGfm,
  remarkMath,
  remarkGfmAlerts,
  remarkBreaks,
  [remarkSafeHtml, { breaks: true }],
  blockFileRefsCache.remarkCacheLookup as unknown as PluggableList[number],
]

const INLINE_REMARK_PLUGINS: PluggableList = [
  remarkGfm,
  remarkMath,
  remarkGfmAlerts,
  [remarkSafeHtml, { breaks: false }],
  inlineCache.remarkCacheLookup as unknown as PluggableList[number],
]

const BASE_REHYPE_PLUGINS: PluggableList = [
  singletonKatexPlugin as unknown as PluggableList[number],
  singletonHighlightPlugin as unknown as PluggableList[number],
  rehypeAnnotateCodeNodes,
]

const REHYPE_PLUGINS_PLAIN: PluggableList = [
  ...BASE_REHYPE_PLUGINS,
  blockPlainCache.rehypeCacheStore as unknown as PluggableList[number],
]

const REHYPE_PLUGINS_WITH_FILE_REFS: PluggableList = [
  ...BASE_REHYPE_PLUGINS,
  rehypeLinkBareFileRefs,
  blockFileRefsCache.rehypeCacheStore as unknown as PluggableList[number],
]

const INLINE_REHYPE_PLUGINS: PluggableList = [
  ...BASE_REHYPE_PLUGINS,
  inlineCache.rehypeCacheStore as unknown as PluggableList[number],
]

function extractReactText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractReactText).join('')
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractReactText(node.props.children)
  }
  return ''
}

const HEADING_FONT_SIZES: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
  1: 'calc(15.5px * var(--desk-font-scale, 1))',
  2: 'calc(14px * var(--desk-font-scale, 1))',
  3: 'calc(13px * var(--desk-font-scale, 1))',
  4: 'calc(12.5px * var(--desk-font-scale, 1))',
  5: 'calc(12px * var(--desk-font-scale, 1))',
  6: 'calc(12px * var(--desk-font-scale, 1))',
}

const COMPACT_HEADING_FONT_SIZES: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
  1: 'calc(13px * var(--desk-font-scale, 1))',
  2: 'calc(12.5px * var(--desk-font-scale, 1))',
  3: 'calc(12px * var(--desk-font-scale, 1))',
  4: 'calc(11.5px * var(--desk-font-scale, 1))',
  5: 'calc(11.5px * var(--desk-font-scale, 1))',
  6: 'calc(11px * var(--desk-font-scale, 1))',
}

const ALERT_META: Record<
  MarkdownAlertType,
  { color: string; Icon: React.FC<{ size?: number; className?: string }> }
> = {
  note: { color: 'var(--desk-info)', Icon: Info },
  tip: { color: 'var(--desk-success)', Icon: Lightbulb },
  important: { color: 'var(--desk-accent)', Icon: MessageSquareWarning },
  warning: { color: 'var(--desk-warning)', Icon: AlertTriangle },
  caution: { color: 'var(--desk-danger)', Icon: OctagonAlert },
}

const CodeBlockView: React.FC<{
  lang: string
  rawCode: string
  children: React.ReactNode
  onCopyText?: (text: string) => Promise<void> | void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
}> = ({ lang, rawCode, children, onCopyText, onOpenCodeInPane }) => {
  const { t, l } = useI18n()
  const [copied, setCopied] = useState(false)
  const [wrapped, setWrapped] = useState(false)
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
          await onCopyText(rawCode)
          return true
        } catch {
          // 降级到浏览器剪贴板 API
        }
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(rawCode)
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
      className="desk-md-codeblock rounded-lg overflow-hidden min-w-0 max-w-full"
      style={{
        background: 'var(--desk-bg-surface)',
        color: 'var(--desk-text-primary)',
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
        <span className="font-mono uppercase tracking-wider truncate">{lang || 'text'}</span>
        <div className="flex items-center gap-1 shrink-0">
          {onOpenCodeInPane && (
            <button
              type="button"
              data-code-open-pane="true"
              onClick={() => onOpenCodeInPane({ lang, code: rawCode })}
              aria-label={l('在分栏中打开代码', 'Open code in pane')}
              title={l('在分栏中打开', 'Open in pane')}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:opacity-80 cursor-pointer"
            >
              <PanelRight size={11} />
              <span>{l('分栏', 'Pane')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setWrapped((prev) => !prev)}
            aria-pressed={wrapped}
            aria-label={l('切换自动换行', 'Toggle word wrap')}
            title={wrapped ? l('取消自动换行', 'Disable word wrap') : l('开启自动换行', 'Enable word wrap')}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:opacity-80 cursor-pointer"
            style={wrapped ? { color: 'var(--desk-accent)', background: 'var(--desk-accent-soft)' } : undefined}
          >
            <WrapText size={11} />
          </button>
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
      </div>
      <pre
        className={`desk-chat-selectable select-text cursor-text p-2.5 max-w-full font-mono leading-snug m-0 ${
          wrapped ? 'whitespace-pre-wrap break-words overflow-x-hidden' : 'whitespace-pre overflow-x-auto'
        }`}
        style={{ fontSize: 'var(--desk-fs-code)' }}
      >
        {children}
      </pre>
    </div>
  )
}

const MarkdownImage: React.FC<{
  src?: string
  alt?: string
  title?: string
  isUser: boolean
}> = ({ src, alt, title, isUser }) => {
  const { l } = useI18n()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [src])

  if (!src || failed) {
    return (
      <span
        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] max-w-full align-middle"
        style={{
          background: isUser
            ? 'color-mix(in srgb, var(--desk-text-on-accent) 16%, transparent)'
            : 'var(--desk-bg-control)',
          border: isUser
            ? '1px solid color-mix(in srgb, var(--desk-text-on-accent) 24%, transparent)'
            : '1px solid var(--desk-separator)',
          color: isUser ? 'inherit' : 'var(--desk-text-secondary)',
        }}
      >
        <ImageOff size={12} className="shrink-0" />
        <span className="truncate">
          {!src
            ? alt || l('图片链接已拦截', 'Image URL blocked')
            : alt || src}
        </span>
      </span>
    )
  }

  return (
    <img
      src={src}
      alt={alt ?? ''}
      title={title}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="max-w-full max-h-[420px] h-auto rounded-lg object-contain block my-1"
      style={{
        border: isUser
          ? '1px solid color-mix(in srgb, var(--desk-text-on-accent) 24%, transparent)'
          : '1px solid var(--desk-separator)',
      }}
    />
  )
}

export function renderInlineMarkdown(text: string, keyPrefix: string): React.ReactNode[] {
  const processed = preprocessMarkdown(text)
  if (!processed) return []
  return [
    <React.Fragment key={`${keyPrefix}-inline`}>
      <ReactMarkdown
        remarkPlugins={INLINE_REMARK_PLUGINS}
        rehypePlugins={INLINE_REHYPE_PLUGINS}
        urlTransform={safeMarkdownUrlTransform}
        components={{
          p: ({ children }) => <>{children}</>,
          a: ({ href, children }) =>
            href ? (
              <a
                href={href}
                target={href.startsWith('#') ? undefined : '_blank'}
                rel={href.startsWith('#') ? undefined : 'noopener noreferrer'}
                className="underline decoration-dotted underline-offset-2 hover:opacity-80"
                style={{ color: 'var(--desk-accent)' }}
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          code: ({ children, ...rest }) => {
            const isBlock = Boolean((rest as Record<string, unknown>)['data-md-code-block'])
            if (isBlock) return <code>{children}</code>
            return (
              <code
                className="px-1 py-0.5 rounded font-mono break-all"
                style={{
                  fontSize: 'var(--desk-fs-code)',
                  background: 'var(--desk-bg-control)',
                  border: '1px solid var(--desk-separator)',
                }}
              >
                {children}
              </code>
            )
          },
          strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
          em: ({ children }) => <em className="italic">{children}</em>,
          del: ({ children }) => <del className="line-through opacity-70">{children}</del>,
          img: ({ src, alt, title }) => (
            <MarkdownImage src={typeof src === 'string' ? src : undefined} alt={alt} title={title} isUser={false} />
          ),
        }}
      >
        {processed}
      </ReactMarkdown>
    </React.Fragment>,
  ]
}

const MarkdownMessageInner: React.FC<MarkdownMessageProps> = ({
  content,
  className = '',
  variant = 'default',
  streaming = false,
  onCopyText,
  renderCodeBlock,
  urlTransform,
  onOpenFile,
  onOpenCodeInPane,
}) => {
  const { l } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const rawId = useId()
  const scopePrefix = useMemo(
    () => `md-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}-`,
    [rawId]
  )
  const processedContent = useMemo(() => preprocessMarkdown(content), [content])

  const remarkRehypeOptions = useMemo(
    () => ({
      clobberPrefix: scopePrefix,
      footnoteLabel: l('脚注', 'Footnotes'),
      footnoteBackLabel: l('返回正文', 'Back to content'),
    }),
    [scopePrefix, l]
  )

  const handleFragmentClick = useCallback((ev: React.MouseEvent<HTMLAnchorElement>, href: string) => {
    ev.preventDefault()
    const targetId = decodeURIComponent(href.slice(1))
    if (!targetId) return
    let targetEl: Element | null = null
    if (containerRef.current) {
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(targetId)
          : targetId.replace(/["\\]/g, '\\$&')
      targetEl = containerRef.current.querySelector(`[id="${escaped}"]`)
    }
    if (!targetEl && typeof document !== 'undefined') {
      targetEl = document.getElementById(targetId)
    }
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [])

  const isUser = variant === 'user'
  const isCompact = variant === 'compact'
  const streamingWithCustomCode = Boolean(streaming && renderCodeBlock)
  const streamingTailSource = streamingWithCustomCode ? processedContent : ''

  const components = useMemo<Components>(() => {
    const sizes = isCompact ? COMPACT_HEADING_FONT_SIZES : HEADING_FONT_SIZES
    const makeHeading = (level: 1 | 2 | 3 | 4 | 5 | 6) => {
      const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      const withRule = !isUser && !isCompact && (level === 1 || level === 2)
      const baseSpacing = isCompact
        ? level <= 2
          ? 'mt-1 first:mt-0'
          : 'mt-0.5 first:mt-0'
        : level === 1
          ? 'mt-2 first:mt-0'
          : level === 2
            ? 'mt-1.5 first:mt-0'
            : level === 3
              ? 'mt-1 first:mt-0'
              : 'mt-0.5 first:mt-0'
      return ({ children, id }: { children?: React.ReactNode; id?: string }) => (
        <Tag
          id={id}
          className={`font-semibold leading-snug [overflow-wrap:anywhere] min-w-0 ${baseSpacing} ${
            withRule ? 'pb-1 border-b' : ''
          } ${level === 6 ? 'opacity-80' : ''}`}
          style={{
            fontSize: sizes[level],
            ...(withRule ? { borderColor: 'var(--desk-separator)' } : {}),
          }}
        >
          {children}
        </Tag>
      )
    }

    const alertLabels: Record<MarkdownAlertType, string> = {
      note: l('注', 'Note'),
      tip: l('提示', 'Tip'),
      important: l('重要', 'Important'),
      warning: l('警告', 'Warning'),
      caution: l('注意', 'Caution'),
    }

    return {
      h1: makeHeading(1),
      h2: makeHeading(2),
      h3: makeHeading(3),
      h4: makeHeading(4),
      h5: makeHeading(5),
      h6: makeHeading(6),
      p: ({ children }) => <p className="m-0 [overflow-wrap:anywhere] min-w-0">{children}</p>,
      hr: () => (
        <hr
          className="my-1.5 border-0 h-px w-full"
          style={{
            background: isUser
              ? 'color-mix(in srgb, var(--desk-text-on-accent) 28%, transparent)'
              : 'var(--desk-separator)',
          }}
        />
      ),
      a: ({ href, children, id, className: aClass, ...rest }) => {
        if (!href) {
          return <span>{children}</span>
        }
        if (onOpenFile && !isUser && href.startsWith(CHAT_PANE_FILE_LINK_PREFIX)) {
          let decoded = ''
          try {
            decoded = decodeURIComponent(href.slice(CHAT_PANE_FILE_LINK_PREFIX.length))
          } catch {
            decoded = href.slice(CHAT_PANE_FILE_LINK_PREFIX.length)
          }
          const target = parseChatFileLinkTarget(decoded)
          if (target) {
            return (
              <button
                type="button"
                id={id}
                data-chat-file-link="true"
                data-file-path={target.filePath}
                title={l('点击在分栏中查看：{path}', 'Click to open in pane: {path}', {
                  path: formatFileTargetLabel(target),
                })}
                onClick={(ev) => {
                  if (
                    typeof window !== 'undefined' &&
                    window.getSelection &&
                    window.getSelection()?.toString()
                  ) {
                    return
                  }
                  ev.preventDefault()
                  ev.stopPropagation()
                  onOpenFile(target)
                }}
                className={`desk-file-ref break-all text-left align-baseline ${aClass ?? ''}`}
                aria-label={rest['aria-label']}
              >
                <FileText
                  size={11}
                  aria-hidden="true"
                  className="inline-block shrink-0 align-[-1.5px] mr-1 opacity-85"
                />
                {children}
              </button>
            )
          }
          return <span>{children}</span>
        }
        if (href.startsWith('#')) {
          return (
            <a
              id={id}
              href={href}
              onClick={(ev) => handleFragmentClick(ev, href)}
              className={`underline decoration-dotted underline-offset-2 hover:opacity-80 cursor-pointer ${aClass ?? ''}`}
              style={{ color: isUser ? 'inherit' : 'var(--desk-accent)' }}
              aria-label={rest['aria-label']}
            >
              {children}
            </a>
          )
        }
        return (
          <a
            id={id}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className={`underline decoration-dotted underline-offset-2 hover:opacity-80 ${aClass ?? ''}`}
            style={{ color: isUser ? 'inherit' : 'var(--desk-accent)' }}
          >
            {children}
          </a>
        )
      },
      img: ({ src, alt, title }) => (
        <MarkdownImage
          src={typeof src === 'string' ? src : undefined}
          alt={alt}
          title={title}
          isUser={isUser}
        />
      ),
      pre: ({ children }) => {
        const arr = React.Children.toArray(children)
        const only = arr.length === 1 ? arr[0] : null
        if (
          React.isValidElement<{
            className?: string
            children?: React.ReactNode
          }>(only) &&
          only.type !== undefined
        ) {
          const codeClassName = typeof only.props.className === 'string' ? only.props.className : ''
          const langMatch = /language-([^\s]+)/.exec(codeClassName)
          const lang = langMatch?.[1] ?? ''
          const astRaw = (only.props as Record<string, unknown>)['data-raw-code']
          const rawCode =
            typeof astRaw === 'string'
              ? astRaw
              : extractReactText(only.props.children).replace(/\n$/, '')
          const defaultRender = () => (
            <CodeBlockView
              lang={lang}
              rawCode={rawCode}
              onCopyText={onCopyText}
              onOpenCodeInPane={onOpenCodeInPane}
            >
              {only}
            </CodeBlockView>
          )
          if (renderCodeBlock) {
            const unclosed = Boolean(
              streamingWithCustomCode &&
                isMermaidCodeLanguage(lang) &&
                isTrailingMermaidFenceUnclosed(streamingTailSource, rawCode)
            )
            return (
              <>
                {renderCodeBlock({ lang, rawCode, unclosed, children: only, defaultRender })}
              </>
            )
          }
          return defaultRender()
        }
        return (
          <pre
            className="desk-chat-selectable select-text cursor-text p-2.5 rounded-lg overflow-x-auto max-w-full font-mono leading-snug m-0"
            style={{
              fontSize: 'var(--desk-fs-code)',
              background: 'var(--desk-bg-surface)',
              color: 'var(--desk-text-primary)',
              border: '1px solid var(--desk-separator)',
            }}
          >
            {children}
          </pre>
        )
      },
      code: ({ className: cClass, children, ...rest }) => {
        const restProps = rest as Record<string, unknown>
        const isBlock = Boolean(restProps['data-md-code-block'])
        if (isBlock) {
          return <code className={cClass}>{children}</code>
        }
        if (restProps['data-md-in-link']) {
          return (
            <code
              data-md-in-link="true"
              className="font-mono"
              style={{ fontSize: 'var(--desk-fs-code)' }}
            >
              {children}
            </code>
          )
        }
        const inlineTarget =
          onOpenFile && !isUser ? parseInlineCodeFileTarget(extractReactText(children)) : null
        if (inlineTarget && onOpenFile) {
          return (
            <code
              role="button"
              tabIndex={0}
              data-chat-file-code="true"
              data-file-path={inlineTarget.filePath}
              title={l('点击在分栏中查看：{path}', 'Click to open in pane: {path}', {
                path: formatFileTargetLabel(inlineTarget),
              })}
              onClick={(ev) => {
                if (
                  typeof window !== 'undefined' &&
                  window.getSelection &&
                  window.getSelection()?.toString()
                ) {
                  return
                }
                ev.preventDefault()
                ev.stopPropagation()
                onOpenFile(inlineTarget)
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault()
                  ev.stopPropagation()
                  onOpenFile(inlineTarget)
                }
              }}
              className="desk-file-ref break-all"
            >
              <FileText
                size={11}
                aria-hidden="true"
                className="inline-block shrink-0 align-[-1.5px] mr-1 opacity-85"
              />
              {children}
            </code>
          )
        }
        return (
          <code
            className="px-1 py-0.5 rounded font-mono break-all"
            style={{
              fontSize: 'var(--desk-fs-code)',
              background: isUser
                ? 'color-mix(in srgb, var(--desk-text-on-accent) 16%, transparent)'
                : 'var(--desk-bg-control)',
              border: isUser
                ? '1px solid color-mix(in srgb, var(--desk-text-on-accent) 24%, transparent)'
                : '1px solid var(--desk-separator)',
            }}
          >
            {children}
          </code>
        )
      },
      blockquote: ({ children, ...rest }) => {
        const rawAlert = (rest as Record<string, unknown>)['data-md-alert']
        const alertType: MarkdownAlertType | null =
          rawAlert === 'note' ||
          rawAlert === 'tip' ||
          rawAlert === 'important' ||
          rawAlert === 'warning' ||
          rawAlert === 'caution'
            ? rawAlert
            : null
        if (alertType) {
          const meta = ALERT_META[alertType]
          const AlertIcon = meta.Icon
          return (
            <blockquote
              data-md-alert={alertType}
              className="m-0 pl-3 pr-2.5 py-2 rounded-r-lg flex flex-col gap-1.5 min-w-0 max-w-full"
              style={
                isUser
                  ? {
                      borderLeft:
                        '3px solid color-mix(in srgb, var(--desk-text-on-accent) 72%, transparent)',
                      background:
                        'color-mix(in srgb, var(--desk-text-on-accent) 14%, transparent)',
                    }
                  : {
                      borderLeft: `3px solid ${meta.color}`,
                      background: `color-mix(in srgb, ${meta.color} 10%, transparent)`,
                    }
              }
            >
              <div
                className="select-none flex items-center gap-1.5 font-semibold leading-none"
                style={{
                  fontSize: 'var(--desk-fs-xs)',
                  color: isUser ? 'inherit' : meta.color,
                }}
              >
                <AlertIcon size={13} className="shrink-0" />
                <span>{alertLabels[alertType]}</span>
              </div>
              <div className="flex flex-col gap-1.5 min-w-0">{children}</div>
            </blockquote>
          )
        }
        return (
          <blockquote
            className="m-0 pl-3 pr-2.5 py-1.5 rounded-r-lg flex flex-col gap-1.5 min-w-0 max-w-full"
            style={
              isUser
                ? {
                    borderLeft:
                      '3px solid color-mix(in srgb, var(--desk-text-on-accent) 55%, transparent)',
                    background: 'color-mix(in srgb, var(--desk-text-on-accent) 12%, transparent)',
                  }
                : {
                    borderLeft: '3px solid var(--desk-accent)',
                    background: 'var(--desk-bg-control)',
                    color: 'var(--desk-text-secondary)',
                  }
            }
          >
            {children}
          </blockquote>
        )
      },
      table: ({ children }) => (
        <div
          className="overflow-x-auto max-w-full rounded-lg min-w-0"
          style={{
            border: isUser
              ? '1px solid color-mix(in srgb, var(--desk-text-on-accent) 24%, transparent)'
              : '1px solid var(--desk-separator)',
          }}
        >
          <table className="w-full border-collapse" style={{ fontSize: 'var(--desk-fs-sm)' }}>
            {children}
          </table>
        </div>
      ),
      thead: ({ children }) => (
        <thead
          style={{
            background: isUser
              ? 'color-mix(in srgb, var(--desk-text-on-accent) 14%, transparent)'
              : 'var(--desk-bg-control)',
          }}
        >
          {children}
        </thead>
      ),
      tbody: ({ children }) => <tbody>{children}</tbody>,
      tr: ({ children }) => <tr>{children}</tr>,
      th: ({ children, style, align }) => {
        const textAlign =
          (style?.textAlign ?? (align as React.CSSProperties['textAlign'] | undefined)) || 'left'
        return (
          <th
            className="px-3 py-1.5 font-semibold whitespace-nowrap"
            style={{
              ...style,
              textAlign,
              borderBottom: isUser
                ? '1px solid color-mix(in srgb, var(--desk-text-on-accent) 24%, transparent)'
                : '1px solid var(--desk-separator)',
            }}
          >
            {children}
          </th>
        )
      },
      td: ({ children, style, align }) => {
        const textAlign =
          (style?.textAlign ?? (align as React.CSSProperties['textAlign'] | undefined)) || 'left'
        return (
          <td
            className="px-3 py-1.5 align-top [overflow-wrap:anywhere]"
            style={{
              ...style,
              textAlign,
            }}
          >
            {children}
          </td>
        )
      },
      ul: ({ children, className: uClass }) => {
        const isTaskList = Boolean(uClass?.includes('contains-task-list'))
        return (
          <ul
            className={`m-0 flex flex-col gap-1 min-w-0 ${
              isTaskList ? 'list-none pl-1 contains-task-list' : 'list-disc pl-5'
            }`}
          >
            {children}
          </ul>
        )
      },
      ol: ({ children, start, className: oClass }) => (
        <ol
          start={start}
          className={`m-0 flex flex-col gap-1 min-w-0 list-decimal pl-5 ${oClass ?? ''}`}
        >
          {children}
        </ol>
      ),
      li: ({ children, className: liClass, id }) => (
        <li id={id} className={`min-w-0 [overflow-wrap:anywhere] ${liClass ?? ''}`}>
          {children}
        </li>
      ),
      input: ({ type, checked }) => {
        if (type === 'checkbox') {
          return (
            <input
              type="checkbox"
              checked={Boolean(checked)}
              readOnly
              tabIndex={-1}
              className="mt-1 mr-1.5 shrink-0 pointer-events-none align-top"
            />
          )
        }
        return null
      },
      section: ({ children, className: sClass, ...rest }) => {
        if ('data-footnotes' in rest) {
          return (
            <section
              data-footnotes=""
              className={`desk-md-footnotes mt-2 pt-2 border-t min-w-0 max-w-full ${sClass ?? ''}`}
              style={{
                borderColor: isUser
                  ? 'color-mix(in srgb, var(--desk-text-on-accent) 22%, transparent)'
                  : 'var(--desk-separator)',
                fontSize: 'var(--desk-fs-xs)',
                color: isUser ? 'inherit' : 'var(--desk-text-secondary)',
              }}
            >
              {children}
            </section>
          )
        }
        return <section className={sClass}>{children}</section>
      },
      details: ({ children, open }) => (
        <details
          open={open}
          className="desk-md-details rounded-lg overflow-hidden min-w-0 max-w-full"
          style={{
            background: isUser
              ? 'color-mix(in srgb, var(--desk-text-on-accent) 10%, transparent)'
              : 'var(--desk-bg-control)',
            border: isUser
              ? '1px solid color-mix(in srgb, var(--desk-text-on-accent) 24%, transparent)'
              : '1px solid var(--desk-separator)',
          }}
        >
          {children}
        </details>
      ),
      summary: ({ children }) => (
        <summary className="select-none cursor-pointer font-medium px-3 py-1.5">
          {children}
        </summary>
      ),
      kbd: ({ children }) => (
        <kbd
          className="px-1.5 py-0.5 rounded font-mono"
          style={{
            fontSize: 'var(--desk-fs-xs)',
            background: isUser
              ? 'color-mix(in srgb, var(--desk-text-on-accent) 18%, transparent)'
              : 'var(--desk-bg-control)',
            border: isUser
              ? '1px solid color-mix(in srgb, var(--desk-text-on-accent) 32%, transparent)'
              : '1px solid var(--desk-separator)',
          }}
        >
          {children}
        </kbd>
      ),
      sub: ({ children }) => <sub className="text-[0.8em]">{children}</sub>,
      sup: ({ children }) => <sup className="text-[0.8em]">{children}</sup>,
      mark: ({ children }) => (
        <mark
          className="px-1 rounded-sm"
          style={{
            background: isUser
              ? 'color-mix(in srgb, var(--desk-text-on-accent) 28%, transparent)'
              : 'var(--desk-warning-soft)',
            color: 'inherit',
          }}
        >
          {children}
        </mark>
      ),
      strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
      em: ({ children }) => <em className="italic">{children}</em>,
      del: ({ children }) => <del className="line-through opacity-70">{children}</del>,
    }
  }, [
    isUser,
    isCompact,
    l,
    onCopyText,
    renderCodeBlock,
    streamingWithCustomCode,
    streamingTailSource,
    handleFragmentClick,
    onOpenFile,
    onOpenCodeInPane,
  ])

  const effectiveUrlTransform = useCallback(
    (url: string, key: string): string => {
      if (onOpenFile && !isUser && key === 'href' && parseChatFileLinkTarget(url)) {
        return `${CHAT_PANE_FILE_LINK_PREFIX}${encodeURIComponent(url)}`
      }
      return (urlTransform ?? safeMarkdownUrlTransform)(url, key)
    },
    [onOpenFile, isUser, urlTransform]
  )

  return (
    <div
      ref={containerRef}
      className={`desk-md ${isUser ? 'desk-md-user' : ''} ${
        isCompact ? 'desk-md-compact' : ''
      } desk-chat-selectable select-text cursor-text flex flex-col ${
        isCompact ? 'gap-1.5' : 'gap-2'
      } leading-relaxed min-w-0 max-w-full ${className}`}
      style={{ fontSize: isCompact ? 'inherit' : 'var(--desk-fs-base)' }}
    >
      <ReactMarkdown
        remarkPlugins={onOpenFile && !isUser ? REMARK_PLUGINS_WITH_FILE_REFS : REMARK_PLUGINS_PLAIN}
        rehypePlugins={onOpenFile && !isUser ? REHYPE_PLUGINS_WITH_FILE_REFS : REHYPE_PLUGINS_PLAIN}
        remarkRehypeOptions={remarkRehypeOptions}
        urlTransform={effectiveUrlTransform}
        components={components}
      >
        {processedContent}
      </ReactMarkdown>
    </div>
  )
}

export const MarkdownMessageBlock = React.memo(MarkdownMessageInner)

function countDisplayMathDelimsOutsideInlineCode(line: string): number {
  let count = 0
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === '`') {
      let tickLen = 1
      while (line[i + tickLen] === '`') tickLen += 1
      let j = i + tickLen
      let closeIdx = -1
      while (j < line.length) {
        if (line[j] === '`') {
          let run = 1
          while (line[j + run] === '`') run += 1
          if (run === tickLen) {
            closeIdx = j
            break
          }
          j += run
          continue
        }
        j += 1
      }
      if (closeIdx >= 0) {
        i = closeIdx + tickLen
        continue
      }
      i += tickLen
      continue
    }
    if (ch === '\\' && i + 1 < line.length) {
      i += 2
      continue
    }
    if (ch === '$' && line[i + 1] === '$') {
      count += 1
      i += 2
      continue
    }
    i += 1
  }
  return count
}

/**
 * 将长文本在顶层闭合边界（非代码围栏、非公式块、非折叠块、非缩进代码块、非列表/表格延续行）
 * 切分为稳定分块，供流式与终态统一复用 `React.memo` 与 HAST LRU 缓存，
 * 避免长回复在输出结束（`streaming: true -> false`）时丢弃分块触发全量重解析与间距跳变。
 */
export function splitMarkdownChunks(raw: string): string[] | null {
  if (raw.length < 360) return null
  // 若包含脚注、引用式链接/图片定义、页内锚点跳转或 LaTeX \[...\] 块，保持单文档解析以确保语义完整
  if (raw.includes('[^')) return null
  if (/^[ \t]{0,3}\[[^\]\n]+\]:/m.test(raw)) return null
  if (raw.includes('](#')) return null
  if (raw.includes('\\[')) return null

  const lines = raw.split('\n')
  const chunks: string[] = []
  let chunkStartLine = 0
  let activeFence: { char: '`' | '~'; count: number } | null = null
  let inMathBlock = false
  let detailsDepth = 0

  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()

    if (activeFence !== null) {
      if (isFenceCloseLine(line, activeFence.char, activeFence.count)) {
        activeFence = null
      }
      continue
    }

    const fenceOpen = matchFenceOpenLine(line)
    if (fenceOpen) {
      activeFence = { char: fenceOpen.char, count: fenceOpen.count }
      continue
    }

    if (countDisplayMathDelimsOutsideInlineCode(line) % 2 === 1) {
      inMathBlock = !inMathBlock
      continue
    }
    if (inMathBlock) continue

    if (/^<details\b/i.test(trimmed)) detailsDepth += 1
    if (/<\/details>\s*$/i.test(trimmed)) detailsDepth = Math.max(0, detailsDepth - 1)
    if (detailsDepth > 0) continue

    if (trimmed === '' && i > chunkStartLine) {
      const nextLine = lines[i + 1] ?? ''
      const nextTrimmed = nextLine.trim()
      // 不在列表缩进延续或有序列表/引用块紧邻空行处切分
      if (
        nextTrimmed !== '' &&
        !/^(?:[ \t]{2,}|\t|>|[-*+][ \t]|\d+[.)][ \t]|\|)/.test(nextLine)
      ) {
        const prevRawLine = lines[i - 1] ?? ''
        const prevLine = prevRawLine.trim()
        if (
          !/^(?:[ \t]{4,}|\t)/.test(prevRawLine) &&
          !/^(?:>|[-*+][ \t]|\d+[.)][ \t]|\|)/.test(prevLine)
        ) {
          const piece = lines.slice(chunkStartLine, i).join('\n').trim()
          if (piece.length >= 120) {
            chunks.push(piece)
            chunkStartLine = i + 1
          }
        }
      }
    }
  }

  if (chunks.length === 0) return null
  const tail = lines.slice(chunkStartLine).join('\n')
  if (tail.trim().length > 0) {
    chunks.push(tail)
  }
  return chunks.length > 1 ? chunks : null
}

const StreamingAwareMarkdownMessage: React.FC<MarkdownMessageProps> = (props) => {
  const {
    content,
    className = '',
    variant = 'default',
    streaming = false,
    onCopyText,
    renderCodeBlock,
    urlTransform,
    onOpenFile,
    onOpenCodeInPane,
  } = props
  const chunks = useMemo(() => splitMarkdownChunks(content), [content])
  if (!chunks) {
    return <MarkdownMessageBlock {...props} />
  }
  const isCompact = variant === 'compact'
  return (
    <div className={`flex flex-col ${isCompact ? 'gap-1.5' : 'gap-2'} min-w-0 max-w-full ${className}`}>
      {chunks.map((chunk, idx) => (
        <MarkdownMessageBlock
          key={idx}
          content={chunk}
          variant={variant}
          streaming={streaming && idx === chunks.length - 1}
          onCopyText={onCopyText}
          renderCodeBlock={renderCodeBlock}
          urlTransform={urlTransform}
          onOpenFile={onOpenFile}
          onOpenCodeInPane={onOpenCodeInPane}
        />
      ))}
    </div>
  )
}

export const MarkdownMessage = React.memo(StreamingAwareMarkdownMessage)
