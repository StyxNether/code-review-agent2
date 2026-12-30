import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { FileContentResponse, FileTreeResponse, SessionChange, SessionDto, WorkspaceDto } from '@cra2/protocol';
import { ApiClientError, api } from '../api';
import {
  fileWorkspaceErrorMessage,
  isLineHighlighted,
  parseFileContentLines,
  planTargetHighlight,
  resolveFileWorkspace,
  type FileOpenRequest,
  type LineRange,
} from '../file-links';

export interface FilesPageProps {
  workspaces: WorkspaceDto[];
  sessions: SessionDto[];
  openRequest?: FileOpenRequest | null;
  onOpenRequestHandled?: () => void;
  /** Refreshes the workspace list before failing on an unknown workspace id. */
  onRefreshWorkspaces?: () => Promise<WorkspaceDto[]>;
}

interface TreeEntry {
  depth: number;
  name: string;
  path: string;
  isDir: boolean;
}

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function parseTree(treeText: string, basePath: string): TreeEntry[] {
  const base = basePath.trim() === '' || basePath.trim() === '.' ? '' : basePath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const entries: TreeEntry[] = [];
  const stack: string[] = [];
  for (const line of treeText.split('\n')) {
    const trimmed = line.trim();
    if (
      trimmed === '' ||
      trimmed.startsWith('目录 ') ||
      trimmed.startsWith('（空目录') ||
      trimmed.startsWith('…')
    ) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const depth = Math.max(0, Math.floor(indent / 2));
    const isDir = trimmed.endsWith('/');
    const name = isDir ? trimmed.slice(0, -1) : trimmed;
    stack[depth] = name;
    stack.length = depth + 1;
    const relative = stack.join('/');
    entries.push({
      depth,
      name,
      path: base === '' ? relative : `${base}/${relative}`,
      isDir,
    });
  }
  return entries;
}

/**
 * Renders `read_file` output with one span per line so a clicked file link can
 * highlight and scroll to its target line or range.
 */
export function FileContentLines({
  content,
  highlight,
}: {
  content: string;
  highlight: LineRange | null;
}): ReactNode {
  const lines = parseFileContentLines(content);
  return lines.map((line, index) => {
    if (line.lineNumber === undefined) {
      return (
        <span className="file-line file-line-meta" key={`meta-${String(index)}`}>
          {line.text}
        </span>
      );
    }
    const active = isLineHighlighted(line.lineNumber, highlight);
    return (
      <span
        key={`line-${String(line.lineNumber)}`}
        className={active ? 'file-line file-line-highlight' : 'file-line'}
        data-line-number={String(line.lineNumber)}
        data-testid="file-line"
        {...(active ? { 'data-highlighted': 'true' } : {})}
      >
        {line.text}
      </span>
    );
  });
}

export function FilesPage({
  workspaces,
  sessions,
  openRequest,
  onOpenRequestHandled,
  onRefreshWorkspaces,
}: FilesPageProps): ReactNode {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [dirPath, setDirPath] = useState('.');
  const [depth, setDepth] = useState(2);
  const [tree, setTree] = useState<FileTreeResponse | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const treeSeqRef = useRef(0);

  const [filePath, setFilePath] = useState('');
  const [filePages, setFilePages] = useState<FileContentResponse[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<LineRange | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const fileLoadSeqRef = useRef(0);
  const fileContentRef = useRef<HTMLDivElement | null>(null);

  const [changeSessionId, setChangeSessionId] = useState(sessions[0]?.id ?? '');
  const [changes, setChanges] = useState<SessionChange[]>([]);
  const [changeError, setChangeError] = useState<string | null>(null);
  const [changeLoading, setChangeLoading] = useState(false);
  const changeSeqRef = useRef(0);

  useEffect(() => {
    if (workspaceId === '' && workspaces[0] !== undefined) {
      setWorkspaceId(workspaces[0].id);
    }
  }, [workspaces, workspaceId]);

  useEffect(() => {
    if (changeSessionId === '' && sessions[0] !== undefined) {
      setChangeSessionId(sessions[0].id);
    }
  }, [sessions, changeSessionId]);

  useEffect(() => {
    // Never show a directory tree / file content loaded from another workspace;
    // invalidate any in-flight tree request and stop its loading indicator.
    treeSeqRef.current += 1;
    setTree(null);
    setTreeError(null);
    setTreeLoading(false);
    setFilePages([]);
    setFileError(null);
    setFileNotice(null);
    setHighlight(null);
  }, [workspaceId]);

  useEffect(() => {
    if (openRequest === undefined || openRequest === null) {
      return;
    }
    const request = openRequest;
    onOpenRequestHandled?.();
    const seq = fileLoadSeqRef.current + 1;
    fileLoadSeqRef.current = seq;
    setFilePath(request.target.path);
    setHighlight(null);
    setFileNotice(null);
    setFileLoading(true);
    void (async () => {
      try {
        let resolution = resolveFileWorkspace(workspaces, request.workspaceId);
        if (
          !resolution.ok &&
          resolution.reason === 'unknown_workspace' &&
          onRefreshWorkspaces !== undefined
        ) {
          // Reviews rooted at a subdirectory create a workspace record that
          // may not be in the bootstrap list yet.
          try {
            const refreshed = await onRefreshWorkspaces();
            if (fileLoadSeqRef.current !== seq) {
              return;
            }
            resolution = resolveFileWorkspace(refreshed, request.workspaceId);
          } catch {
            // Refresh is best-effort; fall through to the readable prompt.
          }
        }
        if (!resolution.ok) {
          setFilePages([]);
          setFileError(fileWorkspaceErrorMessage(resolution.reason, request.target.path));
          return;
        }
        const targetWorkspaceId = resolution.workspace.id;
        setWorkspaceId(targetWorkspaceId);
        setFileError(null);
        const first = await api.fileContent(targetWorkspaceId, request.target.path);
        if (fileLoadSeqRef.current !== seq) {
          return;
        }
        let page = first;
        let range: LineRange | null = null;
        let notice: string | null = null;
        const firstPlan = planTargetHighlight(request.target, first);
        if (firstPlan.kind === 'refetch' && request.target.line !== undefined) {
          const second = await api.fileContent(targetWorkspaceId, request.target.path, firstPlan.offset);
          if (fileLoadSeqRef.current !== seq) {
            return;
          }
          const secondPlan = planTargetHighlight(request.target, second);
          if (secondPlan.kind === 'range') {
            page = second;
            range = secondPlan.range;
            notice = secondPlan.notice;
          } else if (secondPlan.kind === 'notice') {
            page = second;
            notice = secondPlan.notice;
          } else {
            page = second;
            notice = `无法定位到第 ${String(request.target.line)} 行`;
          }
        } else if (firstPlan.kind === 'range') {
          range = firstPlan.range;
          notice = firstPlan.notice;
        } else if (firstPlan.kind === 'notice') {
          notice = firstPlan.notice;
        }
        setFilePages([page]);
        setHighlight(range);
        setFileNotice(notice);
      } catch (err) {
        if (fileLoadSeqRef.current !== seq) {
          return;
        }
        setFilePages([]);
        setHighlight(null);
        setFileError(errorText(err));
      } finally {
        if (fileLoadSeqRef.current === seq) {
          setFileLoading(false);
        }
      }
    })();
  }, [openRequest, workspaces, onRefreshWorkspaces, onOpenRequestHandled]);

  useEffect(() => {
    // Invalidate any in-flight change request for the previous session.
    changeSeqRef.current += 1;
    setChanges([]);
    setChangeError(null);
    setChangeLoading(false);
  }, [changeSessionId]);

  useEffect(() => {
    if (highlight === null) {
      return;
    }
    const container = fileContentRef.current;
    if (container === null) {
      return;
    }
    const target = container.querySelector(`[data-line-number="${String(highlight.start)}"]`);
    if (target instanceof HTMLElement && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
  }, [highlight, filePages]);

  function handleWorkspaceChange(next: string): void {
    // Invalidate any in-flight file/tree load from the previous workspace and
    // stop their loading indicators (stale requests skip their state writes).
    fileLoadSeqRef.current += 1;
    treeSeqRef.current += 1;
    setFileLoading(false);
    setTreeLoading(false);
    setWorkspaceId(next);
  }

  function handleChangeSessionChange(next: string): void {
    // Invalidate any in-flight change request for the previous session.
    changeSeqRef.current += 1;
    setChangeLoading(false);
    setChangeSessionId(next);
  }

  async function loadTree(): Promise<void> {
    if (workspaceId === '') {
      setTreeError('请先选择工作区');
      return;
    }
    const seq = treeSeqRef.current + 1;
    treeSeqRef.current = seq;
    const targetWorkspaceId = workspaceId;
    const targetPath = dirPath.trim() === '' ? '.' : dirPath.trim();
    setTreeLoading(true);
    setTreeError(null);
    try {
      const result = await api.fileTree(targetWorkspaceId, targetPath, depth);
      if (treeSeqRef.current !== seq) {
        return;
      }
      setTree(result);
    } catch (err) {
      if (treeSeqRef.current !== seq) {
        return;
      }
      setTreeError(errorText(err));
    } finally {
      if (treeSeqRef.current === seq) {
        setTreeLoading(false);
      }
    }
  }

  async function loadFile(offset?: number, append = false): Promise<void> {
    if (workspaceId === '' || filePath.trim() === '') {
      setFileError('请选择工作区并填写文件路径');
      return;
    }
    const seq = fileLoadSeqRef.current + 1;
    fileLoadSeqRef.current = seq;
    setFileLoading(true);
    setFileError(null);
    setFileNotice(null);
    setHighlight(null);
    try {
      const result = await api.fileContent(workspaceId, filePath.trim(), offset);
      if (fileLoadSeqRef.current !== seq) {
        return;
      }
      setFilePages((prev) => (append ? [...prev, result] : [result]));
    } catch (err) {
      if (fileLoadSeqRef.current !== seq) {
        return;
      }
      setFileError(errorText(err));
    } finally {
      if (fileLoadSeqRef.current === seq) {
        setFileLoading(false);
      }
    }
  }

  async function openTreeFile(path: string): Promise<void> {
    setFilePath(path);
    if (workspaceId === '') {
      return;
    }
    const seq = fileLoadSeqRef.current + 1;
    fileLoadSeqRef.current = seq;
    setFileLoading(true);
    setFileError(null);
    setFileNotice(null);
    setHighlight(null);
    try {
      const result = await api.fileContent(workspaceId, path);
      if (fileLoadSeqRef.current !== seq) {
        return;
      }
      setFilePages([result]);
    } catch (err) {
      if (fileLoadSeqRef.current !== seq) {
        return;
      }
      setFileError(errorText(err));
    } finally {
      if (fileLoadSeqRef.current === seq) {
        setFileLoading(false);
      }
    }
  }

  async function loadChanges(): Promise<void> {
    if (changeSessionId === '') {
      return;
    }
    const seq = changeSeqRef.current + 1;
    changeSeqRef.current = seq;
    const targetSessionId = changeSessionId;
    setChangeError(null);
    setChangeLoading(true);
    try {
      const detail = await api.sessionDetail(targetSessionId);
      if (changeSeqRef.current !== seq) {
        return;
      }
      setChanges(detail.changes);
    } catch (err) {
      if (changeSeqRef.current !== seq) {
        return;
      }
      setChangeError(errorText(err));
    } finally {
      if (changeSeqRef.current === seq) {
        setChangeLoading(false);
      }
    }
  }

  const treeEntries = tree !== null ? parseTree(tree.tree, tree.path) : [];
  const lastPage = filePages.at(-1);

  return (
    <div className="page files-page" data-testid="files-page">
      <div className="page-head">
        <h1>文件浏览</h1>
        <span className="muted">只读浏览；凭证类路径与数据目录禁止直接读取</span>
      </div>

      <section className="card">
        <h2>目录树</h2>
        <div className="form-grid">
          <label className="field">
            <span>工作区</span>
            <select
              className="input"
              aria-label="文件工作区"
              value={workspaceId}
              onChange={(event) => handleWorkspaceChange(event.target.value)}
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
            <span>目录路径（相对工作区）</span>
            <input className="input" aria-label="目录路径" value={dirPath} onChange={(event) => setDirPath(event.target.value)} />
          </label>
          <label className="field">
            <span>深度</span>
            <select
              className="input"
              aria-label="目录深度"
              value={depth}
              onChange={(event) => setDepth(Number(event.target.value))}
            >
              <option value={1}>1</option>
              <option value={2}>2</option>
              <option value={3}>3</option>
            </select>
          </label>
        </div>
        <div className="card-actions">
          <button type="button" className="btn primary" disabled={treeLoading} onClick={() => void loadTree()}>
            {treeLoading ? '加载中…' : '加载目录'}
          </button>
          {treeLoading && (
            <span className="muted" role="status" data-testid="file-tree-loading">
              正在加载目录…
            </span>
          )}
          {treeError !== null && (
            <span className="error-text" role="alert" data-testid="file-tree-error">
              {treeError}
            </span>
          )}
        </div>
        {tree !== null && (
          <div className="tree-list" data-testid="file-tree">
            {treeEntries.length === 0 && <div className="muted">（空目录）</div>}
            {treeEntries.map((entry, index) =>
              entry.isDir ? (
                <div
                  key={`${entry.path}-${String(index)}`}
                  className={`tree-row tree-dir tree-depth-${Math.min(entry.depth, 6)}`}
                >
                  {entry.name}/
                </div>
              ) : (
                <button
                  key={`${entry.path}-${String(index)}`}
                  type="button"
                  className={`tree-row tree-file tree-depth-${Math.min(entry.depth, 6)}`}
                  onClick={() => void openTreeFile(entry.path)}
                >
                  {entry.name}
                </button>
              ),
            )}
            {tree.truncated && <div className="muted">…（已截断，请深入子目录查看）</div>}
          </div>
        )}
      </section>

      <section className="card">
        <h2>文件内容</h2>
        <div className="search-row">
          <input
            className="input"
            aria-label="文件路径"
            placeholder="相对工作区的文件路径，例如 src/index.ts"
            value={filePath}
            onChange={(event) => setFilePath(event.target.value)}
          />
          <button
            type="button"
            className="btn primary"
            disabled={fileLoading}
            onClick={() => void loadFile(undefined, false)}
          >
            {fileLoading ? '读取中…' : '读取文件'}
          </button>
        </div>
        {fileError !== null && (
          <div className="alert error" role="alert" data-testid="file-error">
            {fileError}
          </div>
        )}
        {lastPage !== undefined && (
          <div className="file-view" data-testid="file-content" ref={fileContentRef}>
            <div className="muted">
              {lastPage.path} · 编码 {lastPage.encoding ?? 'utf-8'} · 共 {lastPage.totalLines ?? '?'} 行
              {lastPage.startLine !== undefined && lastPage.endLine !== undefined
                ? ` · 显示 ${String(lastPage.startLine)}-${String(lastPage.endLine)} 行`
                : ''}
              {lastPage.truncated ? ' · 已截断' : ''}
            </div>
            {fileNotice !== null && (
              <div className="alert info" role="status" data-testid="file-notice">
                {fileNotice}
              </div>
            )}
            {filePages.map((page, index) => (
              <pre className="content-preview" key={`${page.path}-${String(index)}`}>
                <FileContentLines content={page.content} highlight={highlight} />
              </pre>
            ))}
            {lastPage.nextOffset !== undefined && (
              <div className="card-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={fileLoading}
                  onClick={() => void loadFile(lastPage.nextOffset, true)}
                >
                  加载下一页（从第 {String(lastPage.nextOffset)} 行开始）
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      <section className="card">
        <h2>会话变更对比</h2>
        <div className="search-row">
          <select
            className="input"
            aria-label="变更对比会话"
            value={changeSessionId}
            onChange={(event) => handleChangeSessionChange(event.target.value)}
          >
            <option value="">选择会话…</option>
            {sessions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title || '未命名会话'}
              </option>
            ))}
          </select>
          <button type="button" className="btn" disabled={changeLoading} onClick={() => void loadChanges()}>
            {changeLoading ? '加载中…' : '加载变更'}
          </button>
          {changeLoading && (
            <span className="muted" role="status" data-testid="change-loading">
              正在加载变更…
            </span>
          )}
        </div>
        {changeError !== null && (
          <div className="alert error" role="alert" data-testid="change-error">
            {changeError}
          </div>
        )}
        {changes.length === 0 ? (
          <div className="muted">该会话暂无文件变更</div>
        ) : (
          changes.map((change) => (
            <details className="change-item" key={change.snapshotId}>
              <summary>
                <span className={`badge change-${change.kind}`}>{change.kind}</span> {change.path}{' '}
                <span className="change-stats">
                  +{change.addedLines} -{change.removedLines}
                </span>
              </summary>
              <pre className="diff-preview">{change.diff}</pre>
            </details>
          ))
        )}
      </section>
    </div>
  );
}
