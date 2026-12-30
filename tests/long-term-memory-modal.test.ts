import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  MAX_MEMORY_LINES,
  MAX_MEMORY_LINE_CHARS,
  type AgentMemoryEntry,
  type SupportedLocale,
} from '@superagent/shared'

type LongTermMemoryModalModule = {
  LongTermMemoryModal: React.FC<{
    memories: readonly AgentMemoryEntry[]
    maxLines?: number
    maxLineChars?: number
    saving?: boolean
    error?: string | null
    onCopyText?: (text: string) => Promise<void> | void
    onSave: (lines: Array<{ text: string }>) => Promise<void> | void
    onClose: () => void
  }>
  formatMemoriesToFullText: (
    memories: readonly Pick<AgentMemoryEntry, 'text'>[]
  ) => string
  parseFullTextToMemoryLines: (
    rawText: string,
    maxLineChars?: number
  ) => {
    lines: string[]
    rawNonEmptyCount: number
    duplicateCount: number
    overCharLimitLines: number[]
  }
}

type I18nModule = {
  I18nProvider: React.FC<{ locale: SupportedLocale; children?: React.ReactNode }>
}

async function loadModalModule(): Promise<LongTermMemoryModalModule> {
  const modPath: string = '../packages/builtin-plugins/src/plugin-agent/LongTermMemoryModal'
  return (await import(modPath)) as LongTermMemoryModalModule
}

async function loadI18nModule(): Promise<I18nModule> {
  const modPath: string = '../packages/builtin-plugins/src/i18n'
  return (await import(modPath)) as I18nModule
}

function makeEntry(id: string, text: string, updatedAt = 1700000000000): AgentMemoryEntry {
  return {
    id,
    text,
    tags: [],
    createdAt: updatedAt,
    updatedAt,
  }
}

describe('LongTermMemoryModal helpers and rendering', () => {
  it('round-trips full memory lines, strips bullets, deduplicates, and flags over-length lines', async () => {
    const { formatMemoriesToFullText, parseFullTextToMemoryLines } = await loadModalModule()
    const longText = `用户偏好说明：${'甲'.repeat(160)}`
    const entries = [
      makeEntry('m1', longText),
      makeEntry('m2', '副屏默认打开浏览器\n并保持右侧停靠'),
    ]

    const formatted = formatMemoriesToFullText(entries)
    expect(formatted).toBe(`${longText}\n副屏默认打开浏览器 并保持右侧停靠`)

    const roundTrip = parseFullTextToMemoryLines(formatted)
    expect(roundTrip).toEqual({
      lines: [longText, '副屏默认打开浏览器 并保持右侧停靠'],
      rawNonEmptyCount: 2,
      duplicateCount: 0,
      overCharLimitLines: [],
    })

    const overLine = 'x'.repeat(MAX_MEMORY_LINE_CHARS + 12)
    const parsed = parseFullTextToMemoryLines(
      [
        '',
        '- 使用 TypeScript',
        '2. 使用 typescript',
        '   ',
        `• ${overLine}`,
      ].join('\n')
    )
    expect(parsed.rawNonEmptyCount).toBe(3)
    expect(parsed.duplicateCount).toBe(1)
    expect(parsed.overCharLimitLines).toEqual([5])
    expect(parsed.lines).toHaveLength(2)
    expect(parsed.lines[0]).toBe('使用 TypeScript')
    expect(parsed.lines[1].length).toBe(MAX_MEMORY_LINE_CHARS)

    expect(parseFullTextToMemoryLines('  \n\r\n  ')).toEqual({
      lines: [],
      rawNonEmptyCount: 0,
      duplicateCount: 0,
      overCharLimitLines: [],
    })
  })

  it('renders full untruncated text inside an accessible dialog in zh-CN and en-US', async () => {
    const { LongTermMemoryModal } = await loadModalModule()
    const { I18nProvider } = await loadI18nModule()
    const longEntry = makeEntry('m-long', `完整偏好记录：${'长文本内容'.repeat(30)}结尾标记`)
    const html = renderToStaticMarkup(
      React.createElement(LongTermMemoryModal, {
        memories: [longEntry, makeEntry('m-2', '默认开启严格模式')],
        onCopyText: () => undefined,
        onSave: () => undefined,
        onClose: () => undefined,
      })
    )
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toContain('data-memory-modal="open"')
    expect(html).toContain('data-memory-editor="true"')
    expect(html).toContain('透明长期记忆')
    expect(html).toContain(`2 / ${MAX_MEMORY_LINES} 行`)
    expect(html).toContain(longEntry.text)
    expect(html).toContain('结尾标记')
    expect(html).toContain('默认开启严格模式')
    expect(html).toContain('复制全文')

    const enHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'en-US' },
        React.createElement(LongTermMemoryModal, {
          memories: [],
          onSave: () => undefined,
          onClose: () => undefined,
        })
      )
    )
    expect(enHtml).toContain('Long-Term Memory')
    expect(enHtml).toContain(`0 / ${MAX_MEMORY_LINES} lines`)
    expect(enHtml).toContain('Save')
    expect(enHtml).toContain('Cancel')
  })

  it('renders over-limit warning and save error alerts', async () => {
    const { LongTermMemoryModal } = await loadModalModule()
    const many = Array.from({ length: MAX_MEMORY_LINES + 2 }, (_, i) =>
      makeEntry(`m-${i}`, `偏好条目 ${i + 1}`)
    )
    const html = renderToStaticMarkup(
      React.createElement(LongTermMemoryModal, {
        memories: many,
        error: '保存失败：磁盘只读',
        onSave: () => undefined,
        onClose: () => undefined,
      })
    )
    expect(html).toContain(`${MAX_MEMORY_LINES + 2} / ${MAX_MEMORY_LINES} 行`)
    expect(html).toContain('超出上限')
    expect(html).toContain('保存失败：磁盘只读')
    expect(html).toContain('role="alert"')
  })

  it('opens LongTermMemoryModal instead of the old right sidebar when AgentPanel receives initialTab: memory', async () => {
    const panelModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const { AgentPanel } = (await import(panelModPath)) as {
      AgentPanel: React.FC<{
        rpc: { invoke: () => Promise<unknown>; on: () => () => void }
        initialContext?: { initialTab?: 'memory' }
        onClose: () => void
      }>
    }
    const panelHtml = renderToStaticMarkup(
      React.createElement(AgentPanel, {
        rpc: {
          invoke: async () => undefined,
          on: () => () => undefined,
        },
        initialContext: { initialTab: 'memory' },
        onClose: () => undefined,
      })
    )
    expect(panelHtml).toContain('data-memory-modal="open"')
    expect(panelHtml).toContain('data-memory-editor="true"')
    expect(panelHtml).toContain('透明长期记忆')
    expect(panelHtml).not.toContain('w-[290px]')
  })
})
