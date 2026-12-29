import type { ReactNode } from 'react';
import type { ToolCall } from '@cra2/protocol';
import type { ToolEventView } from '../state';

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

export interface ToolCardProps {
  call: ToolCall;
  event?: ToolEventView;
  resultContent?: string;
}

export function ToolCard({ call, event, resultContent }: ToolCardProps): ReactNode {
  const status =
    event?.status === 'completed' ? (event.ok === true ? 'ok' : 'failed') : event?.status === 'started' ? 'running' : 'pending';
  const statusLabel = status === 'ok' ? '成功' : status === 'failed' ? '失败' : status === 'running' ? '运行中' : '等待中';
  const argsSummary = event?.argsSummary ?? summarizeArgs(call.args);
  const output = event?.error ?? event?.preview ?? resultContent;
  return (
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
          {event?.fullOutputPath !== undefined && (
            <div className="tool-meta">完整输出：{event.fullOutputPath}</div>
          )}
        </details>
      )}
    </div>
  );
}
