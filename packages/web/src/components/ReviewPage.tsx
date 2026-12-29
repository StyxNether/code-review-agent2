import { useEffect, useState, type ReactNode } from 'react';
import type {
  PermissionMode,
  ReviewCreateRequest,
  ReviewRecord,
  ReviewSeverity,
  UsageSummary,
  WorkspaceDto,
} from '@cra2/protocol';
import { ApiClientError, api } from '../api';
import { parseFileLink, type FileLinkTarget } from '../file-links';
import { FileLinkButton } from './FileLink';

export interface ReviewPageProps {
  workspaces: WorkspaceDto[];
  onOpenSession(sessionId: string, draft?: string): void;
  onOpenFile?: (workspaceId: string, target: FileLinkTarget) => void;
  /** Refresh the workspace list after review (subdirectory roots create records). */
  onWorkspacesChanged?: () => Promise<void> | void;
}

/**
 * Renders a finding location as a file link only when it parses as a
 * workspace-relative path; otherwise keeps the plain code span.
 */
export function FindingLocation({
  location,
  onOpen,
}: {
  location: string;
  onOpen?: (target: FileLinkTarget) => void;
}): ReactNode {
  const target = parseFileLink(location);
  if (target === null || onOpen === undefined) {
    return <code>{location}</code>;
  }
  return <FileLinkButton text={location} target={target} source="review" onOpen={onOpen} />;
}

const SEVERITY_ORDER: Record<string, number> = { 严重: 0, 一般: 1, 建议: 2 };
const SEVERITY_CLASS: Record<string, string> = { 严重: 'sev-high', 一般: 'sev-medium', 建议: 'sev-low' };

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function ReviewPage({ workspaces, onOpenSession, onOpenFile, onWorkspacesChanged }: ReviewPageProps): ReactNode {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [mode, setMode] = useState<'paths' | 'stdin'>('paths');
  const [pathsText, setPathsText] = useState('');
  const [stdinText, setStdinText] = useState('');
  const [perFile, setPerFile] = useState(false);
  const [allowExec, setAllowExec] = useState(false);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('auto');
  const [format, setFormat] = useState<'markdown' | 'json'>('markdown');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReviewRecord | null>(null);
  const [exitCode, setExitCode] = useState<number | undefined>(undefined);
  const [usage, setUsage] = useState<UsageSummary | undefined>(undefined);
  const [severityFilter, setSeverityFilter] = useState<'全部' | ReviewSeverity>('全部');
  const [reportKind, setReportKind] = useState<'md' | 'json' | null>(null);
  const [reportText, setReportText] = useState<string | null>(null);
  const [reviews, setReviews] = useState<ReviewRecord[]>([]);

  useEffect(() => {
    if (workspaceId === '' && workspaces[0] !== undefined) {
      setWorkspaceId(workspaces[0].id);
    }
  }, [workspaces, workspaceId]);

  async function loadReviews(): Promise<void> {
    try {
      const res = await api.reviews();
      setReviews([...res.reviews].reverse());
    } catch {
      // History list is best-effort.
    }
  }

  useEffect(() => {
    void loadReviews();
  }, []);

  async function runReview(): Promise<void> {
    if (busy) {
      return;
    }
    if (workspaceId === '') {
      setError('请先选择工作区');
      return;
    }
    if (mode === 'stdin' && stdinText.trim() === '') {
      setError('请粘贴要审查的代码');
      return;
    }
    setBusy(true);
    setError(null);
    setReportKind(null);
    setReportText(null);
    setSelected(null);
    setExitCode(undefined);
    setUsage(undefined);
    try {
      const paths =
        mode === 'paths'
          ? pathsText
              .split(/[\n,]/)
              .map((item) => item.trim())
              .filter((item) => item !== '')
          : undefined;
      const body: ReviewCreateRequest = {
        workspaceId,
        // The API requires paths or stdin; an empty path list in paths mode
        // means "review the whole workspace" (Design §12.2 / README).
        ...(mode === 'stdin'
          ? { stdin: stdinText }
          : { paths: paths !== undefined && paths.length > 0 ? paths : ['.'] }),
        perFile,
        allowExec,
        permissionMode,
        format,
      };
      const res = await api.createReview(body);
      // Review roots under a subdirectory create a new workspace record in core;
      // refresh before showing results so finding links resolve it. This is
      // best-effort: FilesPage can refresh on demand, and a refresh failure must
      // not hide an already-successful review result.
      if (onWorkspacesChanged !== undefined) {
        try {
          await onWorkspacesChanged();
        } catch {
          // Workspace refresh is best-effort; FilesPage retries when opening a link.
        }
      }
      setSelected(res.review);
      setExitCode(res.exitCode);
      setUsage(res.usage);
      await loadReviews();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function showReport(kind: 'md' | 'json'): Promise<void> {
    if (selected === null) {
      return;
    }
    setError(null);
    try {
      const text = await api.reviewReportText(selected.runId, kind);
      setReportKind(kind);
      setReportText(text);
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function startFixSession(): Promise<void> {
    const targetWorkspaceId = selected?.workspaceId ?? workspaceId;
    if (selected === null || targetWorkspaceId === '') {
      setError('该审查记录没有关联工作区，无法创建修复会话');
      return;
    }
    setError(null);
    try {
      const created = await api.createSession({ workspaceId: targetWorkspaceId, title: '修复审查问题' });
      const findings = selected.result.files.flatMap((file) =>
        file.findings.map(
          (finding) =>
            `- [${finding.severity}] ${file.file} ${finding.location}：${finding.issue}（建议：${finding.suggestion || '无'}）`,
        ),
      );
      const draft = `请根据以下代码审查发现修复问题：\n${findings.join('\n')}\n`;
      onOpenSession(created.session.id, draft);
    } catch (err) {
      setError(errorText(err));
    }
  }

  const files = selected?.result.files ?? [];
  const totalFindings = files.reduce((sum, file) => sum + file.findings.length, 0);
  const findingWorkspaceId = selected?.workspaceId ?? workspaceId;
  const openFindingLocation =
    onOpenFile === undefined
      ? undefined
      : (target: FileLinkTarget) => {
          onOpenFile(findingWorkspaceId, target);
        };
  const filteredFiles = files
    .map((file) => ({
      ...file,
      findings: file.findings
        .filter((finding) => severityFilter === '全部' || finding.severity === severityFilter)
        .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9)),
    }))
    .filter((file) => file.findings.length > 0 || severityFilter === '全部');

  return (
    <div className="page review-page" data-testid="review-page">
      <div className="page-head">
        <h1>代码审查</h1>
        <span className="muted">默认静态审查（不执行命令）；可显式开启命令执行</span>
      </div>
      {error !== null && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}

      <section className="card">
        <div className="form-grid">
          <label className="field">
            <span>工作区</span>
            <select
              className="input"
              aria-label="审查工作区"
              value={workspaceId}
              onChange={(event) => setWorkspaceId(event.target.value)}
            >
              <option value="">选择工作区…</option>
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name} — {workspace.path}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>输入方式</span>
            <select
              className="input"
              aria-label="审查输入方式"
              value={mode}
              onChange={(event) => setMode(event.target.value as 'paths' | 'stdin')}
            >
              <option value="paths">路径 / 目录（留空 = 整个工作区）</option>
              <option value="stdin">粘贴代码</option>
            </select>
          </label>
        </div>
        {mode === 'paths' ? (
          <label className="field">
            <span>审查路径（每行一个，可留空审查整个工作区）</span>
            <textarea
              className="input mono"
              rows={2}
              aria-label="审查路径"
              placeholder="例如：src/index.ts 或 src/"
              value={pathsText}
              onChange={(event) => setPathsText(event.target.value)}
            />
          </label>
        ) : (
          <label className="field">
            <span>粘贴要审查的代码</span>
            <textarea
              className="input mono"
              rows={8}
              aria-label="粘贴代码"
              value={stdinText}
              onChange={(event) => setStdinText(event.target.value)}
            />
          </label>
        )}
        <div className="form-grid">
          <label className="field">
            <span>权限模式</span>
            <select
              className="input"
              aria-label="审查权限模式"
              value={permissionMode}
              onChange={(event) => setPermissionMode(event.target.value as PermissionMode)}
            >
              <option value="auto">auto（仅低风险命令允许）</option>
              <option value="ask">ask（全部拒绝）</option>
              <option value="full">full（允许普通命令）</option>
            </select>
          </label>
          <label className="field">
            <span>报告格式</span>
            <select
              className="input"
              aria-label="报告格式"
              value={format}
              onChange={(event) => setFormat(event.target.value as 'markdown' | 'json')}
            >
              <option value="markdown">Markdown</option>
              <option value="json">JSON</option>
            </select>
          </label>
        </div>
        <div className="checkbox-row">
          <label className="checkbox-label">
            <input type="checkbox" checked={perFile} onChange={(event) => setPerFile(event.target.checked)} />
            逐文件审查（--per-file）
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              data-testid="review-allow-exec"
              checked={allowExec}
              onChange={(event) => setAllowExec(event.target.checked)}
            />
            允许执行命令（--allow-exec，默认关闭）
          </label>
        </div>
        <div className="card-actions">
          <button type="button" className="btn primary" data-testid="review-run" disabled={busy} onClick={() => void runReview()}>
            {busy ? '审查中…' : '开始审查'}
          </button>
          {allowExec && <span className="hint">已开启执行：静态分析之外可运行工作区内的命令（受权限模式与门禁约束）。</span>}
        </div>
      </section>

      {selected !== null && (
        <section className="card review-result" data-testid="review-result">
          <div className="card-head">
            <h2>审查结果</h2>
            <div className="row-gap">
              {exitCode !== undefined && <span className="badge">退出码 {exitCode}</span>}
              <span className="badge">kind: {selected.kind}</span>
              <span className="badge">共 {totalFindings} 个问题</span>
              {usage !== undefined && <span className="badge">调用 {usage.calls} 次</span>}
            </div>
          </div>
          <p className="review-summary">{selected.result.summary}</p>
          <div className="row-gap">
            <label className="field inline-field">
              <span>严重级别过滤</span>
              <select
                className="input"
                aria-label="严重级别过滤"
                value={severityFilter}
                onChange={(event) => setSeverityFilter(event.target.value as '全部' | ReviewSeverity)}
              >
                <option value="全部">全部</option>
                <option value="严重">严重</option>
                <option value="一般">一般</option>
                <option value="建议">建议</option>
              </select>
            </label>
            <button type="button" className="btn" onClick={() => void showReport('md')}>
              查看 Markdown
            </button>
            <button type="button" className="btn" onClick={() => void showReport('json')}>
              查看 JSON
            </button>
            <button
              type="button"
              className="btn"
              disabled={selected.sessionId === ''}
              onClick={() => onOpenSession(selected.sessionId)}
            >
              打开审查会话
            </button>
            <button
              type="button"
              className="btn primary"
              data-testid="review-fix-session"
              disabled={(selected.workspaceId ?? workspaceId) === ''}
              onClick={() => void startFixSession()}
            >
              一键进入修复会话
            </button>
          </div>
          {filteredFiles.length === 0 ? (
            <div className="muted">未发现该级别的问题。</div>
          ) : (
            filteredFiles.map((file) => (
              <div className="review-file" key={file.file}>
                <h3>
                  {file.file} <span className="muted">({file.findings.length} 个问题)</span>
                </h3>
                {file.summary !== '' && <div className="muted">{file.summary}</div>}
                {file.findings.map((finding, index) => (
                  <div className="finding" key={`${file.file}-${String(index)}`} data-testid="finding">
                    <div className="finding-head">
                      <span className={`badge ${SEVERITY_CLASS[finding.severity] ?? ''}`}>{finding.severity}</span>
                      <FindingLocation location={finding.location} onOpen={openFindingLocation} />
                      {finding.uncertain && <span className="badge">不确定</span>}
                    </div>
                    <div className="finding-issue">{finding.issue}</div>
                    {finding.suggestion !== '' && (
                      <div className="finding-suggestion">建议：{finding.suggestion}</div>
                    )}
                  </div>
                ))}
              </div>
            ))
          )}
          {reportText !== null && (
            <div className="report-preview-wrap">
              <div className="card-head">
                <h3>报告预览（{reportKind === 'json' ? 'JSON' : 'Markdown'}）</h3>
                <button type="button" className="btn small" onClick={() => setReportText(null)}>
                  关闭
                </button>
              </div>
              <pre className="report-preview">{reportText}</pre>
            </div>
          )}
        </section>
      )}

      <section className="card">
        <h2>历史审查</h2>
        {reviews.length === 0 ? (
          <div className="muted">暂无审查记录</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>类型</th>
                <th>目标</th>
                <th>问题数</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {reviews.map((review) => (
                <tr key={review.id}>
                  <td>{new Date(review.createdAt).toLocaleString('zh-CN')}</td>
                  <td>{review.kind}</td>
                  <td className="ellipsis" title={review.target.root}>
                    {review.target.files.slice(0, 2).join(', ') || review.target.root}
                  </td>
                  <td>{review.result.files.reduce((sum, file) => sum + file.findings.length, 0)}</td>
                  <td>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => {
                        setSelected(review);
                        setExitCode(undefined);
                        setUsage(undefined);
                        setReportText(null);
                        setReportKind(null);
                      }}
                    >
                      查看
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
