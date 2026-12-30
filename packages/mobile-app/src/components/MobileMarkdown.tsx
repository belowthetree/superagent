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

const REMARK_PLUGINS: NonNullable<MarkdownProps['remarkPlugins']> = [
  remarkGfm,
  remarkMath,
  remarkBreaks,
  remarkGfmAlerts,
  remarkSafeHtml,
]

// Use `lowlight.common` (~35 popular languages) instead of full 190-language bundle.
const REHYPE_PLUGINS: NonNullable<MarkdownProps['rehypePlugins']> = [
  rehypeKatex,
  [rehypeHighlight, { languages: lowlightCommon, detect: true, ignoreMissing: true }],
]

export const MobileMarkdown: React.FC<MobileMarkdownProps> = React.memo(
  ({ content, className }) => {
    const processed = useMemo(() => preprocessMarkdown(content || ''), [content])
    return (
      <div className={`mobile-md text-[length:var(--desk-fs-base)] ${className ?? ''}`}>
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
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
