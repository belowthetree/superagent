import React, { useRef, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, HelpCircle } from 'lucide-react'
import {
  QUESTION_OTHER_OPTION_VALUE,
  buildDefaultQuestionValues,
  findMissingOtherFieldIndex,
  getQuestionOtherTextDraftKey,
  isQuestionFieldAnswered,
  normalizeQuestionValuesForSubmit,
  type AgentQuestionField,
  type AgentQuestionRequest,
  type AgentQuestionResponse,
} from '@superagent/shared'
import { useI18n } from '../i18n'

export {
  QUESTION_OTHER_OPTION_VALUE,
  buildDefaultQuestionValues,
  findMissingOtherFieldIndex,
  getQuestionOtherTextDraftKey,
  isQuestionFieldAnswered,
  normalizeQuestionValuesForSubmit,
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
  drafts: Record<string, Record<string, string | number | boolean>>
  onChangeField: (questionId: string, key: string, value: string | number | boolean) => void
  onRespond: (
    questionId: string,
    action: AgentQuestionResponse['action'],
    content?: Record<string, string | number | boolean>
  ) => Promise<void> | void
}

export const AgentQuestionPanel: React.FC<AgentQuestionPanelProps> = ({
  questions,
  drafts,
  onChangeField,
  onRespond,
}) => {
  const { l } = useI18n()
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null)
  const [activeFieldIndexByQuestion, setActiveFieldIndexByQuestion] = useState<
    Record<string, number>
  >({})
  const [otherErrorKey, setOtherErrorKey] = useState<string | null>(null)
  const otherInputRef = useRef<HTMLInputElement | null>(null)

  if (questions.length === 0) return null

  const activeQuestion =
    questions.find((q) => q.questionId === activeRequestId) ?? questions[0]
  const fields = activeQuestion.fields
  const rawFieldIdx = activeFieldIndexByQuestion[activeQuestion.questionId] ?? 0
  const activeFieldIdx =
    fields.length > 0 ? Math.max(0, Math.min(rawFieldIdx, fields.length - 1)) : 0
  const activeField = fields[activeFieldIdx]

  const mergedVals: Record<string, string | number | boolean> = {
    ...buildDefaultQuestionValues(activeQuestion),
    ...(drafts[activeQuestion.questionId] ?? {}),
  }

  const showGroupMessage =
    Boolean(activeQuestion.message?.trim()) &&
    (fields.length !== 1 || activeQuestion.message.trim() !== fields[0].label.trim())

  const setActiveFieldIdx = (nextIdx: number) => {
    setActiveFieldIndexByQuestion((prev) => ({
      ...prev,
      [activeQuestion.questionId]: nextIdx,
    }))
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
                      color: selected ? '#fff' : 'var(--desk-text-secondary)',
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
                        color: selected ? '#fff' : 'var(--desk-text-secondary)',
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
                <div className="text-[12.5px] font-medium" style={{ color: 'var(--desk-text-primary)' }}>
                  {activeField.label}
                  {activeField.required && (
                    <span style={{ color: 'var(--desk-danger)' }}> *</span>
                  )}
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

              {activeField.type === 'select' &&
              ((activeField.options && activeField.options.length > 0) || activeField.allowOther) ? (
                <div
                  role="radiogroup"
                  aria-label={activeField.label}
                  data-question-options={activeField.key}
                  className="flex flex-col gap-1.5"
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
                        onClick={() =>
                          onChangeField(activeQuestion.questionId, activeField.key, opt.value)
                        }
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
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-1.5">
              {fields.length > 1 && (
                <>
                  <button
                    type="button"
                    disabled={activeFieldIdx === 0}
                    onClick={() => setActiveFieldIdx(Math.max(0, activeFieldIdx - 1))}
                    className="desk-btn desk-btn-sm desk-pressable flex items-center gap-1"
                    style={{ opacity: activeFieldIdx === 0 ? 0.45 : 1 }}
                  >
                    <ChevronLeft size={12} />
                    <span>{l('上一题', 'Prev')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={activeFieldIdx >= fields.length - 1}
                    onClick={() =>
                      setActiveFieldIdx(Math.min(fields.length - 1, activeFieldIdx + 1))
                    }
                    className="desk-btn desk-btn-sm desk-pressable flex items-center gap-1"
                    style={{ opacity: activeFieldIdx >= fields.length - 1 ? 0.45 : 1 }}
                  >
                    <span>{l('下一题', 'Next')}</span>
                    <ChevronRight size={12} />
                  </button>
                </>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void onRespond(activeQuestion.questionId, 'decline')}
                className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
              >
                {l('拒绝', 'Decline')}
              </button>
              <button
                type="button"
                onClick={() => {
                  const missingOtherIdx = findMissingOtherFieldIndex(fields, mergedVals)
                  if (missingOtherIdx !== -1) {
                    setActiveFieldIdx(missingOtherIdx)
                    setOtherErrorKey(
                      `${activeQuestion.questionId}:${fields[missingOtherIdx].key}`
                    )
                    requestAnimationFrame(() => otherInputRef.current?.focus())
                    return
                  }
                  setOtherErrorKey(null)
                  void onRespond(
                    activeQuestion.questionId,
                    'accept',
                    normalizeQuestionValuesForSubmit(fields, mergedVals)
                  )
                }}
                className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
              >
                {l('提交', 'Submit')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
