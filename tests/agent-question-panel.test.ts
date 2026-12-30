import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CodexRuntimeAdapter } from '../packages/builtin-plugins/src/plugin-agent/codex-runtime'
import type { AgentQuestionField, AgentQuestionRequest, AgentQuestionResponse } from '@superagent/shared'

type QuestionPanelModule = {
  AgentQuestionPanel: React.FC<{
    questions: readonly AgentQuestionRequest[]
    drafts: Record<string, Record<string, string | number | boolean>>
    onChangeField: (questionId: string, key: string, value: string | number | boolean) => void
    onRespond: (
      questionId: string,
      action: AgentQuestionResponse['action'],
      content?: Record<string, string | number | boolean>
    ) => Promise<void> | void
  }>
  buildDefaultQuestionValues: (
    question: Pick<AgentQuestionRequest, 'fields'>
  ) => Record<string, string | number | boolean>
  getQuestionFieldTabLabel: (field: AgentQuestionField, index: number) => string
  isQuestionFieldAnswered: (
    field: AgentQuestionField,
    value: string | number | boolean | undefined
  ) => boolean
  normalizeQuestionValuesForSubmit: (
    fields: readonly AgentQuestionField[],
    values: Record<string, string | number | boolean>
  ) => Record<string, string | number | boolean>
}

type MobileCardsModule = {
  QuestionCard: React.FC<{
    question: AgentQuestionRequest
    onRespond: (questionId: string, response: AgentQuestionResponse) => Promise<void>
  }>
  QuestionTabsGroup: React.FC<{
    questions: readonly AgentQuestionRequest[]
    onRespond: (questionId: string, response: AgentQuestionResponse) => Promise<void>
  }>
}

async function loadDesktopPanel(): Promise<QuestionPanelModule> {
  const modPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentQuestionPanel'
  return (await import(modPath)) as QuestionPanelModule
}

async function loadMobileCards(): Promise<MobileCardsModule> {
  const modPath: string = '../packages/mobile-app/src/components/ApprovalQuestionCards'
  return (await import(modPath)) as MobileCardsModule
}

function makeQuestion(
  overrides: Partial<AgentQuestionRequest> & { questionId: string }
): AgentQuestionRequest {
  return {
    sessionId: 'ses-q',
    runId: 'run-q',
    runtimeId: 'codex',
    message: '请选择配置',
    mode: 'form',
    fields: [],
    createdAt: 1000,
    ...overrides,
  }
}

describe('Agent interactive questions: option buttons & multi-question tabs', () => {
  it('computes default values, truncated tab labels, and answered state correctly', async () => {
    const {
      buildDefaultQuestionValues,
      getQuestionFieldTabLabel,
      isQuestionFieldAnswered,
      normalizeQuestionValuesForSubmit,
    } = await loadDesktopPanel()
    const q = makeQuestion({
      questionId: 'q-helpers',
      fields: [
        {
          key: 'env',
          header: '环境选择',
          label: '请选择目标部署环境',
          type: 'select',
          options: [
            { value: 'dev', label: '开发环境', description: '本地测试' },
            { value: 'prod', label: '生产环境' },
          ],
        },
        {
          key: 'long_no_header',
          label: '这是一个非常长且没有短标题的问题标签用于验证截断逻辑',
          type: 'string',
        },
        { key: 'confirm', label: '是否继续', type: 'boolean', defaultValue: true },
        { key: 'retries', label: '重试次数', type: 'number' },
      ],
    })

    const defaults = buildDefaultQuestionValues(q)
    expect(defaults).toEqual({
      env: 'dev',
      long_no_header: '',
      confirm: true,
      retries: 0,
    })

    expect(getQuestionFieldTabLabel(q.fields[0], 0)).toBe('环境选择')
    expect(getQuestionFieldTabLabel(q.fields[1], 1)).toBe(
      `${q.fields[1].label.slice(0, 16)}…`
    )
    expect(isQuestionFieldAnswered(q.fields[0], 'dev')).toBe(true)
    expect(isQuestionFieldAnswered(q.fields[0], '')).toBe(false)
    expect(isQuestionFieldAnswered(q.fields[1], '   ')).toBe(false)
    expect(isQuestionFieldAnswered(q.fields[1], 'ok')).toBe(true)
    expect(isQuestionFieldAnswered(q.fields[2], false)).toBe(true)
    expect(isQuestionFieldAnswered(q.fields[3], 0)).toBe(true)
    expect(isQuestionFieldAnswered(q.fields[3], '')).toBe(false)
    expect(isQuestionFieldAnswered(q.fields[3], '-')).toBe(false)
    expect(isQuestionFieldAnswered(q.fields[3], '-12')).toBe(true)
    expect(isQuestionFieldAnswered(q.fields[3], Number.NaN)).toBe(false)
    expect(
      normalizeQuestionValuesForSubmit(q.fields, {
        ...defaults,
        retries: '',
      }).retries
    ).toBe(0)
    expect(
      normalizeQuestionValuesForSubmit(q.fields, {
        ...defaults,
        retries: '-15',
      }).retries
    ).toBe(-15)
  })

  it('renders desktop AgentQuestionPanel with radio options (no <select>), avoids duplicate message, and uses tabs for multiple fields/requests', async () => {
    const { AgentQuestionPanel } = await loadDesktopPanel()
    const singleSelect = makeQuestion({
      questionId: 'q-single',
      message: '请选择包管理器',
      fields: [
        {
          key: 'pm',
          label: '请选择包管理器',
          type: 'select',
          required: true,
          options: [
            { value: 'pnpm', label: 'pnpm', description: '推荐，共享依赖缓存' },
            { value: 'npm', label: 'npm', description: 'Node 内置包管理器' },
          ],
        },
      ],
    })

    const singleHtml = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [singleSelect],
        drafts: {},
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(singleHtml).not.toContain('<select')
    expect(singleHtml).not.toContain('<option')
    expect(singleHtml).not.toContain('data-question-field-tabs="true"')
    expect(singleHtml).not.toContain('data-question-request-tabs="true"')
    expect(singleHtml).toContain('role="radiogroup"')
    expect(singleHtml).toContain('role="radio"')
    expect(singleHtml).toContain('data-question-option-value="pnpm"')
    expect(singleHtml).toContain('data-question-option-value="npm"')
    expect(singleHtml).toContain('推荐，共享依赖缓存')
    // message 与唯一 field.label 相同时不重复渲染两遍
    expect(singleHtml.match(/请选择包管理器/g)).toHaveLength(2) // aria-label + field heading

    // 单请求多字段提问：页签切换，仅显示当前页签选项
    const multiField = makeQuestion({
      questionId: 'q-multi-field',
      message: 'Codex 需要你确认以下问题',
      fields: [
        {
          key: 'framework',
          header: '框架',
          label: '选择前端框架',
          type: 'select',
          options: [
            { value: 'react', label: 'React' },
            { value: 'vue', label: 'Vue' },
          ],
        },
        {
          key: 'useTs',
          header: 'TypeScript',
          label: '是否启用严格类型检查？',
          type: 'boolean',
        },
        {
          key: 'appName',
          header: '名称',
          label: '项目名称',
          type: 'string',
        },
      ],
    })
    const multiFieldHtml = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [multiField],
        drafts: {},
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(multiFieldHtml).not.toContain('<select')
    expect(multiFieldHtml).toContain('data-question-field-tabs="true"')
    expect(multiFieldHtml).toContain('data-question-field-tab="framework"')
    expect(multiFieldHtml).toContain('data-question-field-tab="useTs"')
    expect(multiFieldHtml).toContain('data-question-field-tab="appName"')
    expect(multiFieldHtml).toContain('1 / 3')
    expect(multiFieldHtml).toContain('上一题')
    expect(multiFieldHtml).toContain('下一题')
    expect(multiFieldHtml).toContain('data-question-option-value="react"')
    expect(multiFieldHtml).not.toContain('项目名称</div')

    // boolean 字段渲染为两个 radio 选项而非 checkbox
    const boolOnly = makeQuestion({
      questionId: 'q-bool',
      message: '确认执行',
      fields: [{ key: 'go', label: '是否立即发布？', type: 'boolean' }],
    })
    const boolHtml = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [boolOnly],
        drafts: {},
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(boolHtml).not.toContain('type="checkbox"')
    expect(boolHtml).toContain('data-question-option-value="true"')
    expect(boolHtml).toContain('data-question-option-value="false"')
    expect(boolHtml).toContain('>是<')
    expect(boolHtml).toContain('>否<')

    // string 与 number 字段仍渲染 <input>
    const inputOnly = makeQuestion({
      questionId: 'q-num',
      message: '端口设置',
      fields: [{ key: 'port', label: '端口号', type: 'number' }],
    })
    const inputHtml = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [inputOnly],
        drafts: {},
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(inputHtml).toContain('type="number"')

    // 多个并发提问请求：渲染请求级页签，仅显示激活请求的内容
    const secondReq = makeQuestion({
      questionId: 'q-req-2',
      message: '第二个独立提问请求',
      fields: [{ key: 'secret', label: '请输入独立令牌', type: 'string' }],
    })
    const multiReqHtml = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [singleSelect, secondReq],
        drafts: {},
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(multiReqHtml).toContain('data-question-request-tabs="true"')
    expect(multiReqHtml).toContain('data-question-request-tab="q-single"')
    expect(multiReqHtml).toContain('data-question-request-tab="q-req-2"')
    expect(multiReqHtml).toContain('data-question-option-value="pnpm"')
    expect(multiReqHtml).not.toContain('请输入独立令牌')
  })

  it('renders mobile QuestionCard and QuestionTabsGroup with radio options and tabs (no <select>)', async () => {
    const { QuestionCard, QuestionTabsGroup } = await loadMobileCards()
    const q1 = makeQuestion({
      questionId: 'mq-1',
      message: '移动端多题确认',
      fields: [
        {
          key: 'mode',
          header: '模式',
          label: '选择运行模式',
          type: 'select',
          options: [
            { value: 'fast', label: '快速', description: '跳过深度检查' },
            { value: 'safe', label: '安全', description: '完整校验' },
          ],
        },
        {
          key: 'flag',
          header: '开关',
          label: '是否保留日志',
          type: 'boolean',
        },
      ],
    })
    const q2 = makeQuestion({
      questionId: 'mq-2',
      message: '第二个移动端提问',
      fields: [{ key: 'note', label: '补充备注', type: 'string' }],
    })

    const cardHtml = renderToStaticMarkup(
      React.createElement(QuestionCard, {
        question: q1,
        onRespond: async () => undefined,
      })
    )
    expect(cardHtml).not.toContain('<select')
    expect(cardHtml).toContain('role="radiogroup"')
    expect(cardHtml).toContain('data-question-option-value="fast"')
    expect(cardHtml).toContain('跳过深度检查')
    expect(cardHtml).toContain('data-question-field-tabs="true"')
    expect(cardHtml).toContain('1 / 2')

    const groupHtml = renderToStaticMarkup(
      React.createElement(QuestionTabsGroup, {
        questions: [q1, q2],
        onRespond: async () => undefined,
      })
    )
    expect(groupHtml).not.toContain('<select')
    expect(groupHtml).toContain('data-question-request-tabs="true"')
    expect(groupHtml).toContain('data-question-request-tab="mq-1"')
    expect(groupHtml).toContain('data-question-request-tab="mq-2"')
    expect(groupHtml).toContain('data-question-option-value="safe"')
    expect(groupHtml).not.toContain('补充备注')
  })

  it('preserves Codex requestUserInput header and option descriptions and uses neutral multi-question message', async () => {
    let capturedQuestion:
      | {
          message: string
          fields: Array<{
            key: string
            header?: string
            label: string
            options?: Array<{ value: string; label: string; description?: string }>
          }>
        }
      | null = null
    let capturedAnswer: unknown = null

    const adapter = new CodexRuntimeAdapter({
      id: 'codex-q-test',
      config: { enabled: true, protocol: 'acp', label: 'Codex', command: 'mock-codex' },
      questionBridge: async (req) => {
        capturedQuestion = req
        return {
          action: 'accept',
          content: { q_env: 'staging', q_mode: 'full' },
        }
      },
      connectionFactory: async (_id, _cfg, handlers) => ({
        pid: 9999,
        async request<T = unknown>(method: string): Promise<T> {
          if (method === 'initialize') return { userAgent: 'codex-mock' } as T
          if (method === 'model/list') return { data: [] } as T
          if (method === 'thread/start') return { thread: { id: 'thr-q-1' } } as T
          if (method === 'turn/start') {
            queueMicrotask(() => {
              void (async () => {
                capturedAnswer = await handlers.onRequest(
                  'item/tool/requestUserInput',
                  {
                    threadId: 'thr-q-1',
                    questions: [
                      {
                        id: 'q_env',
                        header: '环境',
                        question: '部署到哪个环境？',
                        options: [
                          { label: 'staging', description: '预发布验证' },
                          { label: 'prod', description: '线上正式环境' },
                        ],
                      },
                      {
                        id: 'q_mode',
                        header: '策略',
                        question: '使用哪种发布策略？',
                        options: [{ label: 'full', description: '全量发布' }],
                      },
                    ],
                  },
                  1
                )
                handlers.onNotification('turn/completed', {
                  threadId: 'thr-q-1',
                  turn: { id: 'turn-q-1', status: 'completed' },
                })
              })()
            })
            return { turn: { id: 'turn-q-1' } } as T
          }
          return {} as T
        },
        notify: () => undefined,
        close: () => undefined,
      }),
    })

    try {
      await adapter.sendTurn(
        {
          sessionId: 'ses-codex-q',
          runId: 'run-codex-q',
          prompt: '开始部署',
        },
        () => undefined,
        new AbortController().signal
      )
      expect(capturedQuestion).not.toBeNull()
      expect(capturedQuestion!.message).toBe('Codex 需要你确认以下问题')
      expect(capturedQuestion!.fields).toHaveLength(2)
      expect(capturedQuestion!.fields[0].header).toBe('环境')
      expect(capturedQuestion!.fields[0].options).toEqual([
        { value: 'staging', label: 'staging', description: '预发布验证' },
        { value: 'prod', label: 'prod', description: '线上正式环境' },
      ])
      expect(capturedQuestion!.fields[1].header).toBe('策略')
      expect(capturedAnswer).toEqual({
        answers: {
          q_env: { answers: ['staging'] },
          q_mode: { answers: ['full'] },
        },
      })
    } finally {
      adapter.dispose()
    }
  })
})
