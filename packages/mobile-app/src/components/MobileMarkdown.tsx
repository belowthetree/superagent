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

export interface MobileMarkdownProps {
  content: string
  className?: string
}

type MarkdownProps = React.ComponentProps<typeof ReactMarkdown>

const REMARK_PLUGINS_MATH: NonNullable<MarkdownProps['remarkPlugins']> = [
  remarkGfm,
  remarkMath,
  remarkBreaks,
  remarkGfmAlerts,
  remarkSafeHtml,
]

const REMARK_PLUGINS_PLAIN: NonNullable<MarkdownProps['remarkPlugins']> = [
  remarkGfm,
  remarkBreaks,
  remarkGfmAlerts,
  remarkSafeHtml,
]

// Use `lowlight.common` (~35 popular languages) instead of full 190-language bundle.
// Keep `detect: false` so untagged code blocks do not run expensive highlightAuto on mobile.
const REHYPE_PLUGINS_MATH: NonNullable<MarkdownProps['rehypePlugins']> = [
  rehypeKatex,
  [rehypeHighlight, { languages: lowlightCommon, detect: false, ignoreMissing: true }],
]

const REHYPE_PLUGINS_PLAIN: NonNullable<MarkdownProps['rehypePlugins']> = [
  [rehypeHighlight, { languages: lowlightCommon, detect: false, ignoreMissing: true }],
]

export const MobileMarkdown: React.FC<MobileMarkdownProps> = React.memo(
  ({ content, className }) => {
    const processed = useMemo(() => preprocessMarkdown(content || ''), [content])
    const hasMath = processed.includes('$')
    return (
      <div className={`mobile-md text-[length:var(--desk-fs-base)] ${className ?? ''}`}>
        <ReactMarkdown
          remarkPlugins={hasMath ? REMARK_PLUGINS_MATH : REMARK_PLUGINS_PLAIN}
          rehypePlugins={hasMath ? REHYPE_PLUGINS_MATH : REHYPE_PLUGINS_PLAIN}
          urlTransform={safeMarkdownUrlTransform}
          components={{
            a: ({ href, children, ...rest }) => (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                {...rest}
              >
                {children}
              </a>
            ),
          }}
        >
          {processed}
        </ReactMarkdown>
      </div>
    )
  }
)
MobileMarkdown.displayName = 'MobileMarkdown'
