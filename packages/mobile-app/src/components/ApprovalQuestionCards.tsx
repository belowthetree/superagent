import React, { useState } from 'react'
import { ExternalLink, HelpCircle, ShieldAlert } from 'lucide-react'
import type {
  AgentApprovalDecision,
  AgentApprovalRequest,
  AgentQuestionRequest,
  AgentQuestionResponse,
} from '@superagent/shared'
import { isSafeExternalHttpUrl } from '../lib/network-policy'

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
}> = ({ question, onRespond }) => {
  const [busy, setBusy] = useState(false)
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() => {
    const init: Record<string, string | number | boolean> = {}
    for (const f of question.fields) {
      if (f.defaultValue !== undefined) init[f.key] = f.defaultValue
      else if (f.type === 'boolean') init[f.key] = false
      else if (f.type === 'number') init[f.key] = 0
      else if (f.type === 'select' && f.options?.[0]) init[f.key] = f.options[0].value
      else init[f.key] = ''
    }
    return init
  })

  const submit = async (action: AgentQuestionResponse['action']) => {
    setBusy(true)
    try {
      await onRespond(
        question.questionId,
        action === 'accept' ? { action, content: values } : { action }
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="m-card p-3 flex flex-col gap-2.5" style={{ borderColor: 'var(--desk-accent)' }}>
      <div className="flex items-center gap-2">
        <HelpCircle size={15} style={{ color: 'var(--desk-accent)' }} />
        <span className="font-semibold text-[13px]">Agent 提问</span>
      </div>
      <div className="text-[12.5px]">{question.message}</div>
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
      {question.fields.map((field) => (
        <label key={field.key} className="flex flex-col gap-1 text-[12px]">
          <span style={{ color: 'var(--desk-text-secondary)' }}>
            {field.label}
            {field.required ? ' *' : ''}
          </span>
          {field.type === 'boolean' ? (
            <input
              type="checkbox"
              checked={Boolean(values[field.key])}
              onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.checked }))}
            />
          ) : field.type === 'select' && field.options ? (
            <select
              value={String(values[field.key] ?? '')}
              onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
              className="m-field"
            >
              {field.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : field.type === 'number' ? (
            <input
              type="number"
              value={Number(values[field.key] ?? 0)}
              onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: Number(e.target.value) }))}
              className="m-field"
            />
          ) : (
            <input
              type="text"
              value={String(values[field.key] ?? '')}
              onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
              className="m-field"
            />
          )}
          {field.description && (
            <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {field.description}
            </span>
          )}
        </label>
      ))}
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
