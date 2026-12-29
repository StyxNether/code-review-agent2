import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ToolCall } from '@cra2/protocol';
import { api } from '../api';
import type { ToolEventView } from '../state';
import {
  hasFullOutputArtifact,
  isPreviewableToolArtifactId,
  sanitizeToolOutputText,
  toolArtifactErrorMessage,
  toolArtifactFilename,
} from '../tool-artifact';
import { ToolOutputModal, type ToolOutputModalState } from './ToolOutputModal';

const TOOL_LABELS: Record<string, string> = {
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  apply_patch: '应用补丁',
  list_dir: '查看目录',
  glob: '匹配文件',
  grep: '搜索内容',
  run_command: '执行命令',
  memory_search: '检索记忆',
  remember: '写入记忆',
  update_plan: '更新计划',
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name;
}

function summarizeArgs(args: unknown): string {
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof record.path === 'string') {
      parts.push(`path=${record.path}`);
    }
    if (typeof record.command === 'string') {
      parts.push(`command=${record.command}`);
    }
    if (typeof record.pattern === 'string') {
      parts.push(`pattern=${record.pattern}`);
    }
    if (typeof record.query === 'string') {
      parts.push(`query=${record.query}`);
    }
    for (const key of ['old_string', 'new_string', 'content', 'patch']) {
      if (typeof record[key] === 'string') {
        parts.push(`${key}=${(record[key] as string).slice(0, 60)}`);
      }
    }
    if (parts.length > 0) {
      return parts.join(' ');
    }
  }
  try {
    const text = JSON.stringify(args);
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
  } catch {
    return String(args);
  }
}

function triggerTextDownload(content: string, filename: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface ToolCardProps {
  sessionId: string;
  call: ToolCall;
  event?: ToolEventView;
  resultContent?: string;
}

export function ToolCard({ sessionId, call, event, resultContent }: ToolCardProps): ReactNode {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewState, setPreviewState] = useState<ToolOutputModalState>({ status: 'loading' });
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const previewSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
    };
  }, []);

  const status =
    event?.status === 'completed' ? (event.ok === true ? 'ok' : 'failed') : event?.status === 'started' ? 'running' : 'pending';
  const statusLabel = status === 'ok' ? '成功' : status === 'failed' ? '失败' : status === 'running' ? '运行中' : '等待中';
  const argsSummary = event?.argsSummary ?? summarizeArgs(call.args);
  const rawOutput = event?.error ?? event?.preview ?? resultContent;
  const output = rawOutput !== undefined ? sanitizeToolOutputText(rawOutput, call.name) : undefined;
  const artifactAvailable = hasFullOutputArtifact(event);
  const artifactPreviewable = artifactAvailable && isPreviewableToolArtifactId(call.id);

  async function loadArtifact(): Promise<void> {
    const seq = previewSeqRef.current + 1;
    previewSeqRef.current = seq;
    setPreviewState({ status: 'loading' });
    try {
      const artifact = await api.sessionArtifact(sessionId, call.id);
      if (mountedRef.current && previewSeqRef.current === seq) {
        setPreviewState({
          status: 'ready',
          content: artifact.content,
          byteLength: artifact.byteLength,
        });
      }
    } catch (error) {
      if (mountedRef.current && previewSeqRef.current === seq) {
        setPreviewState({ status: 'error', message: toolArtifactErrorMessage(error) });
      }
    }
  }

  function openPreview(): void {
    setPreviewOpen(true);
    setDownloadError(null);
    void loadArtifact();
  }

  function closePreview(): void {
    previewSeqRef.current += 1;
    setPreviewOpen(false);
  }

  async function handleDownload(): Promise<void> {
    if (downloading) {
      return;
    }
    setDownloadError(null);
    setDownloading(true);
    try {
      const artifact = await api.sessionArtifact(sessionId, call.id);
      triggerTextDownload(artifact.content, toolArtifactFilename(call.id));
    } catch (error) {
      setDownloadError(toolArtifactErrorMessage(error));
    } finally {
      if (mountedRef.current) {
        setDownloading(false);
      }
    }
  }

  return (
    <>
      <div className={`tool-card tool-${status}`} data-testid="tool-card" data-tool={call.name}>
        <div className="tool-card-head">
          <span className="tool-card-title">
            {toolLabel(call.name)} <span className="tool-raw-name">{call.name}</span>
          </span>
          <span className={`badge tool-badge tool-badge-${status}`}>{statusLabel}</span>
        </div>
        {event?.purpose !== undefined && event.purpose !== '' && (
          <div className="tool-purpose">目的：{event.purpose}</div>
        )}
        <div className="tool-args">{argsSummary}</div>
        {event?.durationMs !== undefined && (
          <div className="tool-meta">耗时 {Math.round(event.durationMs)} ms</div>
        )}
        {event?.liveOutput !== undefined && event.liveOutput !== '' && (
          <pre className="tool-live">{event.liveOutput.slice(-2000)}</pre>
        )}
        {output !== undefined && output !== '' && (
          <details className="tool-result">
            <summary>查看结果</summary>
            <pre>{output.length > 4000 ? `${output.slice(0, 4000)}\n…（已截断显示）` : output}</pre>
          </details>
        )}
        {artifactPreviewable && (
          <div className="tool-artifact-actions">
            <button
              type="button"
              className="btn small"
              data-testid="tool-artifact-preview"
              onClick={openPreview}
            >
              查看完整输出
            </button>
            <button
              type="button"
              className="btn small"
              data-testid="tool-artifact-download"
              disabled={downloading}
              onClick={() => void handleDownload()}
            >
              {downloading ? '下载中…' : '下载'}
            </button>
          </div>
        )}
        {artifactAvailable && !artifactPreviewable && (
          <div className="tool-meta" data-testid="tool-artifact-unavailable">
            该工具调用标识包含不支持的字符，无法在线预览或下载完整输出。
          </div>
        )}
        {downloadError !== null && !previewOpen && (
          <div className="tool-error" role="alert" data-testid="tool-artifact-error">
            {downloadError}
          </div>
        )}
      </div>
      {previewOpen && (
        <ToolOutputModal
          title={toolLabel(call.name)}
          state={previewState}
          downloading={downloading}
          {...(downloadError !== null ? { downloadError } : {})}
          onClose={closePreview}
          onDownload={() => void handleDownload()}
          onRetry={() => void loadArtifact()}
        />
      )}
    </>
  );
}
