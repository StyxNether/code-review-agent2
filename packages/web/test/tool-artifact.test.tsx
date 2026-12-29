import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ToolCall } from '@cra2/protocol';
import { ApiClientError } from '../src/api';
import {
  TOOL_PREVIEW_MAX_CHARS,
  hasFullOutputArtifact,
  isPreviewableToolArtifactId,
  sanitizeToolOutputText,
  toolArtifactErrorMessage,
  toolArtifactFilename,
  truncateArtifactPreview,
} from '../src/tool-artifact';
import { ToolCard } from '../src/components/ToolCard';
import { ToolOutputModal, type ToolOutputModalState } from '../src/components/ToolOutputModal';
import type { ToolEventView } from '../src/state';

const CALL: ToolCall = {
  id: 'call_1',
  name: 'read_file',
  args: { path: 'big.txt' },
};

function completedEvent(overrides: Partial<ToolEventView> = {}): ToolEventView {
  return {
    toolCallId: 'call_1',
    tool: 'read_file',
    argsSummary: 'path=big.txt',
    status: 'completed',
    ok: true,
    durationMs: 12,
    truncated: true,
    preview: '预览内容',
    fullOutputPath: '/srv/cra2-data/artifacts/sess_1/call_1.txt',
    ...overrides,
  };
}

describe('tool artifact helpers', () => {
  it('detects full-output artifacts only on completed events with a marker', () => {
    expect(hasFullOutputArtifact(completedEvent())).toBe(true);
    expect(hasFullOutputArtifact(completedEvent({ fullOutputPath: undefined }))).toBe(false);
    expect(hasFullOutputArtifact(completedEvent({ fullOutputPath: '' }))).toBe(false);
    expect(hasFullOutputArtifact(completedEvent({ status: 'started' }))).toBe(false);
    expect(hasFullOutputArtifact(undefined)).toBe(false);
  });

  it('truncates long previews without splitting surrogate pairs', () => {
    expect(truncateArtifactPreview('short', 10)).toEqual({
      text: 'short',
      truncated: false,
      totalChars: 5,
    });
    const long = `${'a'.repeat(10)}tail`;
    expect(truncateArtifactPreview(long, 10)).toEqual({
      text: 'a'.repeat(10),
      truncated: true,
      totalChars: 14,
    });
    const emoji = `${'a'.repeat(9)}😀tail`;
    const preview = truncateArtifactPreview(emoji, 10);
    expect(preview.truncated).toBe(true);
    expect(preview.text).toBe('a'.repeat(9));
    expect(preview.text.length).toBeLessThanOrEqual(10);
    expect(truncateArtifactPreview('x'.repeat(20), 0)).toEqual({
      text: '',
      truncated: true,
      totalChars: 20,
    });
  });

  it('builds safe download filenames', () => {
    expect(toolArtifactFilename('call_1')).toBe('call_1.txt');
    expect(toolArtifactFilename('sess-2_A')).toBe('sess-2_A.txt');
    expect(toolArtifactFilename('../evil/path.txt')).toBe('evil_path_txt.txt');
    expect(toolArtifactFilename('..')).toBe('tool-output.txt');
    expect(toolArtifactFilename('call/1\\2')).toBe('call_1_2.txt');
    expect(toolArtifactFilename('a'.repeat(200))).toBe(`${'a'.repeat(120)}.txt`);
  });

  it('detects only ids that the writer stores verbatim and the endpoint accepts', () => {
    expect(isPreviewableToolArtifactId('sess_abc-123')).toBe(true);
    expect(isPreviewableToolArtifactId('call_1')).toBe(true);
    expect(isPreviewableToolArtifactId('a')).toBe(true);
    expect(isPreviewableToolArtifactId('a'.repeat(120))).toBe(true);
    expect(isPreviewableToolArtifactId('a'.repeat(121))).toBe(false);
    expect(isPreviewableToolArtifactId('_call_1')).toBe(false);
    expect(isPreviewableToolArtifactId('call_1_')).toBe(false);
    expect(isPreviewableToolArtifactId('call.1')).toBe(false);
    expect(isPreviewableToolArtifactId('call/1')).toBe(false);
    expect(isPreviewableToolArtifactId('')).toBe(false);
  });

  it('redacts app-authored artifact status lines from displayed tool output', () => {
    const text = [
      '命令：node big.js',
      '--- stdout ---',
      'ok',
      '完整输出已落盘：/srv/cra2-data/artifacts/sess_1/call_1.txt',
    ].join('\n');
    const sanitized = sanitizeToolOutputText(text, 'run_command');
    expect(sanitized).toContain('完整输出已落盘（服务器路径已隐藏）');
    expect(sanitized).not.toContain('/srv/cra2-data');
    expect(sanitizeToolOutputText('没有路径的普通输出', 'run_command')).toBe('没有路径的普通输出');
  });

  it('redacts apply_patch journal paths on both success and failure results', () => {
    const success =
      '已应用补丁：1 个文件（a.ts）；恢复日志：/srv/cra2-data/artifacts/patch-journals/journal_1.json';
    const successOut = sanitizeToolOutputText(success, 'apply_patch');
    expect(successOut).toContain('已应用补丁：1 个文件（a.ts）');
    expect(successOut).toContain('恢复日志已保存（服务器路径已隐藏）');
    expect(successOut).not.toContain('/srv/cra2-data');
    expect(successOut).not.toContain('patch-journals');
    expect(successOut).not.toContain('journal_1.json');

    const failure =
      'apply_patch 提交失败：写入失败。已提交 0 个文件，已回滚 0 个，失败 1 个。恢复日志：C:\\Users\\demo\\.cra2\\artifacts\\patch-journals\\journal_2.json';
    const failureOut = sanitizeToolOutputText(failure, 'apply_patch');
    expect(failureOut).toContain('apply_patch 提交失败：写入失败');
    expect(failureOut).toContain('恢复日志已保存（服务器路径已隐藏）');
    expect(failureOut).not.toContain('C:\\Users\\demo');
    expect(failureOut).not.toContain('patch-journals');
    expect(failureOut).not.toContain('journal_2.json');
  });

  it('leaves ordinary tool output text that merely contains those phrases untouched', () => {
    const source = "const s = '恢复日志：' + id;\nconst t = '完整输出已落盘：/srv/x';";
    expect(sanitizeToolOutputText(source, 'read_file')).toBe(source);
    // Wrong tool for the pattern.
    expect(sanitizeToolOutputText('恢复日志：/srv/cra2-data/artifacts/patch-journals/a.json', 'run_command')).toBe(
      '恢复日志：/srv/cra2-data/artifacts/patch-journals/a.json',
    );
    expect(sanitizeToolOutputText('完整输出已落盘：/srv/cra2-data/artifacts/s/c.txt', 'apply_patch')).toBe(
      '完整输出已落盘：/srv/cra2-data/artifacts/s/c.txt',
    );
    // Not an absolute path after the colon: not an app-authored status line.
    expect(sanitizeToolOutputText('恢复日志：见 logs/output.txt', 'apply_patch')).toBe(
      '恢复日志：见 logs/output.txt',
    );
    expect(sanitizeToolOutputText("完整输出已落盘：' + path", 'run_command')).toBe(
      "完整输出已落盘：' + path",
    );
  });

  it('maps API and unexpected errors to readable messages', () => {
    expect(
      toolArtifactErrorMessage(new ApiClientError(404, 'artifact_not_found', '完整输出不存在或已不可用')),
    ).toBe('完整输出不存在或已不可用');
    expect(toolArtifactErrorMessage(new Error('网络请求失败'))).toBe('网络请求失败');
    expect(toolArtifactErrorMessage(new Error(''))).toBe('完整输出加载失败，请稍后重试');
    expect(toolArtifactErrorMessage(null)).toBe('完整输出加载失败，请稍后重试');
  });
});

describe('ToolCard artifact entry', () => {
  it('shows preview/download entries for completed truncated events without leaking the server path', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        sessionId="sess_1"
        call={CALL}
        event={completedEvent({ preview: undefined })}
        resultContent="截断后的结果"
      />,
    );
    expect(html).toContain('查看完整输出');
    expect(html).toContain('下载');
    expect(html).toContain('data-testid="tool-artifact-preview"');
    expect(html).toContain('data-testid="tool-artifact-download"');
    expect(html).toContain('截断后的结果');
    // The marker is only used to decide availability; the absolute server
    // path must never be rendered anywhere on the page.
    expect(html).not.toContain('/srv/cra2-data');
    expect(html).not.toContain('artifacts/sess_1');
    expect(html).not.toContain('call_1.txt');
    expect(html).not.toContain('fullOutputPath');
  });

  it('does not render a server artifact path embedded in truncated run_command results', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        sessionId="sess_1"
        call={{ ...CALL, name: 'run_command' }}
        event={completedEvent({ preview: undefined, tool: 'run_command' })}
        resultContent={'命令：node big.js\n完整输出已落盘：/srv/cra2-data/artifacts/sess_1/call_1.txt'}
      />,
    );
    expect(html).toContain('完整输出已落盘（服务器路径已隐藏）');
    expect(html).not.toContain('/srv/cra2-data');
    expect(html).not.toContain('call_1.txt');
  });

  it('does not render apply_patch recovery-log paths in tool card output', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        sessionId="sess_1"
        call={{ ...CALL, name: 'apply_patch' }}
        event={completedEvent({ preview: undefined, tool: 'apply_patch' })}
        resultContent={
          '已应用补丁：1 个文件（a.ts）；恢复日志：/srv/cra2-data/artifacts/patch-journals/journal_1.json'
        }
      />,
    );
    expect(html).toContain('已应用补丁：1 个文件（a.ts）');
    expect(html).toContain('恢复日志已保存（服务器路径已隐藏）');
    expect(html).not.toContain('/srv/cra2-data');
    expect(html).not.toContain('patch-journals');
    expect(html).not.toContain('journal_1.json');
  });

  it('keeps ordinary read_file content containing similar phrases intact', () => {
    const source = "const s = '恢复日志：' + id;";
    const html = renderToStaticMarkup(
      <ToolCard
        sessionId="sess_1"
        call={CALL}
        event={completedEvent({ preview: undefined })}
        resultContent={source}
      />,
    );
    expect(html).toContain('const s =');
    expect(html).toContain('恢复日志：');
    expect(html).not.toContain('服务器路径已隐藏');
  });

  it('hides artifact entries when the tool call id cannot be addressed by the endpoint', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        sessionId="sess_1"
        call={{ ...CALL, id: 'call.bad' }}
        event={completedEvent({ fullOutputPath: '/srv/cra2-data/artifacts/sess_1/call.bad.txt' })}
        resultContent="截断后的结果"
      />,
    );
    expect(html).toContain('data-testid="tool-artifact-unavailable"');
    expect(html).not.toContain('tool-artifact-preview');
    expect(html).not.toContain('tool-artifact-download');
    expect(html).not.toContain('/srv/cra2-data');
    expect(html).not.toContain('call.bad.txt');

    for (const id of ['_call_1', 'call_1_', 'a'.repeat(121)]) {
      const hidden = renderToStaticMarkup(
        <ToolCard sessionId="sess_1" call={{ ...CALL, id }} event={completedEvent()} />,
      );
      expect(hidden, id).not.toContain('tool-artifact-preview');
      expect(hidden, id).toContain('tool-artifact-unavailable');
    }
  });

  it('hides artifact entries when output is not truncated or no artifact marker exists', () => {
    const cases = [
      { event: undefined, resultContent: 'small' },
      { event: completedEvent({ fullOutputPath: undefined }), resultContent: 'small' },
      { event: completedEvent({ fullOutputPath: '', truncated: true }), resultContent: 'small' },
      { event: completedEvent({ status: 'started', ok: undefined }), resultContent: 'small' },
    ];
    for (const entry of cases) {
      const html = renderToStaticMarkup(
        <ToolCard sessionId="sess_1" call={CALL} event={entry.event} resultContent={entry.resultContent} />,
      );
      expect(html).not.toContain('查看完整输出');
      expect(html).not.toContain('tool-artifact-preview');
      expect(html).not.toContain('tool-artifact-download');
      expect(html).not.toContain('/srv/cra2-data');
    }
  });
});

describe('ToolOutputModal states', () => {
  function renderModal(state: ToolOutputModalState, extra: Partial<Parameters<typeof ToolOutputModal>[0]> = {}): string {
    return renderToStaticMarkup(
      <ToolOutputModal title="读取文件" state={state} onClose={() => undefined} onDownload={() => undefined} onRetry={() => undefined} {...extra} />,
    );
  }

  it('renders an accessible loading dialog', () => {
    const html = renderModal({ status: 'loading' });
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(labelledBy).not.toBe('');
    expect(html).toContain(`id="${labelledBy}"`);
    expect(html).toContain('完整输出 · 读取文件');
    expect(html).not.toContain('aria-label="完整输出：读取文件"');
    expect(html).toContain('正在加载完整输出…');
    expect(html).toContain('data-testid="tool-output-close"');
    expect(html).toContain('aria-label="关闭完整输出"');
    expect(html).toContain('data-autofocus');
    expect(html).not.toContain('tool-output-download');
    expect(html).not.toContain('tool-output-content');
  });

  it('renders short content in full and long content truncated', () => {
    const shortHtml = renderModal({ status: 'ready', content: 'hello\nworld', byteLength: 11 });
    expect(shortHtml).toContain('hello\nworld');
    expect(shortHtml).not.toContain('tool-output-truncated');
    expect(shortHtml).toContain('data-testid="tool-output-download"');

    const content = `${'A'.repeat(TOOL_PREVIEW_MAX_CHARS)}TAIL-SENTINEL`;
    const longHtml = renderModal({
      status: 'ready',
      content,
      byteLength: content.length,
    });
    expect(longHtml).toContain('data-testid="tool-output-truncated"');
    expect(longHtml).toContain(`仅预览前 ${TOOL_PREVIEW_MAX_CHARS} 字符`);
    expect(longHtml).toContain('请下载查看完整内容');
    expect(longHtml).toContain('A'.repeat(64));
    expect(longHtml).not.toContain('TAIL-SENTINEL');
  });

  it('renders readable errors with retry and download-in-progress state', () => {
    const errorHtml = renderModal({ status: 'error', message: '完整输出不存在或已不可用' });
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain('完整输出不存在或已不可用');
    expect(errorHtml).toContain('data-testid="tool-output-retry"');
    expect(errorHtml).not.toContain('data-testid="tool-output-content"');

    const downloadHtml = renderModal(
      { status: 'ready', content: 'abc', byteLength: 3 },
      { downloading: true, downloadError: '完整输出超过预览/下载上限（2 MiB）' },
    );
    expect(downloadHtml).toContain('下载中…');
    expect(downloadHtml).toContain('disabled');
    expect(downloadHtml).toContain('完整输出超过预览/下载上限（2 MiB）');
    expect(downloadHtml).toContain('data-testid="tool-output-download-error"');
  });
});
