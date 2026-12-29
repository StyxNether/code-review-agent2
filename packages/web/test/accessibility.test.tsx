import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Approval } from '@cra2/protocol';
import { ApprovalModal } from '../src/components/ApprovalModal';

const APPROVAL: Approval = {
  id: 'appr_1',
  sessionId: 'sess_1',
  runId: 'run_1',
  toolCallId: 'call_1',
  tool: 'write_file',
  args: { path: 'a.txt', cwd: '/work' },
  purpose: '示例写入目的',
  preview: { kind: 'diff', content: '+hello' },
  risk: { level: 'medium', reasons: ['写入工作区文件需要确认'] },
  status: 'pending',
  createdAt: '2026-12-30T00:00:00.000Z',
  timeoutMs: 60_000,
};

function renderModal(extra: Partial<Parameters<typeof ApprovalModal>[0]> = {}): string {
  return renderToStaticMarkup(
    <ApprovalModal
      approval={APPROVAL}
      pendingCount={2}
      deciding={false}
      fallbackCwd="/work"
      onDecision={() => undefined}
      {...extra}
    />,
  );
}

describe('ApprovalModal accessibility', () => {
  it('labels the modal dialog through its heading', () => {
    const html = renderModal({ onClose: () => undefined });
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('data-testid="approval-dialog"');
    expect(html).toContain('tabindex="-1"');
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(labelledBy).not.toBe('');
    expect(html).toContain(`<h2 id="${labelledBy}">需要审批：写入文件（write_file）</h2>`);
    expect(html).not.toContain('aria-label="需要审批"');
  });

  it('renders a dismiss control only when closing is supported', () => {
    const withClose = renderModal({ onClose: () => undefined });
    expect(withClose).toContain('data-testid="approval-dismiss"');
    expect(withClose).toContain('aria-label="稍后处理审批"');

    const withoutClose = renderModal();
    expect(withoutClose).not.toContain('data-testid="approval-dismiss"');
    expect(withoutClose).not.toContain('稍后处理');
  });

  it('announces progress and errors with status/alert roles', () => {
    const deciding = renderModal({ deciding: true });
    expect(deciding).toContain('role="status"');
    expect(deciding).toContain('处理中…');

    const withError = renderModal({ error: '审批已过期' });
    expect(withError).toContain('role="alert"');
    expect(withError).toContain('审批已过期');
  });

  it('keeps approval context readable for keyboard and screen-reader users', () => {
    const html = renderModal();
    expect(html).toContain('示例写入目的');
    expect(html).toContain('写入工作区文件需要确认');
    expect(html).toContain('本次允许');
    expect(html).toContain('本会话允许同类');
    expect(html).toContain('拒绝');
  });
});
