import React, { useRef, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, HelpCircle } from 'lucide-react'
import {
  QUESTION_OTHER_OPTION_VALUE,
  buildDefaultQuestionValues,
  findInvalidMultiselectFieldIndex,
  findMissingOtherFieldIndex,
  getQuestionOtherTextDraftKey,
  isQuestionFieldAnswered,
  normalizeQuestionValuesForSubmit,
  shouldAutoAdvanceQuestionField,
  type AgentQuestionField,
  type AgentQuestionRequest,
  type AgentQuestionResponse,
  type AgentQuestionValue,
} from '@superagent/shared'
import { useI18n } from '../i18n'

export {
  QUESTION_OTHER_OPTION_VALUE,
  buildDefaultQuestionValues,
  findInvalidMultiselectFieldIndex,
  findMissingOtherFieldIndex,
  getQuestionOtherTextDraftKey,
  isQuestionFieldAnswered,
  normalizeQuestionValuesForSubmit,
  shouldAutoAdvanceQuestionField,
}

export function getQuestionFieldTabLabel(field: AgentQuestionField, index: number): string {
  const raw = (field.header?.trim() || field.label.trim() || field.key || `Q${index + 1}`).replace(
    /\s+/g,
    ' '
  )
  return raw.length > 16 ? `${raw.slice(0, 16)}…` : raw
}

export interface AgentQuestionPanelProps {
  questions: readonly AgentQuestionRequest[]
  drafts: Record<string, Record<string, AgentQuestionValue>>
  initialFieldIndex?: number
  onChangeField: (questionId: string, key: string, value: AgentQuestionValue) => void
  onRespond: (
    questionId: string,
    action: AgentQuestionResponse['action'],
    content?: Record<string, AgentQuestionValue>
  ) => Promise<void> | void
}

export const AgentQuestionPanel: React.FC<AgentQuestionPanelProps> = ({
  questions,
  drafts,
  initialFieldIndex,
  onChangeField,
  onRespond,
}) => {
  const { l } = useI18n()
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null)
  const [activeFieldIndexByQuestion, setActiveFieldIndexByQuestion] = useState<
    Record<string, number>
  >({})
  const [otherErrorKey, setOtherErrorKey] = useState<string | null>(null)
  const [multiselectErrorKey, setMultiselectErrorKey] = useState<string | null>(null)
  const otherInputRef = useRef<HTMLInputElement | null>(null)

  if (questions.length === 0) return null

  const activeQuestion =
    questions.find((q) => q.questionId === activeRequestId) ?? questions[0]
  const fields = activeQuestion.fields
  const rawFieldIdx =
    activeFieldIndexByQuestion[activeQuestion.questionId] ?? initialFieldIndex ?? 0
  const activeFieldIdx =
    fields.length > 0 ? Math.max(0, Math.min(rawFieldIdx, fields.length - 1)) : 0
  const activeField = fields[activeFieldIdx]
  const hasMultipleFields = fields.length > 1
  const isLastField = fields.length <= 1 || activeFieldIdx >= fields.length - 1

  const mergedVals: Record<string, AgentQuestionValue> = {
    ...buildDefaultQuestionValues(activeQuestion),
    ...(drafts[activeQuestion.questionId] ?? {}),
  }

  const showGroupMessage =
    Boolean(activeQuestion.message?.trim()) &&
    (fields.length !== 1 || activeQuestion.message.trim() !== fields[0].label.trim())

  const setActiveFieldIdx = (nextIdx: number) => {
    const clamped = fields.length > 0 ? Math.max(0, Math.min(nextIdx, fields.length - 1)) : 0
    setActiveFieldIndexByQuestion((prev) => ({
      ...prev,
      [activeQuestion.questionId]: clamped,
    }))
  }

  const handleSubmit = () => {
    const missingOtherIdx = findMissingOtherFieldIndex(fields, mergedVals)
    if (missingOtherIdx !== -1) {
      setActiveFieldIdx(missingOtherIdx)
      setOtherErrorKey(`${activeQuestion.questionId}:${fields[missingOtherIdx].key}`)
      requestAnimationFrame(() => otherInputRef.current?.focus())
      return
    }
    const invalidMultiIdx = findInvalidMultiselectFieldIndex(fields, mergedVals)
    if (invalidMultiIdx !== -1) {
      setActiveFieldIdx(invalidMultiIdx)
      setMultiselectErrorKey(`${activeQuestion.questionId}:${fields[invalidMultiIdx].key}`)
      return
    }
    setOtherErrorKey(null)
    setMultiselectErrorKey(null)
    void onRespond(
      activeQuestion.questionId,
      'accept',
      normalizeQuestionValuesForSubmit(fields, mergedVals)
    )
  }

  const truncatedRequestLabel = (q: AgentQuestionRequest, idx: number) => {
    const firstHeader = q.fields.length === 1 ? q.fields[0].header?.trim() : undefined
    const raw = (firstHeader || q.message?.trim() || l('提问 {n}', 'Question {n}', { n: idx + 1 })).replace(
      /\s+/g,
      ' '
    )
    return raw.length > 18 ? `${raw.slice(0, 18)}…` : raw
  }

  return (
    <div className="px-4 pb-2 shrink-0" data-agent-question-panel="true">
      <div className="w-full max-w-[880px] mx-auto flex flex-col gap-2">
        <div
          className="p-3 rounded-xl flex flex-col gap-2.5 text-[12px]"
          style={{
            background: 'var(--desk-accent-soft)',
            border: '1px solid var(--desk-border-active)',
          }}
        >
          {/* 多个并发提问请求页签 */}
          {questions.length > 1 && (
            <div
              role="tablist"
              aria-label={l('待回答的提问', 'Pending Questions')}
              data-question-request-tabs="true"
              className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-1"
              style={{ borderBottom: '1px solid var(--desk-separator)' }}
            >
              {questions.map((q, idx) => {
                const selected = q.questionId === activeQuestion.questionId
                return (
                  <button
                    key={q.questionId}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-question-request-tab={q.questionId}
                    title={q.message}
                    onClick={() => setActiveRequestId(q.questionId)}
                    className="shrink-0 h-7 px-2.5 rounded-lg flex items-center gap-1.5 text-[11.5px] font-medium cursor-pointer transition-colors"
                    style={{
                      background: selected ? 'var(--desk-accent)' : 'var(--desk-bg-control)',
                      color: selected ? 'var(--desk-text-on-accent)' : 'var(--desk-text-secondary)',
                      border: selected
                        ? '1px solid var(--desk-accent)'
                        : '1px solid var(--desk-separator)',
                    }}
                  >
                    <span className="shrink-0 opacity-85">
                      {l('提问 {n}', 'Q{n}', { n: idx + 1 })}
                    </span>
                    <span className="truncate max-w-[140px]">
                      {truncatedRequestLabel(q, idx)}
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          {/* 头部 */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-[12.5px]">
              <HelpCircle size={14} style={{ color: 'var(--desk-accent)' }} />
              <span>{l('Agent 提问', 'Agent Question')}</span>
            </div>
            {fields.length > 1 && (
              <span
                className="tabular-nums px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                style={{
                  background: 'var(--desk-bg-control)',
                  color: 'var(--desk-text-secondary)',
                }}
              >
                {activeFieldIdx + 1} / {fields.length}
              </span>
            )}
          </div>

          {showGroupMessage && (
            <div className="text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {activeQuestion.message}
            </div>
          )}

          {activeQuestion.mode === 'url' && activeQuestion.url && (
            <div className="font-mono text-[11px] break-all opacity-80">{activeQuestion.url}</div>
          )}

          {/* 单请求内多个问题页签 */}
          {fields.length > 1 && (
            <div
              role="tablist"
              aria-label={l('问题列表', 'Questions')}
              data-question-field-tabs="true"
              className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5"
            >
              {fields.map((field, idx) => {
                const selected = idx === activeFieldIdx
                const answered = isQuestionFieldAnswered(field, mergedVals[field.key], mergedVals)
                return (
                  <button
                    key={field.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-question-field-tab={field.key}
                    data-question-field-index={idx}
                    title={field.label}
                    onClick={() => setActiveFieldIdx(idx)}
                    className="shrink-0 h-8 px-2.5 rounded-lg flex items-center gap-1.5 text-[11.5px] font-medium cursor-pointer transition-colors"
                    style={{
                      background: selected ? 'var(--desk-bg-surface)' : 'var(--desk-bg-control)',
                      color: selected
                        ? 'var(--desk-text-primary)'
                        : 'var(--desk-text-secondary)',
                      border: selected
                        ? '1px solid var(--desk-accent)'
                        : '1px solid var(--desk-separator)',
                    }}
                  >
                    <span
                      className="w-4 h-4 rounded-full text-[10px] tabular-nums flex items-center justify-center shrink-0 font-semibold"
                      style={{
                        background: selected
                          ? 'var(--desk-accent)'
                          : 'var(--desk-bg-hover)',
                        color: selected ? 'var(--desk-text-on-accent)' : 'var(--desk-text-secondary)',
                      }}
                    >
                      {idx + 1}
                    </span>
                    <span className="truncate max-w-[140px]">
                      {getQuestionFieldTabLabel(field, idx)}
                    </span>
                    {answered && (
                      <Check
                        size={12}
                        className="shrink-0"
                        style={{ color: 'var(--desk-success)' }}
                      />
                    )}
                  </button>
                )
              })}
            </div>
          )}

          {/* 当前激活提问的内容与选项 */}
          {activeField && (
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="text-[12.5px] font-medium" style={{ color: 'var(--desk-text-primary)' }}>
                    {activeField.label}
                    {activeField.required && (
                      <span style={{ color: 'var(--desk-danger)' }}> *</span>
                    )}
                  </div>
                  {activeField.type === 'multiselect' &&
                    (() => {
                      const rawArr = Array.isArray(mergedVals[activeField.key])
                        ? (mergedVals[activeField.key] as string[])
                        : []
                      const selectedCount = new Set(rawArr).size
                      return (
                        <>
                          <span
                            className="px-1.5 py-0.5 rounded text-[10.5px] font-medium shrink-0"
                            style={{
                              background: 'var(--desk-bg-control)',
                              color: 'var(--desk-text-secondary)',
                              border: '1px solid var(--desk-separator)',
                            }}
                          >
                            {l('多选', 'Multi-select')}
                          </span>
                          {selectedCount > 0 && (
                            <span
                              className="tabular-nums text-[10.5px] shrink-0"
                              style={{ color: 'var(--desk-text-secondary)' }}
                            >
                              {activeField.maxItems !== undefined
                                ? l('已选 {n}/{max}', '{n}/{max} selected', {
                                    n: selectedCount,
                                    max: activeField.maxItems,
                                  })
                                : l('已选 {n} 项', '{n} selected', { n: selectedCount })}
                            </span>
                          )}
                        </>
                      )
                    })()}
                </div>
                {activeField.description && (
                  <div
                    className="text-[11px]"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    {activeField.description}
                  </div>
                )}
              </div>

              {activeField.type === 'multiselect' &&
              ((activeField.options && activeField.options.length > 0) || activeField.allowOther) ? (
                (() => {
                  const currentList = Array.isArray(mergedVals[activeField.key])
                    ? Array.from(new Set(mergedVals[activeField.key] as string[]))
                    : []
                  const maxItems = activeField.maxItems
                  const atMax = maxItems !== undefined && maxItems > 0 && currentList.length >= maxItems
                  const showMultiselectError =
                    multiselectErrorKey === `${activeQuestion.questionId}:${activeField.key}`
                  const toggleValue = (val: string) => {
                    const already = currentList.includes(val)
                    if (!already && atMax) return
                    const nextList = already
                      ? currentList.filter((v) => v !== val)
                      : [...currentList, val]
                    onChangeField(activeQuestion.questionId, activeField.key, nextList)
                    setMultiselectErrorKey(null)
                    if (val === QUESTION_OTHER_OPTION_VALUE) {
                      setOtherErrorKey(null)
                      if (!already) {
                        requestAnimationFrame(() => otherInputRef.current?.focus())
                      }
                    }
                  }
                  const minRequired =
                    typeof activeField.minItems === 'number' && activeField.minItems > 0
                      ? activeField.minItems
                      : 1
                  return (
                    <div className="flex flex-col gap-1.5">
                      <div
                        role="group"
                        aria-label={activeField.label}
                        data-question-options={activeField.key}
                        data-question-multiselect="true"
                        className="flex flex-col gap-1.5 max-h-[min(42vh,320px)] overflow-y-auto pr-1 desk-reply-scroll"
                      >
                        {(activeField.options ?? []).map((opt) => {
                          const selected = currentList.includes(opt.value)
                          const disabled = !selected && atMax
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role="checkbox"
                              aria-checked={selected}
                              disabled={disabled}
                              data-question-option-value={opt.value}
                              onClick={() => toggleValue(opt.value)}
                              className="w-full text-left rounded-lg px-3 py-2 flex items-start gap-2.5 transition-colors"
                              style={{
                                cursor: disabled ? 'not-allowed' : 'pointer',
                                opacity: disabled ? 0.5 : 1,
                                background: selected
                                  ? 'var(--desk-bg-surface)'
                                  : 'var(--desk-bg-control)',
                                border: selected
                                  ? '1px solid var(--desk-accent)'
                                  : '1px solid var(--desk-separator)',
                                color: 'var(--desk-text-primary)',
                              }}
                            >
                              <span
                                className="mt-0.5 w-4 h-4 rounded shrink-0 flex items-center justify-center"
                                style={{
                                  border: selected
                                    ? '1.5px solid var(--desk-accent)'
                                    : '1.5px solid var(--desk-text-secondary)',
                                  background: selected ? 'var(--desk-accent)' : 'transparent',
                                  color: 'var(--desk-text-on-accent)',
                                }}
                              >
                                {selected && <Check size={11} strokeWidth={2.75} />}
                              </span>
                              <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                                <span className="text-[12px] font-medium break-words">
                                  {opt.label}
                                </span>
                                {opt.description && (
                                  <span
                                    className="text-[11px] break-words"
                                    style={{ color: 'var(--desk-text-secondary)' }}
                                  >
                                    {opt.description}
                                  </span>
                                )}
                              </span>
                            </button>
                          )
                        })}
                        {activeField.allowOther &&
                          (() => {
                            const otherSelected = currentList.includes(QUESTION_OTHER_OPTION_VALUE)
                            const otherDisabled = !otherSelected && atMax
                            const otherDraftKey = getQuestionOtherTextDraftKey(activeField.key)
                            const otherText = String(mergedVals[otherDraftKey] ?? '')
                            const showOtherError =
                              otherErrorKey === `${activeQuestion.questionId}:${activeField.key}`
                            const otherLabel = activeField.otherLabel?.trim() || l('其他', 'Other')
                            return (
                              <div
                                className="w-full rounded-lg transition-colors"
                                style={{
                                  opacity: otherDisabled ? 0.5 : 1,
                                  background: otherSelected
                                    ? 'var(--desk-bg-surface)'
                                    : 'var(--desk-bg-control)',
                                  border: showOtherError
                                    ? '1px solid var(--desk-danger)'
                                    : otherSelected
                                      ? '1px solid var(--desk-accent)'
                                      : '1px solid var(--desk-separator)',
                                  color: 'var(--desk-text-primary)',
                                }}
                              >
                                <button
                                  type="button"
                                  role="checkbox"
                                  aria-checked={otherSelected}
                                  disabled={otherDisabled}
                                  data-question-option-value={QUESTION_OTHER_OPTION_VALUE}
                                  data-question-other-option="true"
                                  onClick={() => toggleValue(QUESTION_OTHER_OPTION_VALUE)}
                                  className="w-full text-left px-3 py-2 flex items-start gap-2.5"
                                  style={{ cursor: otherDisabled ? 'not-allowed' : 'pointer' }}
                                >
                                  <span
                                    className="mt-0.5 w-4 h-4 rounded shrink-0 flex items-center justify-center"
                                    style={{
                                      border: otherSelected
                                        ? '1.5px solid var(--desk-accent)'
                                        : '1.5px solid var(--desk-text-secondary)',
                                      background: otherSelected
                                        ? 'var(--desk-accent)'
                                        : 'transparent',
                                      color: 'var(--desk-text-on-accent)',
                                    }}
                                  >
                                    {otherSelected && <Check size={11} strokeWidth={2.75} />}
                                  </span>
                                  <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                                    <span className="text-[12px] font-medium break-words">
                                      {otherLabel}
                                    </span>
                                    {!otherSelected && (
                                      <span
                                        className="text-[11px] break-words"
                                        style={{ color: 'var(--desk-text-secondary)' }}
                                      >
                                        {activeField.otherPlaceholder ||
                                          l('添加自定义回答', 'Add a custom answer')}
                                      </span>
                                    )}
                                  </span>
                                </button>
                                {otherSelected && (
                                  <div className="px-3 pb-2.5 pl-[38px] flex flex-col gap-1">
                                    <input
                                      ref={otherInputRef}
                                      key={activeField.key}
                                      type="text"
                                      data-question-other-input={activeField.key}
                                      aria-label={otherLabel}
                                      value={otherText}
                                      placeholder={
                                        activeField.otherPlaceholder ||
                                        l('请输入自定义回答…', 'Enter your answer…')
                                      }
                                      onChange={(e) => {
                                        const nextVal = e.target.value
                                        onChangeField(
                                          activeQuestion.questionId,
                                          otherDraftKey,
                                          nextVal
                                        )
                                        if (showOtherError && nextVal.trim().length > 0) {
                                          setOtherErrorKey(null)
                                        }
                                        if (showMultiselectError && nextVal.trim().length > 0) {
                                          setMultiselectErrorKey(null)
                                        }
                                      }}
                                      className="desk-field w-full h-8 text-[12px]"
                                    />
                                    {showOtherError && (
                                      <span
                                        className="text-[11px]"
                                        style={{ color: 'var(--desk-danger)' }}
                                        data-question-other-error={activeField.key}
                                      >
                                        {l(
                                          '请输入自定义回答，或取消勾选该项',
                                          'Please enter a custom answer or uncheck this option'
                                        )}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            )
                          })()}
                      </div>
                      {showMultiselectError && (
                        <span
                          className="text-[11px]"
                          style={{ color: 'var(--desk-danger)' }}
                          data-question-multiselect-error={activeField.key}
                        >
                          {l(
                            '请至少选择 {min} 项',
                            'Please select at least {min} option(s)',
                            { min: minRequired }
                          )}
                        </span>
                      )}
                    </div>
                  )
                })()
              ) : activeField.type === 'select' &&
              ((activeField.options && activeField.options.length > 0) || activeField.allowOther) ? (
                <div
                  role="radiogroup"
                  aria-label={activeField.label}
                  data-question-options={activeField.key}
                  className="flex flex-col gap-1.5 max-h-[min(42vh,320px)] overflow-y-auto pr-1 desk-reply-scroll"
                >
                  {(activeField.options ?? []).map((opt) => {
                    const selected = String(mergedVals[activeField.key] ?? '') === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-question-option-value={opt.value}
                        onClick={() => {
                          onChangeField(activeQuestion.questionId, activeField.key, opt.value)
                          setOtherErrorKey(null)
                          if (
                            shouldAutoAdvanceQuestionField(
                              activeField,
                              opt.value,
                              activeFieldIdx,
                              fields.length
                            )
                          ) {
                            setActiveFieldIdx(activeFieldIdx + 1)
                          }
                        }}
                        className="w-full text-left rounded-lg px-3 py-2 flex items-start gap-2.5 cursor-pointer transition-colors"
                        style={{
                          background: selected
                            ? 'var(--desk-bg-surface)'
                            : 'var(--desk-bg-control)',
                          border: selected
                            ? '1px solid var(--desk-accent)'
                            : '1px solid var(--desk-separator)',
                          color: 'var(--desk-text-primary)',
                        }}
                      >
                        <span
                          className="mt-0.5 w-4 h-4 rounded-full shrink-0 flex items-center justify-center"
                          style={{
                            border: selected
                              ? '2px solid var(--desk-accent)'
                              : '1.5px solid var(--desk-text-secondary)',
                          }}
                        >
                          {selected && (
                            <span
                              className="w-2 h-2 rounded-full"
                              style={{ background: 'var(--desk-accent)' }}
                            />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                          <span className="text-[12px] font-medium break-words">
                            {opt.label}
                          </span>
                          {opt.description && (
                            <span
                              className="text-[11px] break-words"
                              style={{ color: 'var(--desk-text-secondary)' }}
                            >
                              {opt.description}
                            </span>
                          )}
                        </span>
                      </button>
                    )
                  })}
                  {activeField.allowOther &&
                    (() => {
                      const otherSelected =
                        String(mergedVals[activeField.key] ?? '') === QUESTION_OTHER_OPTION_VALUE
                      const otherDraftKey = getQuestionOtherTextDraftKey(activeField.key)
                      const otherText = String(mergedVals[otherDraftKey] ?? '')
                      const showOtherError =
                        otherErrorKey === `${activeQuestion.questionId}:${activeField.key}`
                      const otherLabel = activeField.otherLabel?.trim() || l('其他', 'Other')
                      return (
                        <div
                          className="w-full rounded-lg transition-colors"
                          style={{
                            background: otherSelected
                              ? 'var(--desk-bg-surface)'
                              : 'var(--desk-bg-control)',
                            border: showOtherError
                              ? '1px solid var(--desk-danger)'
                              : otherSelected
                                ? '1px solid var(--desk-accent)'
                                : '1px solid var(--desk-separator)',
                            color: 'var(--desk-text-primary)',
                          }}
                        >
                          <button
                            type="button"
                            role="radio"
                            aria-checked={otherSelected}
                            data-question-option-value={QUESTION_OTHER_OPTION_VALUE}
                            data-question-other-option="true"
                            onClick={() => {
                              onChangeField(
                                activeQuestion.questionId,
                                activeField.key,
                                QUESTION_OTHER_OPTION_VALUE
                              )
                              setOtherErrorKey(null)
                              requestAnimationFrame(() => otherInputRef.current?.focus())
                            }}
                            className="w-full text-left px-3 py-2 flex items-start gap-2.5 cursor-pointer"
                          >
                            <span
                              className="mt-0.5 w-4 h-4 rounded-full shrink-0 flex items-center justify-center"
                              style={{
                                border: otherSelected
                                  ? '2px solid var(--desk-accent)'
                                  : '1.5px solid var(--desk-text-secondary)',
                              }}
                            >
                              {otherSelected && (
                                <span
                                  className="w-2 h-2 rounded-full"
                                  style={{ background: 'var(--desk-accent)' }}
                                />
                              )}
                            </span>
                            <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                              <span className="text-[12px] font-medium break-words">
                                {otherLabel}
                              </span>
                              {!otherSelected && (
                                <span
                                  className="text-[11px] break-words"
                                  style={{ color: 'var(--desk-text-secondary)' }}
                                >
                                  {activeField.otherPlaceholder ||
                                    l('输入自定义回答', 'Type a custom answer')}
                                </span>
                              )}
                            </span>
                          </button>
                          {otherSelected && (
                            <div className="px-3 pb-2.5 pl-[38px] flex flex-col gap-1">
                              <input
                                ref={otherInputRef}
                                key={activeField.key}
                                type="text"
                                data-question-other-input={activeField.key}
                                aria-label={otherLabel}
                                value={otherText}
                                placeholder={
                                  activeField.otherPlaceholder ||
                                  l('请输入自定义回答…', 'Enter your answer…')
                                }
                                onChange={(e) => {
                                  const nextVal = e.target.value
                                  onChangeField(activeQuestion.questionId, otherDraftKey, nextVal)
                                  if (showOtherError && nextVal.trim().length > 0) {
                                    setOtherErrorKey(null)
                                  }
                                }}
                                className="desk-field w-full h-8 text-[12px]"
                              />
                              {showOtherError && (
                                <span
                                  className="text-[11px]"
                                  style={{ color: 'var(--desk-danger)' }}
                                  data-question-other-error={activeField.key}
                                >
                                  {l(
                                    '请输入自定义回答，或选择其他选项',
                                    'Please enter a custom answer or choose another option'
                                  )}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })()}
                </div>
              ) : activeField.type === 'boolean' ? (
                <div
                  role="radiogroup"
                  aria-label={activeField.label}
                  data-question-options={activeField.key}
                  className="grid grid-cols-2 gap-1.5"
                >
                  {[
                    { value: true, label: l('是', 'Yes') },
                    { value: false, label: l('否', 'No') },
                  ].map((opt) => {
                    const selected = Boolean(mergedVals[activeField.key]) === opt.value
                    return (
                      <button
                        key={String(opt.value)}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-question-option-value={String(opt.value)}
                        onClick={() => {
                          onChangeField(activeQuestion.questionId, activeField.key, opt.value)
                          if (
                            shouldAutoAdvanceQuestionField(
                              activeField,
                              opt.value,
                              activeFieldIdx,
                              fields.length
                            )
                          ) {
                            setActiveFieldIdx(activeFieldIdx + 1)
                          }
                        }}
                        className="rounded-lg px-3 py-2 flex items-center gap-2 cursor-pointer transition-colors"
                        style={{
                          background: selected
                            ? 'var(--desk-bg-surface)'
                            : 'var(--desk-bg-control)',
                          border: selected
                            ? '1px solid var(--desk-accent)'
                            : '1px solid var(--desk-separator)',
                          color: 'var(--desk-text-primary)',
                        }}
                      >
                        <span
                          className="w-4 h-4 rounded-full shrink-0 flex items-center justify-center"
                          style={{
                            border: selected
                              ? '2px solid var(--desk-accent)'
                              : '1.5px solid var(--desk-text-secondary)',
                          }}
                        >
                          {selected && (
                            <span
                              className="w-2 h-2 rounded-full"
                              style={{ background: 'var(--desk-accent)' }}
                            />
                          )}
                        </span>
                        <span className="text-[12px] font-medium">{opt.label}</span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <input
                  type={activeField.type === 'number' ? 'number' : 'text'}
                  value={
                    typeof mergedVals[activeField.key] === 'number' &&
                    !Number.isFinite(mergedVals[activeField.key] as number)
                      ? ''
                      : String(mergedVals[activeField.key] ?? '')
                  }
                  onChange={(e) => {
                    const raw = e.target.value
                    if (activeField.type === 'number') {
                      if (raw === '' || raw === '-' || raw.endsWith('.')) {
                        onChangeField(activeQuestion.questionId, activeField.key, raw)
                      } else {
                        const parsed = Number(raw)
                        onChangeField(
                          activeQuestion.questionId,
                          activeField.key,
                          Number.isFinite(parsed) ? parsed : raw
                        )
                      }
                    } else {
                      onChangeField(activeQuestion.questionId, activeField.key, raw)
                    }
                  }}
                  className="desk-field h-8 text-[12px]"
                />
              )}
            </div>
          )}

          {/* 底部操作栏 */}
          <div
            className="flex items-center justify-between gap-2 pt-0.5"
            data-question-footer="true"
          >
            <div className="flex items-center gap-2" data-question-footer-left="true">
              <button
                type="button"
                data-question-decline="true"
                onClick={() => void onRespond(activeQuestion.questionId, 'decline')}
                className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
              >
                {l('拒绝', 'Decline')}
              </button>
            </div>
            <div className="flex items-center gap-1.5" data-question-footer-actions="true">
              {hasMultipleFields && (
                <button
                  type="button"
                  data-question-prev="true"
                  disabled={activeFieldIdx === 0}
                  onClick={() => setActiveFieldIdx(Math.max(0, activeFieldIdx - 1))}
                  className="desk-btn desk-btn-sm desk-pressable flex items-center gap-1"
                  style={{ opacity: activeFieldIdx === 0 ? 0.45 : 1 }}
                >
                  <ChevronLeft size={12} />
                  <span>{l('上一题', 'Prev')}</span>
                </button>
              )}
              {isLastField ? (
                <button
                  type="button"
                  data-question-submit="true"
                  onClick={handleSubmit}
                  className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                >
                  {l('提交', 'Submit')}
                </button>
              ) : (
                <button
                  type="button"
                  data-question-next="true"
                  onClick={() =>
                    setActiveFieldIdx(Math.min(fields.length - 1, activeFieldIdx + 1))
                  }
                  className="desk-btn desk-btn-sm desk-btn-primary desk-pressable flex items-center gap-1"
                >
                  <span>{l('下一题', 'Next')}</span>
                  <ChevronRight size={12} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
