import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  AcpRuntimeAdapter,
  parseElicitationFields,
} from '../packages/builtin-plugins/src/plugin-agent/acp-runtime'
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
  QUESTION_OTHER_OPTION_VALUE: string
  getQuestionOtherTextDraftKey: (fieldKey: string) => string
  buildDefaultQuestionValues: (
    question: Pick<AgentQuestionRequest, 'fields'>
  ) => Record<string, string | number | boolean>
  getQuestionFieldTabLabel: (field: AgentQuestionField, index: number) => string
  isQuestionFieldAnswered: (
    field: AgentQuestionField,
    value: string | number | boolean | undefined,
    allValues?: Record<string, string | number | boolean>
  ) => boolean
  findMissingOtherFieldIndex: (
    fields: readonly AgentQuestionField[],
    values: Record<string, string | number | boolean>
  ) => number
  normalizeQuestionValuesForSubmit: (
    fields: readonly AgentQuestionField[],
    values: Record<string, string | number | boolean>
  ) => Record<string, string | number | boolean>
}

type MobileCardsModule = {
  QuestionCard: React.FC<{
    question: AgentQuestionRequest
    onRespond: (questionId: string, response: AgentQuestionResponse) => Promise<void>
    draftValues?: Record<string, string | number | boolean>
    onChangeDraft?: (key: string, value: string | number | boolean) => void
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

  it('handles integrated Other helpers (defaults, answered check, missing index, idempotent normalization)', async () => {
    const {
      QUESTION_OTHER_OPTION_VALUE,
      getQuestionOtherTextDraftKey,
      buildDefaultQuestionValues,
      isQuestionFieldAnswered,
      findMissingOtherFieldIndex,
      normalizeQuestionValuesForSubmit,
    } = await loadDesktopPanel()

    const q = makeQuestion({
      questionId: 'q-other-helpers',
      fields: [
        {
          key: 'theme',
          label: '主题',
          type: 'select',
          options: [
            { value: 'light', label: '浅色' },
            { value: 'dark', label: '深色' },
          ],
          allowOther: true,
          otherKey: 'theme_other',
        },
        {
          key: 'accent',
          label: '强调色',
          type: 'select',
          options: [
            { value: 'blue', label: '蓝色' },
            { value: 'green', label: '绿色' },
          ],
          allowOther: true,
          otherKey: 'accent_other',
          otherOptionValue: 'other',
        },
        {
          key: 'env',
          label: '环境',
          type: 'select',
          options: [{ value: 'dev', label: 'dev' }],
          allowOther: true,
          defaultValue: 'canary-eu',
        },
      ],
    })

    const defaults = buildDefaultQuestionValues(q)
    expect(defaults).toEqual({
      theme: 'light',
      accent: 'blue',
      env: QUESTION_OTHER_OPTION_VALUE,
      [getQuestionOtherTextDraftKey('env')]: 'canary-eu',
    })

    // 未填写自定义文本时视为未回答，且 findMissingOtherFieldIndex 指向该题
    const missingThemeDraft: Record<string, string | number | boolean> = {
      ...defaults,
      theme: QUESTION_OTHER_OPTION_VALUE,
      [getQuestionOtherTextDraftKey('theme')]: '   ',
    }
    expect(
      isQuestionFieldAnswered(q.fields[0], missingThemeDraft.theme, missingThemeDraft)
    ).toBe(false)
    expect(findMissingOtherFieldIndex(q.fields, missingThemeDraft)).toBe(0)

    // 填写后视为已回答
    const filledDraft: Record<string, string | number | boolean> = {
      ...defaults,
      theme: QUESTION_OTHER_OPTION_VALUE,
      [getQuestionOtherTextDraftKey('theme')]: '  扁平极简  ',
      accent: QUESTION_OTHER_OPTION_VALUE,
      [getQuestionOtherTextDraftKey('accent')]: '琥珀橙',
    }
    expect(isQuestionFieldAnswered(q.fields[0], filledDraft.theme, filledDraft)).toBe(true)
    expect(findMissingOtherFieldIndex(q.fields, filledDraft)).toBe(-1)

    // 归一化输出与二次归一化幂等性
    const once = normalizeQuestionValuesForSubmit(q.fields, {
      ...filledDraft,
      theme_other: '旧草稿',
      accent_other: '旧强调色',
    })
    expect(once).toEqual({
      theme_other: '扁平极简',
      accent: 'other',
      accent_other: '琥珀橙',
      env: 'canary-eu',
    })
    const twice = normalizeQuestionValuesForSubmit(q.fields, once)
    expect(twice).toEqual(once)

    // 选中预设选项时清除残留的 otherKey
    const presetSelected = normalizeQuestionValuesForSubmit(q.fields, {
      ...defaults,
      theme: 'dark',
      theme_other: '不应发送',
      accent: 'blue',
      accent_other: '也不应发送',
    })
    expect(presetSelected).toEqual({
      theme: 'dark',
      accent: 'blue',
      env: 'canary-eu',
    })

    // 无选项但 allowOther 为真时默认选中 Other 且草稿为空字符串
    const emptyOptDefaults = buildDefaultQuestionValues({
      fields: [{ key: 'free', label: '自由输入', type: 'select', options: [], allowOther: true }],
    })
    expect(emptyOptDefaults).toEqual({
      free: QUESTION_OTHER_OPTION_VALUE,
      [getQuestionOtherTextDraftKey('free')]: '',
    })
  })

  it('renders Other as a radio option on desktop and mobile with sibling input only when selected', async () => {
    const {
      AgentQuestionPanel,
      QUESTION_OTHER_OPTION_VALUE,
      getQuestionOtherTextDraftKey,
    } = await loadDesktopPanel()
    const { QuestionCard } = await loadMobileCards()

    const q = makeQuestion({
      questionId: 'q-other-ui',
      message: '请选择风格',
      fields: [
        {
          key: 'neumorph',
          header: '新拟物去留',
          label: '新拟物主题怎么处理？',
          type: 'select',
          options: [
            { value: 'remove', label: '彻底移除（推荐）' },
            { value: 'keep', label: '保留为可选预设' },
          ],
          allowOther: true,
          otherKey: 'neumorph_other',
          otherPlaceholder: '描述你的处理方案',
        },
        {
          key: 'accent',
          header: '强调色',
          label: '选择强调色',
          type: 'select',
          options: [{ value: 'blue', label: '蓝色' }],
          allowOther: true,
          otherKey: 'accent_other',
        },
      ],
    })

    // 桌面端：未选中 Other 时不渲染输入框，渲染「其他」单选按钮
    const unselectedDesktop = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [q],
        drafts: {},
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(unselectedDesktop).toContain('data-question-other-option="true"')
    expect(unselectedDesktop).toContain(`data-question-option-value="${QUESTION_OTHER_OPTION_VALUE}"`)
    expect(unselectedDesktop).toContain('描述你的处理方案')
    expect(unselectedDesktop).not.toContain('data-question-other-input=')
    // 只有 2 个问题页签，不再出现 (other) 独立页签
    expect(unselectedDesktop).toContain('1 / 2')
    expect(unselectedDesktop).not.toContain('(other)')

    // 桌面端：选中 Other 但文本为空时渲染输入框（在 <button> 之外），且当前页签不显示完成勾号
    const selectedEmptyDesktop = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [q],
        drafts: {
          'q-other-ui': {
            neumorph: QUESTION_OTHER_OPTION_VALUE,
            [getQuestionOtherTextDraftKey('neumorph')]: '   ',
            accent: 'blue',
          },
        },
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(selectedEmptyDesktop).toContain('data-question-other-input="neumorph"')
    expect(selectedEmptyDesktop).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?<input\b/)
    const tab1Empty = selectedEmptyDesktop.match(
      /data-question-field-tab="neumorph"[\s\S]*?<\/button>/
    )?.[0]
    const tab2Filled = selectedEmptyDesktop.match(
      /data-question-field-tab="accent"[\s\S]*?<\/button>/
    )?.[0]
    expect(tab1Empty).toBeTruthy()
    expect(tab1Empty).not.toContain('lucide-check')
    expect(tab2Filled).toContain('lucide-check')

    // 桌面端：选中 Other 且填写文本后当前页签显示完成勾号
    const selectedFilledDesktop = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [q],
        drafts: {
          'q-other-ui': {
            neumorph: QUESTION_OTHER_OPTION_VALUE,
            [getQuestionOtherTextDraftKey('neumorph')]: '仅在深色模式下移除',
            accent: 'blue',
          },
        },
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(selectedFilledDesktop).toContain('仅在深色模式下移除')
    const tab1Filled = selectedFilledDesktop.match(
      /data-question-field-tab="neumorph"[\s\S]*?<\/button>/
    )?.[0]
    expect(tab1Filled).toContain('lucide-check')

    // 移动端：未选中与选中 Other
    const unselectedMobile = renderToStaticMarkup(
      React.createElement(QuestionCard, {
        question: q,
        onRespond: async () => undefined,
      })
    )
    expect(unselectedMobile).toContain('data-question-other-option="true"')
    expect(unselectedMobile).not.toContain('data-question-other-input=')
    expect(unselectedMobile).toContain('1 / 2')

    const selectedMobile = renderToStaticMarkup(
      React.createElement(QuestionCard, {
        question: q,
        draftValues: {
          neumorph: QUESTION_OTHER_OPTION_VALUE,
          [getQuestionOtherTextDraftKey('neumorph')]: '移动端自定义方案',
        },
        onRespond: async () => undefined,
      })
    )
    expect(selectedMobile).toContain('data-question-other-input="neumorph"')
    expect(selectedMobile).toContain('移动端自定义方案')
    expect(selectedMobile).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?<input\b/)
  })

  it('merges companion (other) fields in parseElicitationFields across common schema patterns', () => {
    // 1. 截图场景：3 道选择题 + 3 个 (other) 文本字段合并为 3 个字段
    const screenshotFields = parseElicitationFields({
      sessionId: 's1',
      mode: 'form',
      message: '请确认',
      requestedSchema: {
        type: 'object',
        required: ['q1', 'q2', 'q3'],
        properties: {
          q1: {
            type: 'string',
            title: '新拟物去留',
            oneOf: [
              { const: 'remove', title: '彻底移除（推荐）' },
              { const: 'keep', title: '保留为可选预设' },
            ],
          },
          q1_other: {
            type: 'string',
            title: '新拟物去留 (other)',
            description: '填写其他处理方式',
          },
          q2: {
            type: 'string',
            title: '强调色',
            enum: ['blue', 'green'],
          },
          q2Other: {
            type: 'string',
            title: '强调色 (other)',
          },
          q3: {
            type: 'string',
            title: '交付范围',
            enum: ['mvp', 'full'],
          },
          q3_custom: {
            type: 'string',
            title: '交付范围 (other)',
          },
        },
      },
    } as never)

    expect(screenshotFields).toHaveLength(3)
    expect(screenshotFields[0]).toMatchObject({
      key: 'q1',
      allowOther: true,
      otherKey: 'q1_other',
      otherPlaceholder: '填写其他处理方式',
    })
    expect(screenshotFields[1]).toMatchObject({
      key: 'q2',
      allowOther: true,
      otherKey: 'q2Other',
    })
    expect(screenshotFields[2]).toMatchObject({
      key: 'q3',
      allowOther: true,
      otherKey: 'q3_custom',
    })

    // 2. 多种键名变体、非相邻顺序、中文后缀与索引配对
    const variantFields = parseElicitationFields({
      sessionId: 's2',
      mode: 'form',
      message: '变体测试',
      requestedSchema: {
        type: 'object',
        properties: {
          alpha: { type: 'string', title: '方案A', enum: ['a1', 'a2'] },
          q1: { type: 'string', title: '方案B', enum: ['b1', 'b2'] },
          beta: { type: 'string', title: '主题', enum: ['flat', 'classic'] },
          gamma: { type: 'string', title: '语言', enum: ['ts', 'js'] },
          alpha__other: { type: 'string', title: '补充' },
          other_1: { type: 'string', title: '其他1' },
          beta_extra: { type: 'string', title: '主题（其他）' },
          'gamma-custom': { type: 'string', title: '自定义语言' },
        },
      },
    } as never)

    expect(variantFields).toHaveLength(4)
    expect(variantFields.find((f) => f.key === 'alpha')).toMatchObject({
      allowOther: true,
      otherKey: 'alpha__other',
    })
    expect(variantFields.find((f) => f.key === 'q1')).toMatchObject({
      allowOther: true,
      otherKey: 'other_1',
    })
    expect(variantFields.find((f) => f.key === 'beta')).toMatchObject({
      allowOther: true,
      otherKey: 'beta_extra',
    })
    expect(variantFields.find((f) => f.key === 'gamma')).toMatchObject({
      allowOther: true,
      otherKey: 'gamma-custom',
    })

    // 3. 单道选择题 + 紧邻通用 other 字段
    const singleGeneric = parseElicitationFields({
      sessionId: 's3',
      mode: 'form',
      message: '单项',
      requestedSchema: {
        type: 'object',
        properties: {
          color: { type: 'string', title: '颜色', enum: ['red', 'blue'] },
          other: { type: 'string', title: '其他', description: '输入颜色名' },
        },
      },
    } as never)
    expect(singleGeneric).toHaveLength(1)
    expect(singleGeneric[0]).toMatchObject({
      key: 'color',
      allowOther: true,
      otherKey: 'other',
      otherPlaceholder: '输入颜色名',
    })

    // 4. 枚举内显式含 "other" 选项 + 配套 otherKey 时折叠且不重复
    const foldedOther = parseElicitationFields({
      sessionId: 's4',
      mode: 'form',
      message: '折叠',
      requestedSchema: {
        type: 'object',
        properties: {
          framework: {
            type: 'string',
            title: '框架',
            oneOf: [
              { const: 'react', title: 'React' },
              { const: 'other', title: '其他框架', description: '手写框架名' },
            ],
          },
          framework_other: { type: 'string', title: '框架 (other)' },
        },
      },
    } as never)
    expect(foldedOther).toHaveLength(1)
    expect(foldedOther[0].options).toEqual([{ value: 'react', label: 'React' }])
    expect(foldedOther[0]).toMatchObject({
      allowOther: true,
      otherKey: 'framework_other',
      otherOptionValue: 'other',
      otherLabel: '其他框架',
      otherPlaceholder: '手写框架名',
    })

    // 5. 反向用例：required 的 *_other 字符串字段与无关字符串字段不合并
    const negativeFields = parseElicitationFields({
      sessionId: 's5',
      mode: 'form',
      message: '不合并',
      requestedSchema: {
        type: 'object',
        required: ['pick_other'],
        properties: {
          pick: { type: 'string', title: '选择', enum: ['a', 'b'] },
          pick_other: { type: 'string', title: '选择 (other)' },
          note: { type: 'string', title: '备注' },
        },
      },
    } as never)
    expect(negativeFields).toHaveLength(3)
    expect(negativeFields[0].allowOther).toBeUndefined()
  })

  it('normalizes ACP elicitation response content and strips stale/internal keys', async () => {
    const { QUESTION_OTHER_OPTION_VALUE, getQuestionOtherTextDraftKey } = await loadDesktopPanel()
    let elicitationAnswer: unknown = null
    let capturedFields: AgentQuestionField[] = []

    const adapter = new AcpRuntimeAdapter({
      id: 'acp-other-test',
      config: { enabled: true, protocol: 'acp', label: 'ACP', command: 'mock-acp' },
      questionBridge: async (req) => {
        capturedFields = req.fields
        return {
          action: 'accept',
          content: {
            q0: 'opt1',
            q0_other: '旧文本',
            q1: QUESTION_OTHER_OPTION_VALUE,
            [getQuestionOtherTextDraftKey('q1')]: '  自定义方案  ',
          },
        }
      },
      connectionFactory: async (_id, _cfg, handlers) => ({
        pid: 8888,
        async request<T = unknown>(method: string): Promise<T> {
          if (method === 'initialize') return { protocolVersion: 1 } as T
          if (method === 'session/new') return { sessionId: 'acp-s-other' } as T
          if (method === 'session/prompt') {
            elicitationAnswer = await handlers.onElicitationRequest?.({
              sessionId: 'acp-s-other',
              mode: 'form',
              message: '请回答两题',
              requestedSchema: {
                type: 'object',
                properties: {
                  q0: { type: 'string', title: '题1', enum: ['opt1', 'opt2'] },
                  q0_other: { type: 'string', title: '题1 (other)' },
                  q1: { type: 'string', title: '题2', enum: ['a', 'b'] },
                  q1_other: { type: 'string', title: '题2 (other)' },
                },
              },
            } as never)
            return { stopReason: 'end_turn' } as T
          }
          return {} as T
        },
        async notify() {},
        close() {},
      }),
    })

    try {
      await adapter.sendTurn(
        {
          sessionId: 'ses-acp-other',
          runId: 'run-acp-other',
          prompt: '开始',
        },
        () => undefined,
        new AbortController().signal
      )
      expect(capturedFields).toHaveLength(2)
      expect(capturedFields[0]).toMatchObject({ key: 'q0', allowOther: true, otherKey: 'q0_other' })
      expect(capturedFields[1]).toMatchObject({ key: 'q1', allowOther: true, otherKey: 'q1_other' })
      expect(elicitationAnswer).toEqual({
        action: 'accept',
        content: {
          q0: 'opt1',
          q1_other: '自定义方案',
        },
      })
    } finally {
      adapter.dispose()
    }
  })

  it('supports Codex requestUserInput isOther flag and maps custom answer text', async () => {
    const { QUESTION_OTHER_OPTION_VALUE, getQuestionOtherTextDraftKey } = await loadDesktopPanel()
    let capturedFields: AgentQuestionField[] = []
    let capturedAnswer: unknown = null

    const adapter = new CodexRuntimeAdapter({
      id: 'codex-other-test',
      config: { enabled: true, protocol: 'acp', label: 'Codex', command: 'mock-codex' },
      questionBridge: async (req) => {
        capturedFields = req.fields
        return {
          action: 'accept',
          content: {
            q_env: QUESTION_OTHER_OPTION_VALUE,
            [getQuestionOtherTextDraftKey('q_env')]: '  canary-eu  ',
          },
        }
      },
      connectionFactory: async (_id, _cfg, handlers) => ({
        pid: 7777,
        async request<T = unknown>(method: string): Promise<T> {
          if (method === 'initialize') return { userAgent: 'codex-mock' } as T
          if (method === 'model/list') return { data: [] } as T
          if (method === 'thread/start') return { thread: { id: 'thr-other-1' } } as T
          if (method === 'turn/start') {
            queueMicrotask(() => {
              void (async () => {
                capturedAnswer = await handlers.onRequest(
                  'item/tool/requestUserInput',
                  {
                    threadId: 'thr-other-1',
                    questions: [
                      {
                        id: 'q_env',
                        header: '环境',
                        question: '部署到哪个环境？',
                        isOther: true,
                        options: [
                          { label: 'staging', description: '预发布验证' },
                          { label: 'prod', description: '线上正式环境' },
                        ],
                      },
                    ],
                  },
                  1
                )
                handlers.onNotification('turn/completed', {
                  threadId: 'thr-other-1',
                  turn: { id: 'turn-other-1', status: 'completed' },
                })
              })()
            })
            return { turn: { id: 'turn-other-1' } } as T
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
          sessionId: 'ses-codex-other',
          runId: 'run-codex-other',
          prompt: '部署',
        },
        () => undefined,
        new AbortController().signal
      )
      expect(capturedFields).toHaveLength(1)
      expect(capturedFields[0].allowOther).toBe(true)
      expect(capturedAnswer).toEqual({
        answers: {
          q_env: { answers: ['canary-eu'] },
        },
      })
    } finally {
      adapter.dispose()
    }
  })
})
