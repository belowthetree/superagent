import React, { useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkBreaks from 'remark-breaks'
import rehypeKatex from 'rehype-katex'
import rehypeHighlight from 'rehype-highlight'
import { common as lowlightCommon } from 'lowlight'
import {
  preprocessMarkdown,
  remarkGfmAlerts,
  remarkSafeHtml,
  safeMarkdownUrlTransform,
} from '@superagent/agent-core/markdown-plugins'
import { MobileErrorBoundary } from './ErrorBoundary'

export interface MobileMarkdownProps {
  content: string
  className?: string
  urlTransform?: (url: string, key: string) => string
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
]

const REHYPE_PLUGINS_PLAIN: NonNullable<MarkdownProps['rehypePlugins']> = [
  [rehypeHighlight, { languages: lowlightCommon, detect: false, ignoreMissing: true }],
]

export const MobileMarkdown: React.FC<MobileMarkdownProps> = React.memo(
  ({ content, className, urlTransform }) => {
    const rawText = typeof content === 'string' ? content : content == null ? '' : String(content)
    const processed = useMemo(() => {
      try {
        return preprocessMarkdown(rawText)
      } catch {
        return rawText
      }
    }, [rawText])
    const hasMath = processed.includes('$') || /```math\b/i.test(processed)
    return (
      <div className={`mobile-md text-[length:var(--desk-fs-base)] ${className ?? ''}`}>
        <MobileErrorBoundary
          variant="inline"
          resetKey={processed}
          fallback={<div className="whitespace-pre-wrap break-words">{rawText}</div>}
        >
          <ReactMarkdown
            remarkPlugins={hasMath ? REMARK_PLUGINS_MATH : REMARK_PLUGINS_PLAIN}
            rehypePlugins={hasMath ? REHYPE_PLUGINS_MATH : REHYPE_PLUGINS_PLAIN}
            urlTransform={urlTransform ?? safeMarkdownUrlTransform}
            components={{
              a: ({ href, children, node: _node, ...rest }) =>
                href ? (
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
                ),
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
