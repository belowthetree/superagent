import fsp from 'node:fs/promises'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentSessionMessage } from '@superagent/shared'

async function loadMarkdownModule() {
  const mdModulePath: string = '../packages/builtin-plugins/src/plugin-agent/MarkdownMessage.tsx'
  return (await import(mdModulePath)) as {
    MarkdownMessage: React.FC<{
      content: string
      className?: string
      variant?: 'default' | 'user' | 'compact'
    }>
    parseMarkdownBlocks: (markdown: string) => Array<{
      type: string
      alertType?: string
      lang?: string
      body?: string
    }>
    preprocessMarkdown: (markdown: string) => string
    renderInlineMarkdown: (text: string, keyPrefix: string) => React.ReactNode[]
    isSafeMarkdownLinkUrl: (rawUrl: string) => boolean
    isSafeMarkdownImageUrl: (rawUrl: string) => boolean
    safeMarkdownUrlTransform: (url: string, key: string) => string
  }
}

async function loadConversationStreamModule() {
  const streamModPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream.tsx'
  return (await import(streamModPath)) as {
    ConversationStream: React.FC<{
      messages: readonly AgentSessionMessage[]
      draft: null
      pendingUserMessage?: { id: string; content: string; createdAt: number } | null
      starterPrompts: readonly string[]
      onSelectStarterPrompt: () => void
      errorBanner: null
      onFallbackToBuiltin: () => void
      initialExpandedIds?: readonly string[]
    }>
  }
}

describe('Phase 30: Full Markdown support for chat messages', () => {
  it('renders complete CommonMark structures including nested formatting, intraword underscores, reference links, escapes, entities, and nested lists', async () => {
    const { MarkdownMessage, renderInlineMarkdown } = await loadMarkdownModule()

    const md = [
      '# ATX H1',
      '',
      'Setext H1',
      '===',
      '',
      'Setext H2',
      '---',
      '',
      '## ATX H2',
      '### ATX H3',
      '#### ATX H4',
      '##### ATX H5',
      '###### ATX H6',
      '',
      'Nested **bold with *italic* and `code`** plus ***bold italic*** and _em_, keep foo_bar_baz literal.',
      '',
      'Reference [docs][ref], balanced [wiki](https://en.wikipedia.org/wiki/Foo_(bar)), autolink <https://example.com> and <hi@example.com>.',
      '',
      'Escaped \\*literal\\* and entities &copy; &mdash;',
      '',
      '    indentedCode()',
      '',
      '~~~js',
      'const tilde = 1',
      '~~~',
      '',
      '- item 1',
      '  - nested bullet',
      '    1) nested ordered',
      '',
      '3. start at three',
      '',
      '   second paragraph',
      '',
      '> outer quote',
      '> > inner quote',
      '',
      '***',
      '',
      '[ref]: https://example.com/docs',
    ].join('\n')

    const html = renderToStaticMarkup(React.createElement(MarkdownMessage, { content: md }))
    expect(html.match(/<h1\b/g)?.length).toBeGreaterThanOrEqual(2)
    expect(html.match(/<h2\b/g)?.length).toBeGreaterThanOrEqual(2)
    expect(html).toContain('<h3')
    expect(html).toContain('<h4')
    expect(html).toContain('<h5')
    expect(html).toContain('<h6')

    expect(html).toMatch(/<strong[^>]*>bold with <em[^>]*>italic<\/em> and <code[^>]*>code<\/code><\/strong>/)
    expect(html).toContain('foo_bar_baz')
    expect(html).not.toContain('<em>bar</em>')

    expect(html).toContain('href="https://example.com/docs"')
    expect(html).toContain('href="https://en.wikipedia.org/wiki/Foo_(bar)"')
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('href="mailto:hi@example.com"')

    expect(html).toContain('*literal*')
    expect(html).not.toContain('<em>literal</em>')
    expect(html).toContain('©')
    expect(html).toContain('—')

    expect(html).toContain('indentedCode()')
    expect(html).toContain('tilde')
    expect(html).toContain('start="3"')
    expect(html).toContain('second paragraph')
    expect(html.match(/<blockquote\b/g)?.length).toBeGreaterThanOrEqual(2)
    expect(html).toContain('<hr')

    const unclosedHtml = renderToStaticMarkup(
      React.createElement(MarkdownMessage, { content: '```ts\nconst unclosed = true' })
    )
    expect(unclosedHtml).toContain('unclosed')
    expect(unclosedHtml).toContain('hljs-keyword')

    const inlineNodes = renderInlineMarkdown('Hello **inline** `x`', 't1')
    const inlineHtml = renderToStaticMarkup(React.createElement(React.Fragment, null, ...inlineNodes))
    expect(inlineHtml).toContain('<strong')
    expect(inlineHtml).toContain('<code')
  })

  it('renders GFM tables, escaped pipes, <br> in cells, task lists, strikethrough, autolinks, scoped footnotes, and alerts', async () => {
    const { MarkdownMessage, parseMarkdownBlocks } = await loadMarkdownModule()

    const md = [
      '| Left | Center | Right |',
      '| :--- | :---: | ---: |',
      '| `a \\| b` | line1<br>line2 | ~~old~~ |',
      '',
      '- [x] Done task',
      '- [ ] Open task',
      '',
      'Bare URL https://example.com and www.example.com',
      '',
      'See footnote[^1].',
      '',
      '[^1]: Footnote detail text.',
      '',
      '> [!NOTE]',
      '> Note body',
      '',
      '> [!TIP]',
      '> Tip body',
      '',
      '> [!IMPORTANT]',
      '> Important body',
      '',
      '> [!WARNING]',
      '> Warning body',
      '',
      '> [!CAUTION]',
      '> Caution body',
    ].join('\n')

    const blocks = parseMarkdownBlocks(md)
    expect(blocks.some((b) => b.type === 'table')).toBe(true)
    expect(blocks.some((b) => b.type === 'footnoteDefinition')).toBe(true)
    expect(blocks.filter((b) => b.type === 'blockquote' && b.alertType).length).toBe(5)

    const html = renderToStaticMarkup(React.createElement(MarkdownMessage, { content: md }))
    expect(html).toContain('text-align:center')
    expect(html).toContain('text-align:right')
    expect(html).toContain('a | b')
    expect(html).toMatch(/line1<br\s*\/>\s*line2/)
    expect(html).toContain('<del')
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('href="http://www.example.com"')
    expect(html).toContain('data-footnotes=""')
    expect(html).toContain('data-md-alert="note"')
    expect(html).toContain('data-md-alert="tip"')
    expect(html).toContain('data-md-alert="important"')
    expect(html).toContain('data-md-alert="warning"')
    expect(html).toContain('data-md-alert="caution"')

    // Two separate renders must scope footnote IDs independently (no collision)
    const twoHtml = renderToStaticMarkup(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(MarkdownMessage, { content: 'A[^1]\n\n[^1]: First' }),
        React.createElement(MarkdownMessage, { content: 'B[^1]\n\n[^1]: Second' })
      )
    )
    const fnIds = [...twoHtml.matchAll(/id="([^"]*fn-1)"/g)].map((m) => m[1])
    expect(fnIds).toHaveLength(2)
    expect(fnIds[0]).not.toBe(fnIds[1])
  })

  it('renders LaTeX math via KaTeX, protects currency amounts and code spans, and survives malformed math', async () => {
    const { MarkdownMessage, preprocessMarkdown } = await loadMarkdownModule()

    expect(preprocessMarkdown('$5 and $10')).toBe('\\$5 and \\$10')
    expect(preprocessMarkdown('$5-$10')).toBe('\\$5-\\$10')
    expect(preprocessMarkdown('costs $50')).toBe('costs \\$50')
    expect(preprocessMarkdown('`$HOME`')).toBe('`$HOME`')
    expect(preprocessMarkdown('```sh\necho $HOME\n```')).toBe('```sh\necho $HOME\n```')

    const mathMd = [
      'Inline $E = mc^2$ and parens \\(a + b\\) and CJK $\\text{速度} = \\frac{s}{t}$.',
      '',
      '$$',
      '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
      '$$',
      '',
      '\\[',
      'x^2 + y^2 = z^2',
      '\\]',
      '',
      'Currency: $5 and $10, range $5-$10, costs $50.',
      '',
      'Code: `$HOME`',
      '',
      '```sh',
      'echo $HOME',
      '```',
      '',
      'Malformed streaming math: $$\\frac{a',
    ].join('\n')

    const html = renderToStaticMarkup(React.createElement(MarkdownMessage, { content: mathMd }))
    expect(html).toContain('katex')
    expect(html).toContain('katex-display')
    expect(html).toContain('$5 and $10')
    expect(html).toContain('$5-$10')
    expect(html).toContain('$50')
    expect(html).toContain('$HOME')

    const currencyOnlyHtml = renderToStaticMarkup(
      React.createElement(MarkdownMessage, { content: 'Price is $5 and $10, range $5-$10, costs $50.' })
    )
    expect(currencyOnlyHtml).not.toContain('katex')
    expect(currencyOnlyHtml).toContain('$5 and $10')
    expect(currencyOnlyHtml).toContain('$5-$10')
    expect(currencyOnlyHtml).toContain('$50')
  })

  it('highlights fenced code blocks with lowlight and keeps unlabeled/unknown languages clean with copy/wrap controls', async () => {
    const { MarkdownMessage } = await loadMarkdownModule()

    const md = [
      '```ts',
      'export const greet = (name: string) => `hi ${name}`',
      '```',
      '',
      '```python',
      'def add(a, b): return a + b',
      '```',
      '',
      '```bash',
      'echo "hello"',
      '```',
      '',
      '```json',
      '{"ok": true, "count": 42}',
      '```',
      '',
      '```powershell',
      'Get-ChildItem -Path .',
      '```',
      '',
      '```diff',
      '+ added line',
      '- removed line',
      '```',
      '',
      '```unknownlang',
      'const notHighlighted = 123',
      '```',
      '',
      '```',
      'plain unlabeled line',
      '```',
    ].join('\n')

    const html = renderToStaticMarkup(React.createElement(MarkdownMessage, { content: md }))
    expect(html).toContain('hljs-keyword')
    expect(html).toContain('hljs-string')
    expect(html).toContain('hljs-addition')
    expect(html).toContain('hljs-deletion')
    expect(html).toContain('aria-label="复制代码"')
    expect(html).toContain('aria-label="切换自动换行"')
    expect(html).toContain('const notHighlighted = 123')
    expect(html).toContain('plain unlabeled line')
    // Unlabeled/unknown fences must not receive inline chip border classes
    const unlabeledMatch = html.match(/<code[^>]*>plain unlabeled line<\/code>/)
    expect(unlabeledMatch).not.toBeNull()
    expect(unlabeledMatch?.[0]).not.toContain('px-1 py-0.5')
    expect(unlabeledMatch?.[0]).not.toContain('hljs-')
  })

  it('renders allowlisted safe HTML and strictly neutralizes XSS vectors and preserves prose angle brackets', async () => {
    const {
      MarkdownMessage,
      isSafeMarkdownLinkUrl,
      isSafeMarkdownImageUrl,
      safeMarkdownUrlTransform,
    } = await loadMarkdownModule()

    expect(isSafeMarkdownLinkUrl('https://example.com')).toBe(true)
    expect(isSafeMarkdownLinkUrl('mailto:a@b.com')).toBe(true)
    expect(isSafeMarkdownLinkUrl('#fn-1')).toBe(true)
    expect(isSafeMarkdownLinkUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeMarkdownLinkUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeMarkdownLinkUrl('//evil.test')).toBe(false)

    expect(isSafeMarkdownImageUrl('https://example.com/a.png')).toBe(true)
    expect(isSafeMarkdownImageUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
    expect(isSafeMarkdownImageUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false)
    expect(isSafeMarkdownImageUrl('javascript:alert(1)')).toBe(false)
    expect(safeMarkdownUrlTransform('data:image/svg+xml;base64,PHN2Zz4=', 'src')).toBe('')
    expect(safeMarkdownUrlTransform('javascript:alert(1)', 'href')).toBe('')

    const md = [
      'Press <kbd>Ctrl</kbd>, water is H<sub>2</sub>O, power x<sup>2</sup>, highlight <mark>hi</mark>, line<br>break.',
      '',
      '<details><summary>More</summary>',
      '',
      '**Inner**',
      '',
      '</details>',
      '',
      'Use <MyComponent> here.',
      '',
      '<script>alert(1)</script>',
      '',
      '<img src=x onerror=alert(1)>',
      '',
      '<iframe src="https://evil.test"></iframe>',
      '',
      '[bad](javascript:alert(1)) ![bad](javascript:alert(1)) ![](javascript:alert(1)) ![svg](data:image/svg+xml;base64,PHN2Zz4=)',
      '',
      '![ok](https://example.com/pic.png) ![data](data:image/png;base64,iVBORw0KGgo=)',
    ].join('\n')

    const html = renderToStaticMarkup(React.createElement(MarkdownMessage, { content: md }))
    expect(html).toContain('<kbd')
    expect(html).toContain('<sub')
    expect(html).toContain('<sup')
    expect(html).toContain('<mark')
    expect(html).toMatch(/line<br\s*\/>\s*break/)
    expect(html).toContain('<details')
    expect(html).toContain('<summary')
    expect(html).toContain('<strong class="font-semibold">Inner</strong>')

    expect(html).toContain('&lt;MyComponent&gt;')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toMatch(/<[^>]*\bonerror\s*=/i)
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('<iframe')
    expect(html).not.toContain('href="javascript:')
    expect(html).not.toContain('src="javascript:')
    expect(html).not.toContain('data:image/svg+xml')
    expect(html).toContain('图片链接已拦截')

    expect(html).toContain('src="https://example.com/pic.png"')
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="')
    expect(html).toContain('referrerPolicy="no-referrer"')
    expect(html).toContain('loading="lazy"')
  })

  it('renders Markdown on user bubbles, pending user bubbles, expanded thoughts, summary checkpoints, and checks CSS/CSP', async () => {
    const { ConversationStream } = await loadConversationStreamModule()

    const messages: AgentSessionMessage[] = [
      { id: 'sum-1', role: 'system', kind: 'summary', content: '**Summary** with `code`', createdAt: 10 },
      { id: 'u-1', role: 'user', content: 'Check **bold** and `inline`', createdAt: 20 },
      {
        id: 'a-1',
        role: 'assistant',
        content: '',
        createdAt: 30,
        blocks: [
          { kind: 'thought', id: 'th-1', text: 'Thought **important** `fn()`' },
          { kind: 'text', id: 'tx-1', text: 'Final **reply**' },
        ],
      },
    ]

    const html = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages,
        draft: null,
        pendingUserMessage: { id: 'p-1', content: 'Pending *italic* msg', createdAt: 40 },
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        initialExpandedIds: ['th-1'],
      })
    )

    expect(html).toContain('desk-user-bubble')
    expect(html).toContain('desk-md-user')
    expect(html).toContain('<strong class="font-semibold">bold</strong>')
    expect(html).toContain('<em class="italic">italic</em>')
    expect(html).toContain('data-thought-content="true"')
    expect(html).toContain('<strong class="font-semibold">important</strong>')
    expect(html).toContain('desk-md-compact')
    expect(html).toContain('<strong class="font-semibold">reply</strong>')

    const css = await fsp.readFile(
      path.resolve(process.cwd(), 'packages/client-shell/src/styles.css'),
      'utf8'
    )
    expect(css).toContain('.desk-md')
    expect(css).toContain('.hljs-keyword')
    expect(css).toContain(":root[data-desk-theme='glass-dark'] .desk-md .hljs-keyword")
    expect(css).toContain('.katex-display')

    const indexHtml = await fsp.readFile(
      path.resolve(process.cwd(), 'packages/client-shell/index.html'),
      'utf8'
    )
    expect(indexHtml).toContain("font-src 'self' data:")
    expect(indexHtml).toContain("img-src 'self' data: blob: sa-preview: https: http:")
    expect(indexHtml).toContain("media-src 'self' data: blob: sa-preview:")
  })
})
