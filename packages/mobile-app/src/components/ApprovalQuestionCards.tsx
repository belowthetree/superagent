import React, { useRef, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, ExternalLink, HelpCircle, ShieldAlert } from 'lucide-react'
import {
  QUESTION_OTHER_OPTION_VALUE,
  buildDefaultQuestionValues,
  findInvalidMultiselectFieldIndex,
  findMissingOtherFieldIndex,
  getQuestionOtherTextDraftKey,
  isQuestionFieldAnswered,
  normalizeQuestionValuesForSubmit,
  type AgentApprovalDecision,
  type AgentApprovalRequest,
  type AgentQuestionField,
  type AgentQuestionRequest,
  type AgentQuestionResponse,
  type AgentQuestionValue,
} from '@superagent/shared'
import { isSafeExternalHttpUrl } from '../lib/network-policy'

function getFieldTabLabel(field: AgentQuestionField, index: number): string {
  const raw = (field.header?.trim() || field.label.trim() || field.key || `Q${index + 1}`).replace(
    /\s+/g,
    ' '
  )
  return raw.length > 14 ? `${raw.slice(0, 14)}…` : raw
}

export const ApprovalCard: React.FC<{
  approval: AgentApprovalRequest
  onRespond: (approvalId: string, decision: AgentApprovalDecision) => Promise<void>
}> = ({ approval, onRespond }) => {
  const [busy, setBusy] = useState(false)

  const handle = async (decision: AgentApprovalDecision) => {
    setBusy(true)
    try {
      await onRespond(approval.approvalId, decision)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="m-card p-3 flex flex-col gap-2"
      style={{ borderColor: 'var(--desk-warning)' }}
    >
      <div className="flex items-center gap-2">
        <ShieldAlert size={15} style={{ color: 'var(--desk-warning)' }} />
        <span className="font-semibold text-[13px] truncate flex-1">
          审批请求：{approval.toolName}
        </span>
        <span
          className={`m-chip ${
            approval.risk === 'dangerous' ? 'm-chip-danger' : 'm-chip-warning'
          }`}
        >
          {approval.risk}
        </span>
      </div>
      <div className="text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
        {approval.summary}
      </div>
      <pre
        className="text-[11px] font-mono rounded-lg p-2 m-0 overflow-x-auto max-h-[120px]"
        style={{ background: 'var(--desk-code-bg)' }}
      >
        {JSON.stringify(approval.args, null, 2)}
      </pre>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handle('allow-once')}
          className="m-btn m-btn-primary text-[12px] flex-1"
        >
          允许本次
        </button>
        {approval.allowSessionOption && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handle('allow-session')}
            className="m-btn text-[12px] flex-1"
          >
            本会话放行
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => void handle('deny')}
          className="m-btn m-btn-danger text-[12px] flex-1"
        >
          拒绝
        </button>
      </div>
    </div>
  )
}

export const QuestionCard: React.FC<{
  question: AgentQuestionRequest
  onRespond: (questionId: string, response: AgentQuestionResponse) => Promise<void>
  draftValues?: Record<string, AgentQuestionValue>
  onChangeDraft?: (key: string, value: AgentQuestionValue) => void
}> = ({ question, onRespond, draftValues, onChangeDraft }) => {
  const [busy, setBusy] = useState(false)
  const [localValues, setLocalValues] = useState<Record<string, AgentQuestionValue>>(() =>
    buildDefaultQuestionValues(question)
  )
  const [activeFieldIdx, setActiveFieldIdx] = useState(0)
  const [otherErrorKey, setOtherErrorKey] = useState<string | null>(null)
  const [multiselectErrorKey, setMultiselectErrorKey] = useState<string | null>(null)
  const otherInputRef = useRef<HTMLInputElement | null>(null)

  const values: Record<string, AgentQuestionValue> = {
    ...buildDefaultQuestionValues(question),
    ...(draftValues ?? localValues),
  }

  const updateField = (key: string, value: AgentQuestionValue) => {
    if (onChangeDraft) {
      onChangeDraft(key, value)
    } else {
      setLocalValues((prev) => ({ ...prev, [key]: value }))
    }
  }

  const submit = async (action: AgentQuestionResponse['action']) => {
    if (action === 'accept') {
      const missingOtherIdx = findMissingOtherFieldIndex(question.fields, values)
      if (missingOtherIdx !== -1) {
        setActiveFieldIdx(missingOtherIdx)
        setOtherErrorKey(`${question.questionId}:${question.fields[missingOtherIdx].key}`)
        requestAnimationFrame(() => otherInputRef.current?.focus())
        return
      }
      const invalidMultiIdx = findInvalidMultiselectFieldIndex(question.fields, values)
      if (invalidMultiIdx !== -1) {
        setActiveFieldIdx(invalidMultiIdx)
        setMultiselectErrorKey(`${question.questionId}:${question.fields[invalidMultiIdx].key}`)
        return
      }
      setOtherErrorKey(null)
      setMultiselectErrorKey(null)
    }
    setBusy(true)
    try {
      await onRespond(
        question.questionId,
        action === 'accept'
          ? { action, content: normalizeQuestionValuesForSubmit(question.fields, values) }
          : { action }
      )
    } finally {
      setBusy(false)
    }
  }

  const fields = question.fields
  const safeFieldIdx =
    fields.length > 0 ? Math.max(0, Math.min(activeFieldIdx, fields.length - 1)) : 0
  const activeField = fields[safeFieldIdx]
  const showGroupMessage =
    Boolean(question.message?.trim()) &&
    (fields.length !== 1 || question.message.trim() !== fields[0].label.trim())

  return (
    <div className="m-card p-3 flex flex-col gap-2.5" style={{ borderColor: 'var(--desk-accent)' }}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <HelpCircle size={15} style={{ color: 'var(--desk-accent)' }} />
          <span className="font-semibold text-[13px]">Agent 提问</span>
        </div>
        {fields.length > 1 && (
          <span
            className="tabular-nums text-[10.5px] px-2 py-0.5 rounded-full"
            style={{ background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }}
          >
            {safeFieldIdx + 1} / {fields.length}
          </span>
        )}
      </div>

      {showGroupMessage && (
        <div className="text-[12.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
          {question.message}
        </div>
      )}

      {question.mode === 'url' && question.url && (
        isSafeExternalHttpUrl(question.url) ? (
          <a
            href={question.url}
            target="_blank"
            rel="noopener noreferrer"
            className="m-btn text-[12px]"
          >
            <ExternalLink size={13} />
            打开链接
          </a>
        ) : (
          <div className="text-[11.5px] px-2 py-1 rounded-lg" style={{ background: 'var(--desk-danger-soft)', color: 'var(--desk-danger)' }}>
            已拦截不安全链接协议
          </div>
        )
      )}

      {fields.length > 1 && (
        <div
          role="tablist"
          aria-label="问题列表"
          data-question-field-tabs="true"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          {fields.map((field, idx) => {
            const selected = idx === safeFieldIdx
            const answered = isQuestionFieldAnswered(field, values[field.key], values)
            return (
              <button
                key={field.key}
                type="button"
                role="tab"
                aria-selected={selected}
                data-question-field-tab={field.key}
                onClick={() => setActiveFieldIdx(idx)}
                className="shrink-0 px-2.5 py-1.5 rounded-lg text-[11.5px] font-medium flex items-center gap-1.5"
                style={{
                  background: selected ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
                  color: selected ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
                  border: selected
                    ? '1px solid var(--desk-accent)'
                    : '1px solid var(--desk-separator)',
                }}
              >
                <span className="truncate max-w-[120px]">
                  {idx + 1}. {getFieldTabLabel(field, idx)}
                </span>
                {answered && (
                  <Check size={11} className="shrink-0" style={{ color: 'var(--desk-success)' }} />
                )}
              </button>
            )
          })}
        </div>
      )}

      {activeField && (
        <div className="flex flex-col gap-1.5 text-[12px]">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="font-medium">
              {activeField.label}
              {activeField.required ? <span style={{ color: 'var(--desk-danger)' }}> *</span> : null}
            </div>
            {activeField.type === 'multiselect' &&
              (() => {
                const rawArr = Array.isArray(values[activeField.key])
                  ? (values[activeField.key] as string[])
                  : []
                const selectedCount = new Set(rawArr).size
                return (
                  <>
                    <span className="m-chip">多选</span>
                    {selectedCount > 0 && (
                      <span
                        className="tabular-nums text-[11px]"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {activeField.maxItems !== undefined
                          ? `已选 ${selectedCount}/${activeField.maxItems}`
                          : `已选 ${selectedCount} 项`}
                      </span>
                    )}
                  </>
                )
              })()}
          </div>
          {activeField.description && (
            <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {activeField.description}
            </span>
          )}
          {activeField.type === 'multiselect' &&
          ((activeField.options && activeField.options.length > 0) || activeField.allowOther) ? (
            (() => {
              const currentList = Array.isArray(values[activeField.key])
                ? Array.from(new Set(values[activeField.key] as string[]))
                : []
              const maxItems = activeField.maxItems
              const atMax = maxItems !== undefined && maxItems > 0 && currentList.length >= maxItems
              const showMultiselectError =
                multiselectErrorKey === `${question.questionId}:${activeField.key}`
              const minRequired =
                typeof activeField.minItems === 'number' && activeField.minItems > 0
                  ? activeField.minItems
                  : 1
              const toggleValue = (val: string) => {
                const already = currentList.includes(val)
                if (!already && atMax) return
                const nextList = already
                  ? currentList.filter((v) => v !== val)
                  : [...currentList, val]
                updateField(activeField.key, nextList)
                setMultiselectErrorKey(null)
                if (val === QUESTION_OTHER_OPTION_VALUE) {
                  setOtherErrorKey(null)
                  if (!already) {
                    requestAnimationFrame(() => otherInputRef.current?.focus())
                  }
                }
              }
              return (
                <div className="flex flex-col gap-1.5">
                  <div
                    role="group"
                    aria-label={activeField.label}
                    data-question-options={activeField.key}
                    data-question-multiselect="true"
                    className="flex flex-col gap-1.5"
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
                          className="w-full text-left rounded-lg px-3 py-2 flex items-start gap-2.5"
                          style={{
                            background: selected
                              ? 'var(--desk-accent-soft)'
                              : 'var(--desk-bg-control)',
                            border: selected
                              ? '1px solid var(--desk-accent)'
                              : '1px solid var(--desk-separator)',
                            color: 'var(--desk-text-primary)',
                            ...(disabled ? { opacity: 0.5 } : {}),
                          }}
                        >
                          <span
                            className="m-option-check mt-0.5 w-4 h-4 shrink-0 flex items-center justify-center"
                            data-active={selected}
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
                        const otherText = String(values[otherDraftKey] ?? '')
                        const showOtherError =
                          otherErrorKey === `${question.questionId}:${activeField.key}`
                        const otherLabel = activeField.otherLabel?.trim() || '其他'
                        return (
                          <div
                            className="w-full rounded-lg"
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
                              ...(otherDisabled ? { opacity: 0.5 } : {}),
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
                            >
                              <span
                                className="m-option-check mt-0.5 w-4 h-4 shrink-0 flex items-center justify-center"
                                data-active={otherSelected}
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
                                    {activeField.otherPlaceholder || '添加自定义回答'}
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
                                  placeholder={activeField.otherPlaceholder || '请输入自定义回答…'}
                                  onChange={(e) => {
                                    const nextVal = e.target.value
                                    updateField(otherDraftKey, nextVal)
                                    if (showOtherError && nextVal.trim().length > 0) {
                                      setOtherErrorKey(null)
                                    }
                                    if (showMultiselectError && nextVal.trim().length > 0) {
                                      setMultiselectErrorKey(null)
                                    }
                                  }}
                                  className="m-field w-full"
                                />
                                {showOtherError && (
                                  <span
                                    className="text-[11px]"
                                    style={{ color: 'var(--desk-danger)' }}
                                    data-question-other-error={activeField.key}
                                  >
                                    请输入自定义回答，或取消勾选该项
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
                      请至少选择 {minRequired} 项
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
              className="flex flex-col gap-1.5"
            >
              {(activeField.options ?? []).map((opt) => {
                const selected = String(values[activeField.key] ?? '') === opt.value
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-question-option-value={opt.value}
                    onClick={() => {
                      updateField(activeField.key, opt.value)
                      setOtherErrorKey(null)
                    }}
                    className="w-full text-left rounded-lg px-3 py-2 flex items-start gap-2.5"
                    style={{
                      background: selected ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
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
                      <span className="text-[12px] font-medium break-words">{opt.label}</span>
                      {opt.description && (
                        <span className="text-[11px] break-words" style={{ color: 'var(--desk-text-secondary)' }}>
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
                    String(values[activeField.key] ?? '') === QUESTION_OTHER_OPTION_VALUE
                  const otherDraftKey = getQuestionOtherTextDraftKey(activeField.key)
                  const otherText = String(values[otherDraftKey] ?? '')
                  const showOtherError =
                    otherErrorKey === `${question.questionId}:${activeField.key}`
                  const otherLabel = activeField.otherLabel?.trim() || '其他'
                  return (
                    <div
                      className="w-full rounded-lg"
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
                          updateField(activeField.key, QUESTION_OTHER_OPTION_VALUE)
                          setOtherErrorKey(null)
                          requestAnimationFrame(() => otherInputRef.current?.focus())
                        }}
                        className="w-full text-left px-3 py-2 flex items-start gap-2.5"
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
                              {activeField.otherPlaceholder || '输入自定义回答'}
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
                            placeholder={activeField.otherPlaceholder || '请输入自定义回答…'}
                            onChange={(e) => {
                              const nextVal = e.target.value
                              updateField(otherDraftKey, nextVal)
                              if (showOtherError && nextVal.trim().length > 0) {
                                setOtherErrorKey(null)
                              }
                            }}
                            className="m-field w-full"
                          />
                          {showOtherError && (
                            <span
                              className="text-[11px]"
                              style={{ color: 'var(--desk-danger)' }}
                              data-question-other-error={activeField.key}
                            >
                              请输入自定义回答，或选择其他选项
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
                { value: true, label: '是' },
                { value: false, label: '否' },
              ].map((opt) => {
                const selected = Boolean(values[activeField.key]) === opt.value
                return (
                  <button
                    key={String(opt.value)}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-question-option-value={String(opt.value)}
                    onClick={() => updateField(activeField.key, opt.value)}
                    className="rounded-lg px-3 py-2 flex items-center gap-2"
                    style={{
                      background: selected ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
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
          ) : activeField.type === 'number' ? (
            <input
              type="number"
              value={
                typeof values[activeField.key] === 'number' &&
                !Number.isFinite(values[activeField.key] as number)
                  ? ''
                  : String(values[activeField.key] ?? '')
              }
              onChange={(e) => {
                const raw = e.target.value
                if (raw === '' || raw === '-' || raw.endsWith('.')) {
                  updateField(activeField.key, raw)
                } else {
                  const parsed = Number(raw)
                  updateField(activeField.key, Number.isFinite(parsed) ? parsed : raw)
                }
              }}
              className="m-field"
            />
          ) : (
            <input
              type="text"
              value={String(values[activeField.key] ?? '')}
              onChange={(e) => updateField(activeField.key, e.target.value)}
              className="m-field"
            />
          )}
        </div>
      )}

      {fields.length > 1 && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={safeFieldIdx === 0}
            onClick={() => setActiveFieldIdx(Math.max(0, safeFieldIdx - 1))}
            className="m-btn text-[11.5px] py-1 flex items-center gap-1"
            style={{ opacity: safeFieldIdx === 0 ? 0.45 : 1 }}
          >
            <ChevronLeft size={13} />
            上一题
          </button>
          <button
            type="button"
            disabled={safeFieldIdx >= fields.length - 1}
            onClick={() => setActiveFieldIdx(Math.min(fields.length - 1, safeFieldIdx + 1))}
            className="m-btn text-[11.5px] py-1 flex items-center gap-1"
            style={{ opacity: safeFieldIdx >= fields.length - 1 ? 0.45 : 1 }}
          >
            下一题
            <ChevronRight size={13} />
          </button>
        </div>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void submit('accept')}
          className="m-btn m-btn-primary text-[12px] flex-1"
        >
          确认
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void submit('decline')}
          className="m-btn text-[12px] flex-1"
        >
          跳过
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void submit('cancel')}
          className="m-btn text-[12px]"
        >
          取消
        </button>
      </div>
    </div>
  )
}

export const QuestionTabsGroup: React.FC<{
  questions: readonly AgentQuestionRequest[]
  onRespond: (questionId: string, response: AgentQuestionResponse) => Promise<void>
}> = ({ questions, onRespond }) => {
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null)
  const [draftsById, setDraftsById] = useState<
    Record<string, Record<string, AgentQuestionValue>>
  >({})

  if (questions.length === 0) return null

  const activeQuestion =
    questions.find((q) => q.questionId === activeRequestId) ?? questions[0]

  const handleRespond = async (questionId: string, response: AgentQuestionResponse) => {
    await onRespond(questionId, response)
    setDraftsById((prev) => {
      if (!(questionId in prev)) return prev
      const next = { ...prev }
      delete next[questionId]
      return next
    })
  }

  return (
    <div className="flex flex-col gap-2">
      {questions.length > 1 && (
        <div
          role="tablist"
          aria-label="待回答的提问"
          data-question-request-tabs="true"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          {questions.map((q, idx) => {
            const selected = q.questionId === activeQuestion.questionId
            const rawLabel = (q.message?.trim() || `提问 ${idx + 1}`).replace(/\s+/g, ' ')
            const shortLabel = rawLabel.length > 14 ? `${rawLabel.slice(0, 14)}…` : rawLabel
            return (
              <button
                key={q.questionId}
                type="button"
                role="tab"
                aria-selected={selected}
                data-question-request-tab={q.questionId}
                onClick={() => setActiveRequestId(q.questionId)}
                className="shrink-0 px-2.5 py-1.5 rounded-lg text-[11.5px] font-medium flex items-center gap-1.5"
                style={{
                  background: selected ? 'var(--desk-accent)' : 'var(--desk-bg-control)',
                  color: selected ? 'var(--desk-text-on-accent)' : 'var(--desk-text-secondary)',
                  border: selected
                    ? '1px solid var(--desk-accent)'
                    : '1px solid var(--desk-separator)',
                }}
              >
                <span>提问 {idx + 1}</span>
                <span className="truncate max-w-[110px]">{shortLabel}</span>
              </button>
            )
          })}
        </div>
      )}
      <QuestionCard
        key={activeQuestion.questionId}
        question={activeQuestion}
        draftValues={draftsById[activeQuestion.questionId]}
        onChangeDraft={(key, value) =>
          setDraftsById((prev) => ({
            ...prev,
            [activeQuestion.questionId]: {
              ...buildDefaultQuestionValues(activeQuestion),
              ...(prev[activeQuestion.questionId] ?? {}),
              [key]: value,
            },
          }))
        }
        onRespond={handleRespond}
      />
    </div>
  )
}
