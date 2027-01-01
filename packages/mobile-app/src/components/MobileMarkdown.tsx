import React, { useCallback, useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkBreaks from 'remark-breaks'
import rehypeKatex from 'rehype-katex'
import rehypeHighlight from 'rehype-highlight'
import { common as lowlightCommon } from 'lowlight'
import { FileText } from 'lucide-react'
import {
  CHAT_PANE_FILE_LINK_PREFIX,
  parseChatFileLinkTarget,
  parseInlineCodeFileTarget,
  type ChatFileLinkTarget,
} from '@superagent/shared'
import {
  preprocessMarkdown,
  rehypeAnnotateCodeNodes,
  rehypeLinkBareFileRefs,
  remarkGfmAlerts,
  remarkSafeHtml,
  safeMarkdownUrlTransform,
} from '@superagent/agent-core/markdown-plugins'
import { MobileErrorBoundary } from './ErrorBoundary'

export interface MobileMarkdownProps {
  content: string
  className?: string
  urlTransform?: (url: string, key: string) => string
  onOpenFile?: (target: ChatFileLinkTarget) => void
}

type MarkdownProps = React.ComponentProps<typeof ReactMarkdown>

const REMARK_PLUGINS_MATH: NonNullable<MarkdownProps['remarkPlugins']> = [
  remarkGfm,
  remarkMath,
  remarkGfmAlerts,
  remarkBreaks,
  [remarkSafeHtml, { breaks: true }],
]

const REMARK_PLUGINS_PLAIN: NonNullable<MarkdownProps['remarkPlugins']> = [
  remarkGfm,
  remarkGfmAlerts,
  remarkBreaks,
  [remarkSafeHtml, { breaks: true }],
]

// Use `lowlight.common` (~35 popular languages) instead of full 190-language bundle.
// Keep `detect: false` so untagged code blocks do not run expensive highlightAuto on mobile.
const REHYPE_PLUGINS_MATH: NonNullable<MarkdownProps['rehypePlugins']> = [
  [rehypeKatex, { strict: false, throwOnError: false, errorColor: 'var(--desk-danger)' }],
  [rehypeHighlight, { languages: lowlightCommon, detect: false, ignoreMissing: true }],
  rehypeAnnotateCodeNodes,
]

const REHYPE_PLUGINS_PLAIN: NonNullable<MarkdownProps['rehypePlugins']> = [
  [rehypeHighlight, { languages: lowlightCommon, detect: false, ignoreMissing: true }],
  rehypeAnnotateCodeNodes,
]

const REHYPE_PLUGINS_MATH_WITH_FILE_REFS: NonNullable<MarkdownProps['rehypePlugins']> = [
  ...REHYPE_PLUGINS_MATH,
  rehypeLinkBareFileRefs,
]

const REHYPE_PLUGINS_PLAIN_WITH_FILE_REFS: NonNullable<MarkdownProps['rehypePlugins']> = [
  ...REHYPE_PLUGINS_PLAIN,
  rehypeLinkBareFileRefs,
]

function extractText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractText(node.props.children)
  }
  return ''
}

export const MobileMarkdown: React.FC<MobileMarkdownProps> = React.memo(
  ({ content, className, urlTransform, onOpenFile }) => {
    const rawText = typeof content === 'string' ? content : content == null ? '' : String(content)
    const processed = useMemo(() => {
      try {
        return preprocessMarkdown(rawText)
      } catch {
        return rawText
      }
    }, [rawText])
    const hasMath = processed.includes('$') || /```math\b/i.test(processed)
    const effectiveUrlTransform = useCallback(
      (url: string, key: string): string => {
        if (onOpenFile && key === 'href' && parseChatFileLinkTarget(url)) {
          return `${CHAT_PANE_FILE_LINK_PREFIX}${encodeURIComponent(url)}`
        }
        return (urlTransform ?? safeMarkdownUrlTransform)(url, key)
      },
      [onOpenFile, urlTransform]
    )
    return (
      <div className={`mobile-md text-[length:var(--desk-fs-base)] ${className ?? ''}`}>
        <MobileErrorBoundary
          variant="inline"
          resetKey={processed}
          fallback={<div className="whitespace-pre-wrap break-words">{rawText}</div>}
        >
          <ReactMarkdown
            remarkPlugins={hasMath ? REMARK_PLUGINS_MATH : REMARK_PLUGINS_PLAIN}
            rehypePlugins={
              onOpenFile
                ? hasMath
                  ? REHYPE_PLUGINS_MATH_WITH_FILE_REFS
                  : REHYPE_PLUGINS_PLAIN_WITH_FILE_REFS
                : hasMath
                  ? REHYPE_PLUGINS_MATH
                  : REHYPE_PLUGINS_PLAIN
            }
            urlTransform={effectiveUrlTransform}
            components={{
              a: ({ href, children, node: _node, ...rest }) => {
                if (onOpenFile && href && href.startsWith(CHAT_PANE_FILE_LINK_PREFIX)) {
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
                        data-chat-file-link="true"
                        data-file-path={target.filePath}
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
                        className="m-file-ref break-all text-left align-baseline"
                      >
                        <FileText
                          size={12}
                          aria-hidden="true"
                          className="inline-block shrink-0 align-[-1.5px] mr-1 opacity-85"
                        />
                        {children}
                      </button>
                    )
                  }
                  return <span>{children}</span>
                }
                return href ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    {...rest}
                  >
                    {children}
                  </a>
                ) : (
                  <span>{children}</span>
                )
              },
              code: ({ className: cClass, children, node: _node, ...rest }) => {
                const restProps = rest as Record<string, unknown>
                const isBlock = Boolean(
                  restProps['data-md-code-block'] || (cClass && /language-/.test(cClass))
                )
                if (isBlock) {
                  return (
                    <code className={cClass} {...rest}>
                      {children}
                    </code>
                  )
                }
                if (restProps['data-md-in-link']) {
                  return (
                    <code data-md-in-link="true" className={cClass}>
                      {children}
                    </code>
                  )
                }
                const inlineTarget = onOpenFile
                  ? parseInlineCodeFileTarget(extractText(children))
                  : null
                if (inlineTarget && onOpenFile) {
                  return (
                    <code
                      role="button"
                      tabIndex={0}
                      data-chat-file-code="true"
                      data-file-path={inlineTarget.filePath}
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
                      className="m-file-ref break-all"
                    >
                      <FileText
                        size={12}
                        aria-hidden="true"
                        className="inline-block shrink-0 align-[-1.5px] mr-1 opacity-85"
                      />
                      {children}
                    </code>
                  )
                }
                return (
                  <code className={cClass} {...rest}>
                    {children}
                  </code>
                )
              },
            }}
          >
            {processed}
          </ReactMarkdown>
        </MobileErrorBoundary>
      </div>
    )
  }
)
MobileMarkdown.displayName = 'MobileMarkdown'
