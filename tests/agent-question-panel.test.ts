import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  AcpRuntimeAdapter,
  parseElicitationFields,
} from '../packages/builtin-plugins/src/plugin-agent/acp-runtime'
import { CodexRuntimeAdapter } from '../packages/builtin-plugins/src/plugin-agent/codex-runtime'
import type {
  AgentQuestionField,
  AgentQuestionRequest,
  AgentQuestionResponse,
  AgentQuestionValue,
} from '@superagent/shared'

type QuestionPanelModule = {
  AgentQuestionPanel: React.FC<{
    questions: readonly AgentQuestionRequest[]
    drafts: Record<string, Record<string, AgentQuestionValue>>
    initialFieldIndex?: number
    onChangeField: (questionId: string, key: string, value: AgentQuestionValue) => void
    onRespond: (
      questionId: string,
      action: AgentQuestionResponse['action'],
      content?: Record<string, AgentQuestionValue>
    ) => Promise<void> | void
  }>
  QUESTION_OTHER_OPTION_VALUE: string
  getQuestionOtherTextDraftKey: (fieldKey: string) => string
  buildDefaultQuestionValues: (
    question: Pick<AgentQuestionRequest, 'fields'>
  ) => Record<string, AgentQuestionValue>
  getQuestionFieldTabLabel: (field: AgentQuestionField, index: number) => string
  isQuestionFieldAnswered: (
    field: AgentQuestionField,
    value: AgentQuestionValue | undefined,
    allValues?: Record<string, AgentQuestionValue>
  ) => boolean
  shouldAutoAdvanceQuestionField: (
    field: Pick<AgentQuestionField, 'type'>,
    value: AgentQuestionValue,
    activeFieldIndex: number,
    totalFields: number
  ) => boolean
  findMissingOtherFieldIndex: (
    fields: readonly AgentQuestionField[],
    values: Record<string, AgentQuestionValue>
  ) => number
  findInvalidMultiselectFieldIndex: (
    fields: readonly AgentQuestionField[],
    values: Record<string, AgentQuestionValue>
  ) => number
  normalizeQuestionValuesForSubmit: (
    fields: readonly AgentQuestionField[],
    values: Record<string, AgentQuestionValue>
  ) => Record<string, AgentQuestionValue>
}

type MobileCardsModule = {
  QuestionCard: React.FC<{
    question: AgentQuestionRequest
    onRespond: (questionId: string, response: AgentQuestionResponse) => Promise<void>
    draftValues?: Record<string, AgentQuestionValue>
    onChangeDraft?: (key: string, value: AgentQuestionValue) => void
    initialFieldIndex?: number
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
    const missingThemeDraft: Record<string, AgentQuestionValue> = {
      ...defaults,
      theme: QUESTION_OTHER_OPTION_VALUE,
      [getQuestionOtherTextDraftKey('theme')]: '   ',
    }
    expect(
      isQuestionFieldAnswered(q.fields[0], missingThemeDraft.theme, missingThemeDraft)
    ).toBe(false)
    expect(findMissingOtherFieldIndex(q.fields, missingThemeDraft)).toBe(0)

    // 填写后视为已回答
    const filledDraft: Record<string, AgentQuestionValue> = {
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

  it('parses OpenCode multiselect array schemas (anyOf/oneOf/enum/enumNames) and companion *_custom field', () => {
    // 1. 复现用户报告的 OpenCode 多选提问 payload（5 项 + *_custom）
    const opencodeFields = parseElicitationFields({
      sessionId: 's-oc-multi',
      mode: 'form',
      message: '下一步',
      requestedSchema: {
        type: 'object',
        required: [],
        properties: {
          next: {
            type: 'array',
            title: '接下来先做哪些？（可多选，我按你选的顺序推进）',
            items: {
              anyOf: [
                {
                  const: '分阶段提交（推荐）',
                  title: '分阶段提交（推荐）',
                  description:
                    '按 §5 拆成 Phase 1–5 五次提交，Phase 1（shared 预设 + v7 迁移）单独一次便于 review；提交前先跑完整 build（electron-vite + 移动端）复核。.trajectories 会话日志不混入',
                },
                {
                  const: '补沙箱动效/排版 token',
                  title: '补沙箱动效/排版 token',
                  description:
                    '在 shared 增补一份静态 token 常量（不在模板里写第二份副本），注入沙箱 :root；顺带给守护规则加一条断言，防回归',
                },
                {
                  const: '内联 boxShadow 归零',
                  title: '内联 boxShadow 归零',
                  description:
                    '抽 desk-focus-ring / desk-selection-ring 组件类，把剩余 8 处 token 引用收进类里，指标从 8 降到 0',
                },
                {
                  const: '更新 §18 文档状态',
                  title: '更新 §18 文档状态',
                  description:
                    '把头部「待实施」改为已实施，并补记本轮收尾改动（explorer.css、迁移备份、移动端 m-* 类）',
                },
                {
                  const: '视觉巡检 §6.2',
                  title: '视觉巡检 §6.2',
                  description:
                    '浅色 + 深色各跑一遍桌面 21 项 + 移动端 9 项界面清单；我起 dev 环境，你确认观感，或我先出一份静态核查报告',
                },
              ],
            },
          },
          next_custom: {
            type: 'string',
            title: '接下来先做哪些？（可多选，我按你选的顺序推进） (other)',
            description: 'Add your own answer',
          },
        },
      },
    } as never)

    expect(opencodeFields).toHaveLength(1)
    expect(opencodeFields[0].type).toBe('multiselect')
    expect(opencodeFields[0].options).toHaveLength(5)
    expect(opencodeFields[0].options?.[0]).toEqual({
      value: '分阶段提交（推荐）',
      label: '分阶段提交（推荐）',
      description:
        '按 §5 拆成 Phase 1–5 五次提交，Phase 1（shared 预设 + v7 迁移）单独一次便于 review；提交前先跑完整 build（electron-vite + 移动端）复核。.trajectories 会话日志不混入',
    })
    expect(opencodeFields[0]).toMatchObject({
      key: 'next',
      allowOther: true,
      otherKey: 'next_custom',
      otherPlaceholder: 'Add your own answer',
    })

    // 2. 其他数组 Schema 变体：items.enum / items.enumNames / items.oneOf / minItems / maxItems / default
    const variants = parseElicitationFields({
      sessionId: 's-multi-variants',
      mode: 'form',
      message: '多选变体',
      requestedSchema: {
        type: 'object',
        properties: {
          tags: {
            type: 'array',
            title: '标签',
            minItems: 1,
            maxItems: 2,
            default: ['ts'],
            items: {
              type: 'string',
              enum: ['ts', 'rust', 'go'],
              enumNames: ['TypeScript', 'Rust', 'Go'],
            },
          },
          modes: {
            type: 'array',
            title: '模式',
            items: {
              oneOf: [
                { const: 1, title: '快速' },
                { const: 2, title: '稳健' },
              ],
            },
          },
        },
      },
    } as never)

    expect(variants).toHaveLength(2)
    expect(variants[0]).toMatchObject({
      key: 'tags',
      type: 'multiselect',
      minItems: 1,
      maxItems: 2,
      defaultValue: ['ts'],
      options: [
        { value: 'ts', label: 'TypeScript' },
        { value: 'rust', label: 'Rust' },
        { value: 'go', label: 'Go' },
      ],
    })
    expect(variants[1]).toMatchObject({
      key: 'modes',
      type: 'multiselect',
      options: [
        { value: '1', label: '快速' },
        { value: '2', label: '稳健' },
      ],
    })
  })

  it('handles multiselect helpers (defaults, answered check, validation, normalization)', async () => {
    const {
      QUESTION_OTHER_OPTION_VALUE,
      getQuestionOtherTextDraftKey,
      buildDefaultQuestionValues,
      isQuestionFieldAnswered,
      findMissingOtherFieldIndex,
      findInvalidMultiselectFieldIndex,
      normalizeQuestionValuesForSubmit,
    } = await loadDesktopPanel()

    const q = makeQuestion({
      questionId: 'q-multi-helpers',
      fields: [
        {
          key: 'next',
          label: '下一步',
          type: 'multiselect',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
          allowOther: true,
          otherKey: 'next_custom',
        },
        {
          key: 'tags',
          label: '标签',
          type: 'multiselect',
          minItems: 2,
          options: [
            { value: 't1', label: 'T1' },
            { value: 't2', label: 'T2' },
            { value: 't3', label: 'T3' },
          ],
          allowOther: true,
          defaultValue: ['t1', 'custom-tag'],
        },
      ],
    })

    const defaults = buildDefaultQuestionValues(q)
    expect(defaults).toEqual({
      next: [],
      tags: ['t1', QUESTION_OTHER_OPTION_VALUE],
      [getQuestionOtherTextDraftKey('tags')]: 'custom-tag',
    })

    // 空多选未满足至少 1 项，且校验索引指向第 0 题
    expect(isQuestionFieldAnswered(q.fields[0], [], defaults)).toBe(false)
    expect(findInvalidMultiselectFieldIndex(q.fields, { next: [], tags: ['t1', 't2'] })).toBe(-1)
    expect(
      findInvalidMultiselectFieldIndex(
        [{ ...q.fields[0], required: true }, q.fields[1]],
        { next: [], tags: ['t1', 't2'] }
      )
    ).toBe(0)
    // minItems: 2 时仅选 1 项视为无效/未完成
    expect(isQuestionFieldAnswered(q.fields[1], ['t1'], {})).toBe(false)
    expect(findInvalidMultiselectFieldIndex(q.fields, { next: ['a'], tags: ['t1'] })).toBe(1)

    // 勾选 Other 但文本为空
    const missingOther: Record<string, AgentQuestionValue> = {
      next: ['a', QUESTION_OTHER_OPTION_VALUE],
      [getQuestionOtherTextDraftKey('next')]: '   ',
      tags: ['t1', 't2'],
    }
    expect(isQuestionFieldAnswered(q.fields[0], missingOther.next, missingOther)).toBe(false)
    expect(findMissingOtherFieldIndex(q.fields, missingOther)).toBe(0)

    // 预设 + Other（有 otherKey 与无 otherKey）并保留点击顺序
    expect(
      normalizeQuestionValuesForSubmit(q.fields, {
        next: ['b', 'a', QUESTION_OTHER_OPTION_VALUE],
        [getQuestionOtherTextDraftKey('next')]: '  自定义项  ',
        tags: ['t3', QUESTION_OTHER_OPTION_VALUE],
        [getQuestionOtherTextDraftKey('tags')]: '  新标签  ',
      })
    ).toEqual({
      next: ['b', 'a'],
      next_custom: '自定义项',
      tags: ['t3', '新标签'],
    })

    // 仅选 Other 且非 required + 有 otherKey：删除空数组字段，仅发送 otherKey（匹配 OpenCode SE()）
    expect(
      normalizeQuestionValuesForSubmit(q.fields, {
        next: [QUESTION_OTHER_OPTION_VALUE],
        [getQuestionOtherTextDraftKey('next')]: '仅自定义',
        next_custom: '旧值',
        tags: ['t1', 't2'],
      })
    ).toEqual({
      next_custom: '仅自定义',
      tags: ['t1', 't2'],
    })

    // 未勾选 Other 时清除残留 otherKey
    expect(
      normalizeQuestionValuesForSubmit(q.fields, {
        next: ['a'],
        next_custom: '不应发送',
        tags: ['t1', 't2'],
      })
    ).toEqual({
      next: ['a'],
      tags: ['t1', 't2'],
    })
  })

  it('renders multiselect checkboxes with descriptions and sibling Other input on desktop and mobile', async () => {
    const {
      AgentQuestionPanel,
      QUESTION_OTHER_OPTION_VALUE,
      getQuestionOtherTextDraftKey,
    } = await loadDesktopPanel()
    const { QuestionCard } = await loadMobileCards()

    const q = makeQuestion({
      questionId: 'q-multi-ui',
      message: '下一步',
      fields: [
        {
          key: 'next',
          header: '下一步',
          label: '接下来先做哪些？',
          type: 'multiselect',
          options: [
            { value: 'commit', label: '分阶段提交（推荐）', description: '拆成五次提交' },
            { value: 'docs', label: '更新 §18 文档状态', description: '改为已实施' },
          ],
          allowOther: true,
          otherKey: 'next_custom',
          otherPlaceholder: 'Add your own answer',
        },
      ],
    })

    // 桌面端：未选中任何项时不渲染普通文本输入框或 Other 输入框
    const desktopEmpty = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [q],
        drafts: {},
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(desktopEmpty).toContain('role="group"')
    expect(desktopEmpty).toContain('data-question-multiselect="true"')
    expect(desktopEmpty).toContain('role="checkbox"')
    expect(desktopEmpty).toContain('aria-checked="false"')
    expect(desktopEmpty).toContain('多选')
    expect(desktopEmpty).toContain('分阶段提交（推荐）')
    expect(desktopEmpty).toContain('拆成五次提交')
    expect(desktopEmpty).toContain('更新 §18 文档状态')
    expect(desktopEmpty).toContain('data-question-other-option="true"')
    expect(desktopEmpty).not.toContain('<input')

    // 桌面端：选中预设项 + Other 时渲染已选计数与位于 <button> 外的输入框
    const desktopSelected = renderToStaticMarkup(
      React.createElement(AgentQuestionPanel, {
        questions: [q],
        drafts: {
          'q-multi-ui': {
            next: ['commit', QUESTION_OTHER_OPTION_VALUE],
            [getQuestionOtherTextDraftKey('next')]: '补单测',
          },
        },
        onChangeField: () => undefined,
        onRespond: () => undefined,
      })
    )
    expect(desktopSelected).toContain('已选 2 项')
    expect(desktopSelected).toContain('data-question-other-input="next"')
    expect(desktopSelected).toContain('补单测')
    expect(desktopSelected).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?<input\b/)

    // 移动端：渲染 .m-option-check、checkbox 与独立 Other 输入框
    const mobileSelected = renderToStaticMarkup(
      React.createElement(QuestionCard, {
        question: q,
        draftValues: {
          next: ['docs', QUESTION_OTHER_OPTION_VALUE],
          [getQuestionOtherTextDraftKey('next')]: '移动端补充',
        },
        onRespond: async () => undefined,
      })
    )
    expect(mobileSelected).toContain('role="group"')
    expect(mobileSelected).toContain('data-question-multiselect="true"')
    expect(mobileSelected).toContain('role="checkbox"')
    expect(mobileSelected).toContain('m-option-check')
    expect(mobileSelected).toContain('已选 2 项')
    expect(mobileSelected).toContain('data-question-other-input="next"')
    expect(mobileSelected).toContain('移动端补充')
    expect(mobileSelected).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?<input\b/)
  })

  it('normalizes OpenCode-style ACP multiselect elicitation response end-to-end', async () => {
    const { QUESTION_OTHER_OPTION_VALUE, getQuestionOtherTextDraftKey } = await loadDesktopPanel()
    let elicitationAnswer: unknown = null
    let capturedFields: AgentQuestionField[] = []

    const adapter = new AcpRuntimeAdapter({
      id: 'acp-multi-test',
      config: { enabled: true, protocol: 'acp', label: 'OpenCode', command: 'mock-acp' },
      questionBridge: async (req) => {
        capturedFields = req.fields
        return {
          action: 'accept',
          content: {
            next: ['分阶段提交（推荐）', '更新 §18 文档状态', QUESTION_OTHER_OPTION_VALUE],
            [getQuestionOtherTextDraftKey('next')]: '  先补单测  ',
          },
        }
      },
      connectionFactory: async (_id, _cfg, handlers) => ({
        pid: 8899,
        async request<T = unknown>(method: string): Promise<T> {
          if (method === 'initialize') return { protocolVersion: 1 } as T
          if (method === 'session/new') return { sessionId: 'acp-s-multi' } as T
          if (method === 'session/prompt') {
            elicitationAnswer = await handlers.onElicitationRequest?.({
              sessionId: 'acp-s-multi',
              mode: 'form',
              message: '下一步',
              requestedSchema: {
                type: 'object',
                properties: {
                  next: {
                    type: 'array',
                    title: '接下来先做哪些？',
                    items: {
                      anyOf: [
                        { const: '分阶段提交（推荐）', title: '分阶段提交（推荐）' },
                        { const: '更新 §18 文档状态', title: '更新 §18 文档状态' },
                      ],
                    },
                  },
                  next_custom: {
                    type: 'string',
                    title: '接下来先做哪些？ (other)',
                    description: 'Add your own answer',
                  },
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
          sessionId: 'ses-acp-multi',
          runId: 'run-acp-multi',
          prompt: '继续',
        },
        () => undefined,
        new AbortController().signal
      )
      expect(capturedFields).toHaveLength(1)
      expect(capturedFields[0]).toMatchObject({
        key: 'next',
        type: 'multiselect',
        allowOther: true,
        otherKey: 'next_custom',
      })
      expect(elicitationAnswer).toEqual({
        action: 'accept',
        content: {
          next: ['分阶段提交（推荐）', '更新 §18 文档状态'],
          next_custom: '先补单测',
        },
      })
    } finally {
      adapter.dispose()
    }
  })

  it('supports Codex requestUserInput multiple flag with isOther custom answer', async () => {
    const { QUESTION_OTHER_OPTION_VALUE, getQuestionOtherTextDraftKey } = await loadDesktopPanel()
    let capturedFields: AgentQuestionField[] = []
    let capturedAnswer: unknown = null

    const adapter = new CodexRuntimeAdapter({
      id: 'codex-multi-test',
      config: { enabled: true, protocol: 'acp', label: 'Codex', command: 'mock-codex' },
      questionBridge: async (req) => {
        capturedFields = req.fields
        return {
          action: 'accept',
          content: {
            q_steps: ['a', 'b', QUESTION_OTHER_OPTION_VALUE],
            [getQuestionOtherTextDraftKey('q_steps')]: '  custom  ',
          },
        }
      },
      connectionFactory: async (_id, _cfg, handlers) => ({
        pid: 7788,
        async request<T = unknown>(method: string): Promise<T> {
          if (method === 'initialize') return { userAgent: 'codex-mock' } as T
          if (method === 'model/list') return { data: [] } as T
          if (method === 'thread/start') return { thread: { id: 'thr-multi-1' } } as T
          if (method === 'turn/start') {
            queueMicrotask(() => {
              void (async () => {
                capturedAnswer = await handlers.onRequest(
                  'item/tool/requestUserInput',
                  {
                    threadId: 'thr-multi-1',
                    questions: [
                      {
                        id: 'q_steps',
                        header: '步骤',
                        question: '要执行哪些步骤？',
                        multiple: true,
                        isOther: true,
                        options: [
                          { label: 'a', description: '步骤 A' },
                          { label: 'b', description: '步骤 B' },
                        ],
                      },
                    ],
                  },
                  1
                )
                handlers.onNotification('turn/completed', {
                  threadId: 'thr-multi-1',
                  turn: { id: 'turn-multi-1', status: 'completed' },
                })
              })()
            })
            return { turn: { id: 'turn-multi-1' } } as T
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
          sessionId: 'ses-codex-multi',
          runId: 'run-codex-multi',
          prompt: '开始',
        },
        () => undefined,
        new AbortController().signal
      )
      expect(capturedFields).toHaveLength(1)
      expect(capturedFields[0]).toMatchObject({
        key: 'q_steps',
        type: 'multiselect',
        allowOther: true,
      })
      expect(capturedAnswer).toEqual({
        answers: {
          q_steps: { answers: ['a', 'b', 'custom'] },
        },
      })
    } finally {
      adapter.dispose()
    }
  })

  it('determines single-choice auto-advance eligibility correctly', async () => {
    const { QUESTION_OTHER_OPTION_VALUE, shouldAutoAdvanceQuestionField } =
      await loadDesktopPanel()

    expect(shouldAutoAdvanceQuestionField({ type: 'select' }, 'a', 0, 3)).toBe(true)
    expect(shouldAutoAdvanceQuestionField({ type: 'select' }, 'a', 1, 3)).toBe(true)
    expect(shouldAutoAdvanceQuestionField({ type: 'select' }, 'a', 2, 3)).toBe(false)
    expect(shouldAutoAdvanceQuestionField({ type: 'select' }, 'a', 0, 1)).toBe(false)
    expect(
      shouldAutoAdvanceQuestionField({ type: 'select' }, QUESTION_OTHER_OPTION_VALUE, 0, 3)
    ).toBe(false)

    expect(shouldAutoAdvanceQuestionField({ type: 'boolean' }, true, 0, 2)).toBe(true)
    expect(shouldAutoAdvanceQuestionField({ type: 'boolean' }, false, 0, 2)).toBe(true)
    expect(shouldAutoAdvanceQuestionField({ type: 'boolean' }, true, 1, 2)).toBe(false)

    expect(shouldAutoAdvanceQuestionField({ type: 'multiselect' }, ['a'], 0, 3)).toBe(false)
    expect(shouldAutoAdvanceQuestionField({ type: 'string' }, 'hello', 0, 3)).toBe(false)
    expect(shouldAutoAdvanceQuestionField({ type: 'number' }, 42, 0, 3)).toBe(false)
    expect(shouldAutoAdvanceQuestionField({ type: 'select' }, 'a', -1, 3)).toBe(false)
  })

  it('renders prev/next in bottom-right footer, morphs next into submit on last page, on desktop and mobile', async () => {
    const { AgentQuestionPanel } = await loadDesktopPanel()
    const { QuestionCard } = await loadMobileCards()

    const multiQuestion = makeQuestion({
      questionId: 'q-nav-multi',
      message: '多题导航测试',
      fields: [
        {
          key: 'q1',
          header: '框架',
          label: '选择框架',
          type: 'select',
          options: [
            { value: 'react', label: 'React' },
            { value: 'vue', label: 'Vue' },
          ],
        },
        {
          key: 'q2',
          header: '严格模式',
          label: '是否启用严格模式？',
          type: 'boolean',
        },
        {
          key: 'q3',
          header: '名称',
          label: '应用名称',
          type: 'string',
        },
      ],
    })

    const singleQuestion = makeQuestion({
      questionId: 'q-nav-single',
      message: '单题导航测试',
      fields: [
        {
          key: 'only',
          label: '选择模式',
          type: 'select',
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
      ],
    })

    const extractButtonTag = (html: string, attr: string) =>
      html.match(new RegExp(`<button[^>]*${attr}[^>]*>[\\s\\S]*?</button>`))?.[0]

    const assertFooter = (
      html: string,
      opts: {
        platform: 'desktop' | 'mobile'
        primaryClass: string
        expectPrev: boolean
        expectPrevDisabled?: boolean
        expectNext: boolean
        expectSubmit: boolean
      }
    ) => {
      const leftIdx = html.indexOf('data-question-footer-left="true"')
      const actionsIdx = html.indexOf('data-question-footer-actions="true"')
      expect(leftIdx).toBeGreaterThan(-1)
      expect(actionsIdx).toBeGreaterThan(leftIdx)

      const actionsHtml = html.slice(actionsIdx)
      const prevBtn = extractButtonTag(actionsHtml, 'data-question-prev="true"')
      const nextBtn = extractButtonTag(actionsHtml, 'data-question-next="true"')
      const submitBtn = extractButtonTag(actionsHtml, 'data-question-submit="true"')

      if (opts.expectPrev) {
        expect(prevBtn).toBeTruthy()
        expect(prevBtn).toContain('上一题')
        if (opts.expectPrevDisabled) {
          expect(prevBtn).toMatch(/\bdisabled(?:=|(?:\s|>))/)
        } else {
          expect(prevBtn).not.toMatch(/\bdisabled(?:=|(?:\s|>))/)
        }
      } else {
        expect(prevBtn).toBeUndefined()
      }

      if (opts.expectNext) {
        expect(nextBtn).toBeTruthy()
        expect(nextBtn).toContain('下一题')
        expect(nextBtn).toContain(opts.primaryClass)
      } else {
        expect(nextBtn).toBeUndefined()
        expect(actionsHtml).not.toContain('下一题')
      }

      if (opts.expectSubmit) {
        expect(submitBtn).toBeTruthy()
        expect(submitBtn).toContain('提交')
        expect(submitBtn).toContain(opts.primaryClass)
      } else {
        expect(submitBtn).toBeUndefined()
        expect(actionsHtml).not.toContain('提交')
      }
    }

    // 桌面端：第 0 / 1 / 2 页 + 单题
    assertFooter(
      renderToStaticMarkup(
        React.createElement(AgentQuestionPanel, {
          questions: [multiQuestion],
          drafts: {},
          initialFieldIndex: 0,
          onChangeField: () => undefined,
          onRespond: () => undefined,
        })
      ),
      {
        platform: 'desktop',
        primaryClass: 'desk-btn-primary',
        expectPrev: true,
        expectPrevDisabled: true,
        expectNext: true,
        expectSubmit: false,
      }
    )
    assertFooter(
      renderToStaticMarkup(
        React.createElement(AgentQuestionPanel, {
          questions: [multiQuestion],
          drafts: {},
          initialFieldIndex: 1,
          onChangeField: () => undefined,
          onRespond: () => undefined,
        })
      ),
      {
        platform: 'desktop',
        primaryClass: 'desk-btn-primary',
        expectPrev: true,
        expectPrevDisabled: false,
        expectNext: true,
        expectSubmit: false,
      }
    )
    assertFooter(
      renderToStaticMarkup(
        React.createElement(AgentQuestionPanel, {
          questions: [multiQuestion],
          drafts: {},
          initialFieldIndex: 2,
          onChangeField: () => undefined,
          onRespond: () => undefined,
        })
      ),
      {
        platform: 'desktop',
        primaryClass: 'desk-btn-primary',
        expectPrev: true,
        expectPrevDisabled: false,
        expectNext: false,
        expectSubmit: true,
      }
    )
    assertFooter(
      renderToStaticMarkup(
        React.createElement(AgentQuestionPanel, {
          questions: [singleQuestion],
          drafts: {},
          onChangeField: () => undefined,
          onRespond: () => undefined,
        })
      ),
      {
        platform: 'desktop',
        primaryClass: 'desk-btn-primary',
        expectPrev: false,
        expectNext: false,
        expectSubmit: true,
      }
    )

    // 移动端：第 0 / 1 / 2 页 + 单题
    assertFooter(
      renderToStaticMarkup(
        React.createElement(QuestionCard, {
          question: multiQuestion,
          initialFieldIndex: 0,
          onRespond: async () => undefined,
        })
      ),
      {
        platform: 'mobile',
        primaryClass: 'm-btn-primary',
        expectPrev: true,
        expectPrevDisabled: true,
        expectNext: true,
        expectSubmit: false,
      }
    )
    assertFooter(
      renderToStaticMarkup(
        React.createElement(QuestionCard, {
          question: multiQuestion,
          initialFieldIndex: 1,
          onRespond: async () => undefined,
        })
      ),
      {
        platform: 'mobile',
        primaryClass: 'm-btn-primary',
        expectPrev: true,
        expectPrevDisabled: false,
        expectNext: true,
        expectSubmit: false,
      }
    )
    assertFooter(
      renderToStaticMarkup(
        React.createElement(QuestionCard, {
          question: multiQuestion,
          initialFieldIndex: 2,
          onRespond: async () => undefined,
        })
      ),
      {
        platform: 'mobile',
        primaryClass: 'm-btn-primary',
        expectPrev: true,
        expectPrevDisabled: false,
        expectNext: false,
        expectSubmit: true,
      }
    )
    assertFooter(
      renderToStaticMarkup(
        React.createElement(QuestionCard, {
          question: singleQuestion,
          onRespond: async () => undefined,
        })
      ),
      {
        platform: 'mobile',
        primaryClass: 'm-btn-primary',
        expectPrev: false,
        expectNext: false,
        expectSubmit: true,
      }
    )
  })

  it('propagates pending questions to session-groups aggregation, desktop sidebar/tabbar/switcher, remote snapshot, and mobile UI with yellow dots', async () => {
    const groupsModPath: string = '../packages/builtin-plugins/src/plugin-agent/session-groups'
    const sidebarModPath: string = '../packages/builtin-plugins/src/plugin-agent/WorkspaceSidebar'
    const tabBarModPath: string = '../packages/builtin-plugins/src/plugin-agent/SessionAgentTabBar'
    const switcherModPath: string = '../packages/builtin-plugins/src/plugin-agent/SessionSwitcherModal'
    const dirAggModPath: string =
      '../packages/builtin-plugins/src/plugin-remote-bridge/directory-aggregator'
    const workspacesTabModPath: string = '../packages/mobile-app/src/components/WorkspacesTab'
    const chatScreenModPath: string = '../packages/mobile-app/src/components/ChatScreen'

    const {
      buildSidebarSessionItems,
      resolveSidebarGroupTargetSessionId,
      shouldAutoArchivePrevOnSlashNew,
    } = (await import(groupsModPath)) as {
      buildSidebarSessionItems: (
        sessions: readonly Record<string, unknown>[],
        opts?: {
          runningSessionIds?: ReadonlySet<string>
          pendingApprovalSessionIds?: ReadonlySet<string>
          pendingQuestionSessionIds?: ReadonlySet<string>
        }
      ) => {
        activeItems: Array<{
          key: string
          groupId?: string
          status: string
          hasPendingApproval: boolean
          hasPendingQuestion: boolean
          representative: Record<string, unknown>
          activeTabs: Record<string, unknown>[]
        }>
      }
      resolveSidebarGroupTargetSessionId: (
        item: unknown,
        opts?: {
          pendingApprovalSessionIds?: ReadonlySet<string>
          pendingQuestionSessionIds?: ReadonlySet<string>
          activeTabByGroup?: ReadonlyMap<string, string>
        }
      ) => string
      shouldAutoArchivePrevOnSlashNew: (params: {
        prevSession: Record<string, unknown> | null
        createdSessionId: string
        sessions: readonly Record<string, unknown>[]
        runningSessionIds: ReadonlySet<string>
        pendingApprovalSessionIds: ReadonlySet<string>
        pendingQuestionSessionIds?: ReadonlySet<string>
      }) => boolean
    }
    const { WorkspaceSidebar } = (await import(sidebarModPath)) as {
      WorkspaceSidebar: React.FC<Record<string, unknown>>
    }
    const { SessionAgentTabBar } = (await import(tabBarModPath)) as {
      SessionAgentTabBar: React.FC<Record<string, unknown>>
    }
    const { SessionSwitcherModal } = (await import(switcherModPath)) as {
      SessionSwitcherModal: React.FC<Record<string, unknown>>
    }
    const { buildRemoteDirectorySnapshot } = (await import(dirAggModPath)) as {
      buildRemoteDirectorySnapshot: (
        ctx: unknown,
        perms: ReadonlySet<string>,
        revision: number
      ) => Promise<{
        sessionGroups: Array<{
          key: string
          status: string
          activeTabs: Array<{ id: string; status: string }>
        }>
        pendingQuestions: AgentQuestionRequest[]
      }>
    }
    const { WorkspacesTab } = (await import(workspacesTabModPath)) as {
      WorkspacesTab: React.FC<Record<string, unknown>>
    }
    const { ChatScreen } = (await import(chatScreenModPath)) as {
      ChatScreen: React.FC<Record<string, unknown>>
    }

    const baseSession = (overrides: Record<string, unknown>): Record<string, unknown> => ({
      title: '测试会话',
      runtimeId: 'codex',
      pinned: false,
      archived: false,
      unread: false,
      messageCount: 2,
      createdAt: 100,
      updatedAt: 200,
      ...overrides,
    })

    const sessions = [
      baseSession({
        id: 'router-q',
        sessionKind: 'router',
        routerId: 'search-router',
        title: '搜索路由',
        unread: true,
        updatedAt: 500,
      }),
      baseSession({
        id: 'g1-t0',
        groupId: 'grp-q',
        groupTitle: '待回答组',
        tabOrder: 0,
        tabLabel: 'TabA',
        unread: true,
        updatedAt: 300,
      }),
      baseSession({
        id: 'g1-t1',
        groupId: 'grp-q',
        groupTitle: '待回答组',
        tabOrder: 1,
        tabLabel: 'TabB',
        unread: true,
        updatedAt: 350,
      }),
      baseSession({
        id: 's-both',
        title: '双待处理会话',
        updatedAt: 400,
      }),
      baseSession({
        id: 's-solo',
        title: '单页签待回答',
        updatedAt: 250,
      }),
    ]

    const runningSessionIds = new Set(['g1-t0', 'g1-t1', 's-both', 's-solo'])
    const pendingApprovalSessionIds = new Set(['s-both'])
    const pendingQuestionSessionIds = new Set(['g1-t1', 's-both', 'router-q', 's-solo'])

    // 1) session-groups aggregation & target routing & /new archive guard
    const built = buildSidebarSessionItems(sessions, {
      runningSessionIds,
      pendingApprovalSessionIds,
      pendingQuestionSessionIds,
    })
    const grpItem = built.activeItems.find((i) => i.groupId === 'grp-q')!
    expect(grpItem.status).toBe('waiting-approval')
    expect(grpItem.hasPendingApproval).toBe(false)
    expect(grpItem.hasPendingQuestion).toBe(true)
    expect(
      resolveSidebarGroupTargetSessionId(grpItem, {
        pendingApprovalSessionIds,
        pendingQuestionSessionIds,
        activeTabByGroup: new Map([['grp-q', 'g1-t0']]),
      })
    ).toBe('g1-t1')

    const bothItem = built.activeItems.find((i) => i.key === 's-both')!
    expect(bothItem.hasPendingApproval).toBe(true)
    expect(bothItem.hasPendingQuestion).toBe(true)

    expect(
      shouldAutoArchivePrevOnSlashNew({
        prevSession: sessions.find((s) => s.id === 's-solo')!,
        createdSessionId: 's-new',
        sessions,
        runningSessionIds: new Set(),
        pendingApprovalSessionIds: new Set(),
        pendingQuestionSessionIds: new Set(['s-solo']),
      })
    ).toBe(false)

    // 2) Desktop WorkspaceSidebar SSR
    const sidebarHtml = renderToStaticMarkup(
      React.createElement(WorkspaceSidebar, {
        workspaces: [],
        sessions,
        activeSessionId: 'g1-t0',
        primarySearchRouterSessionId: 'router-q',
        agentStatus: { runningCount: 3, waitingApprovalCount: 1, activeRuns: [] },
        pendingApprovalSessionIds,
        pendingQuestionSessionIds,
        width: 260,
        onResizeWidth: () => undefined,
        onSelectSession: () => undefined,
        onCreateSession: () => undefined,
        onPinSession: () => undefined,
        onRenameSession: () => undefined,
        onMoveSession: () => undefined,
        onDeleteSession: () => undefined,
        onCreateWorkspace: async () => undefined,
        onUpdateWorkspace: () => undefined,
        onDeleteWorkspace: () => undefined,
        onPickDirectory: async () => null,
      })
    )
    expect(sidebarHtml.match(/data-waiting-dot="question"/g)).toHaveLength(3) // router-q, grp-q, s-solo
    expect(sidebarHtml.match(/data-waiting-dot="both"/g)).toHaveLength(1) // s-both
    expect(sidebarHtml).toContain('background:var(--desk-warning)')
    expect(sidebarHtml).toContain('title="待回答"')
    expect(sidebarHtml).toContain('title="待审批 / 待回答"')
    expect(sidebarHtml).not.toContain('data-unread-dot="true"')

    // 3) Desktop SessionAgentTabBar SSR: g1-t1 shows question yellow dot; sibling g1-t0 stays running spinner (no yellow dot, no unread dot)
    const tabBarHtml = renderToStaticMarkup(
      React.createElement(SessionAgentTabBar, {
        groupId: 'grp-q',
        activeTabs: sessions.filter((s) => s.groupId === 'grp-q'),
        archivedTabs: [],
        activeSessionId: 'g1-t0',
        runningSessionIds,
        pendingApprovalSessionIds,
        pendingQuestionSessionIds,
        subagents: [],
        enabledLlms: [],
        enabledAcps: [],
        onSelectTab: () => undefined,
        onAddAgent: () => undefined,
        onRenameTab: () => undefined,
        onArchiveTab: () => undefined,
        onRestoreTab: () => undefined,
        onReorderTabs: () => undefined,
      })
    )
    const tab0Html = tabBarHtml.match(/data-agent-tab-id="g1-t0"[\s\S]*?<\/div>/)?.[0] ?? ''
    const tab1Html = tabBarHtml.match(/data-agent-tab-id="g1-t1"[\s\S]*?<\/div>/)?.[0] ?? ''
    expect(tab0Html).not.toContain('data-waiting-dot=')
    expect(tab0Html).toContain('lucide-loader-circle')
    expect(tab1Html).toContain('data-waiting-dot="question"')
    expect(tab1Html).toContain('background:var(--desk-warning)')
    expect(tab1Html).toContain('title="待回答"')
    expect(tab1Html).not.toContain('data-unread-dot="true"')

    // 4) Desktop SessionSwitcherModal SSR
    const switcherHtml = renderToStaticMarkup(
      React.createElement(SessionSwitcherModal, {
        sessions: [
          sessions.find((s) => s.id === 'g1-t1')!,
          sessions.find((s) => s.id === 's-both')!,
        ],
        selectedIndex: 0,
        activeSessionId: 'g1-t0',
        workspacesById: new Map(),
        runningSessionIds,
        pendingApprovalSessionIds,
        pendingQuestionSessionIds,
        onHover: () => undefined,
        onSelect: () => undefined,
        onCancel: () => undefined,
      })
    )
    expect(switcherHtml).toContain('data-waiting-dot="question"')
    expect(switcherHtml).toContain('data-waiting-dot="both"')
    expect(switcherHtml).toContain('title="待回答"')
    expect(switcherHtml).toContain('title="待审批 / 待回答"')
    expect(switcherHtml).not.toContain('data-unread-dot="true"')

    // 5) Remote bridge directory snapshot
    const qReq = makeQuestion({
      questionId: 'q-remote-1',
      sessionId: 'g1-t1',
      message: '请确认',
      fields: [{ key: 'k', label: '问题', type: 'string' }],
    })
    const snapshot = await buildRemoteDirectorySnapshot(
      {
        agent: {
          listSessions: async () => sessions,
          listWorkspaces: async () => [],
          listPendingApprovals: () => [],
          listPendingQuestions: () => [qReq],
          getStatus: () => ({
            runningCount: 2,
            waitingApprovalCount: 0,
            activeRuns: [
              { runId: 'r0', sessionId: 'g1-t0', runtimeId: 'codex', status: 'running', startedAt: 1 },
              { runId: 'r1', sessionId: 'g1-t1', runtimeId: 'codex', status: 'running', startedAt: 1 },
            ],
          }),
        },
        get: () => undefined,
      },
      new Set(['sessions.read']),
      7
    )
    const remoteGrp = snapshot.sessionGroups.find((g) => g.key === 'grp-q')!
    expect(remoteGrp.status).toBe('waiting-approval')
    expect(remoteGrp.activeTabs.find((t) => t.id === 'g1-t0')?.status).toBe('running')
    expect(remoteGrp.activeTabs.find((t) => t.id === 'g1-t1')?.status).toBe('waiting-approval')
    expect(snapshot.pendingQuestions).toHaveLength(1)

    // 6) Mobile WorkspacesTab SSR
    const mobileWsHtml = renderToStaticMarkup(
      React.createElement(WorkspacesTab, {
        snapshot: {
          ...snapshot,
          workspaces: [],
          routers: [],
          pendingApprovals: [],
          notifications: null,
        },
        permissions: ['sessions.read'],
        connected: true,
        onOpenSession: () => undefined,
        onCreateSession: async () => undefined,
        onPinGroup: async () => undefined,
        onRenameGroup: async () => undefined,
        onMoveGroup: async () => undefined,
        onArchiveGroup: async () => undefined,
        onDeleteGroup: async () => undefined,
      })
    )
    expect(mobileWsHtml).toContain('data-waiting-dot="true"')
    expect(mobileWsHtml).toContain('background:var(--desk-warning)')

    // 7) Mobile ChatScreen SSR: multi-tab (via snapshot.pendingQuestions) and single-tab fallback (via timeline.pendingQuestions)
    const mobileMultiTabHtml = renderToStaticMarkup(
      React.createElement(ChatScreen, {
        sessionId: 'g1-t0',
        snapshot: {
          ...snapshot,
          workspaces: [],
          routers: [],
          pendingApprovals: [],
          notifications: null,
        },
        timeline: {
          sessionId: 'g1-t0',
          sessionMeta: {
            id: 'g1-t0',
            title: 'TabA',
            runtimeId: 'codex',
            groupId: 'grp-q',
            sessionKind: 'worker',
          },
          messages: [],
          activeRun: null,
          queuedMessages: [],
          pendingApprovals: [],
          pendingQuestions: [],
          usage: null,
          hasMoreOlder: false,
        },
        invoke: async () => undefined,
        onBack: () => undefined,
        onSelectSession: () => undefined,
        onSubscribeTimeline: async () => {
          throw new Error('unused')
        },
        onUnsubscribeTimeline: async () => undefined,
        onFetchOlder: async () => undefined,
        onSendMessage: async () => undefined,
        onCancelRun: async () => false,
        onRespondApproval: async () => undefined,
        onRespondQuestion: async () => undefined,
        onMarkRead: async () => undefined,
      })
    )
    expect(mobileMultiTabHtml).toContain('data-waiting-dot="true"')
    expect(mobileMultiTabHtml).toContain('background:var(--desk-warning)')

    const mobileSingleTabHtml = renderToStaticMarkup(
      React.createElement(ChatScreen, {
        sessionId: 's-solo',
        snapshot: {
          revision: 1,
          ts: 1,
          workspaces: [],
          sessionGroups: [],
          routers: [],
          pendingApprovals: [],
          pendingQuestions: [],
          notifications: null,
        },
        timeline: {
          sessionId: 's-solo',
          sessionMeta: {
            id: 's-solo',
            title: '单页签',
            runtimeId: 'codex',
            sessionKind: 'worker',
          },
          messages: [],
          activeRun: null,
          queuedMessages: [],
          pendingApprovals: [],
          pendingQuestions: [
            makeQuestion({
              questionId: 'q-solo',
              sessionId: 's-solo',
              message: '问题',
              fields: [{ key: 'a', label: 'A', type: 'string' }],
            }),
          ],
          usage: null,
          hasMoreOlder: false,
        },
        invoke: async () => undefined,
        onBack: () => undefined,
        onSelectSession: () => undefined,
        onSubscribeTimeline: async () => {
          throw new Error('unused')
        },
        onUnsubscribeTimeline: async () => undefined,
        onFetchOlder: async () => undefined,
        onSendMessage: async () => undefined,
        onCancelRun: async () => false,
        onRespondApproval: async () => undefined,
        onRespondQuestion: async () => undefined,
        onMarkRead: async () => undefined,
      })
    )
    expect(mobileSingleTabHtml).toContain('data-waiting-dot="true"')
    expect(mobileSingleTabHtml).toContain('background:var(--desk-warning)')
  })
})
