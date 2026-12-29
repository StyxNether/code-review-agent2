import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Approval, ApprovalScope } from '@cra2/protocol';
import { toolLabel } from './ToolCard';

export interface ApprovalDecisionInput {
  allow: boolean;
  scope: ApprovalScope;
  reason?: string;
}

export interface ApprovalModalProps {
  approval: Approval;
  pendingCount: number;
  deciding: boolean;
  error?: string;
  fallbackCwd?: string;
  onDecision(input: ApprovalDecisionInput): void;
}

const RISK_LABELS: Record<string, string> = { low: '低风险', medium: '中风险', high: '高风险' };

function commandCwd(args: unknown): string | undefined {
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    const cwd = (args as Record<string, unknown>).cwd;
    if (typeof cwd === 'string' && cwd !== '') {
      return cwd;
    }
  }
  return undefined;
}

export function ApprovalModal({
  approval,
  pendingCount,
  deciding,
  error,
  fallbackCwd,
  onDecision,
}: ApprovalModalProps): ReactNode {
  const [reason, setReason] = useState('');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setReason('');
  }, [approval.id]);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const focusables = (): HTMLElement[] =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>('button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]') ??
          [],
      );
    focusables()[0]?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') {
        return;
      }
      const items = focusables();
      if (items.length === 0) {
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) {
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog?.addEventListener('keydown', onKeyDown);
    return () => {
      dialog?.removeEventListener('keydown', onKeyDown);
      previous?.focus?.();
    };
  }, [approval.id]);
  const cwd = commandCwd(approval.args) ?? fallbackCwd;
  const riskLabel = RISK_LABELS[approval.risk.level] ?? approval.risk.level;
  return (
    <div className="modal-backdrop" data-testid="approval-modal">
      <div
        className="modal approval-modal"
        role="dialog"
        aria-modal="true"
        aria-label="需要审批"
        ref={dialogRef}
      >
        <div className="modal-head">
          <h2>
            需要审批：{toolLabel(approval.tool)}（{approval.tool}）
          </h2>
          <span className={`badge risk-${approval.risk.level}`}>{riskLabel}</span>
        </div>
        {pendingCount > 1 && <div className="modal-queue">还有 {pendingCount - 1} 个待审批请求排队</div>}
        <div className="approval-section">
          <div className="field-label">目的</div>
          <div className="field-value">{approval.purpose ?? '（模型未提供目的说明）'}</div>
        </div>
        {approval.command !== undefined && (
          <div className="approval-section">
            <div className="field-label">命令</div>
            <pre className="command-preview">{approval.command}</pre>
          </div>
        )}
        {cwd !== undefined && (
          <div className="approval-section">
            <div className="field-label">工作目录</div>
            <code>{cwd}</code>
          </div>
        )}
        <div className="approval-section">
          <div className="field-label">风险原因</div>
          <ul className="risk-reasons">
            {approval.risk.reasons.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        {approval.preview !== undefined && (
          <div className="approval-section">
            <div className="field-label">预览</div>
            <pre className="diff-preview">{approval.preview.content}</pre>
          </div>
        )}
        <div className="approval-section">
          <label className="field-label" htmlFor="approval-reason">
            拒绝原因（可选，会返回给模型）
          </label>
          <textarea
            id="approval-reason"
            className="input"
            rows={2}
            value={reason}
            placeholder="例如：不要修改这个文件"
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
        {error !== undefined && error !== '' && (
          <div className="alert error" role="alert">
            {error}
          </div>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="btn primary"
            data-testid="approval-allow"
            disabled={deciding}
            onClick={() => onDecision({ allow: true, scope: 'once' })}
          >
            本次允许
          </button>
          <button
            type="button"
            className="btn"
            data-testid="approval-allow-session"
            disabled={deciding}
            onClick={() => onDecision({ allow: true, scope: 'session_pattern' })}
          >
            本会话允许同类
          </button>
          <button
            type="button"
            className="btn danger"
            data-testid="approval-deny"
            disabled={deciding}
            onClick={() =>
              onDecision({
                allow: false,
                scope: 'once',
                ...(reason.trim() !== '' ? { reason: reason.trim() } : {}),
              })
            }
          >
            拒绝
          </button>
          {deciding && <span className="muted">处理中…</span>}
        </div>
        <div className="modal-footnote">
          审批将持久化；刷新或重连页面后仍可处理。超时未处理将自动过期并拒绝（{Math.round(approval.timeoutMs / 1000)} 秒）。
        </div>
      </div>
    </div>
  );
}
