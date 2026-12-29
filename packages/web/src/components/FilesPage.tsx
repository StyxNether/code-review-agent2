import { useEffect, useState, type ReactNode } from 'react';
import type { FileContentResponse, FileTreeResponse, SessionChange, SessionDto, WorkspaceDto } from '@cra2/protocol';
import { ApiClientError, api } from '../api';

export interface FilesPageProps {
  workspaces: WorkspaceDto[];
  sessions: SessionDto[];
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

export function FilesPage({ workspaces, sessions }: FilesPageProps): ReactNode {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [dirPath, setDirPath] = useState('.');
  const [depth, setDepth] = useState(2);
  const [tree, setTree] = useState<FileTreeResponse | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);

  const [filePath, setFilePath] = useState('');
  const [filePages, setFilePages] = useState<FileContentResponse[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);

  const [changeSessionId, setChangeSessionId] = useState(sessions[0]?.id ?? '');
  const [changes, setChanges] = useState<SessionChange[]>([]);
  const [changeError, setChangeError] = useState<string | null>(null);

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
    // Never show a directory tree / file content loaded from another workspace.
    setTree(null);
    setTreeError(null);
    setFilePages([]);
    setFileError(null);
  }, [workspaceId]);

  useEffect(() => {
    setChanges([]);
    setChangeError(null);
  }, [changeSessionId]);

  async function loadTree(): Promise<void> {
    if (workspaceId === '') {
      setTreeError('请先选择工作区');
      return;
    }
    setTreeLoading(true);
    setTreeError(null);
    try {
      setTree(await api.fileTree(workspaceId, dirPath.trim() === '' ? '.' : dirPath.trim(), depth));
    } catch (err) {
      setTreeError(errorText(err));
    } finally {
      setTreeLoading(false);
    }
  }

  async function loadFile(offset?: number, append = false): Promise<void> {
    if (workspaceId === '' || filePath.trim() === '') {
      setFileError('请选择工作区并填写文件路径');
      return;
    }
    setFileLoading(true);
    setFileError(null);
    try {
      const result = await api.fileContent(workspaceId, filePath.trim(), offset);
      setFilePages((prev) => (append ? [...prev, result] : [result]));
    } catch (err) {
      setFileError(errorText(err));
    } finally {
      setFileLoading(false);
    }
  }

  async function openTreeFile(path: string): Promise<void> {
    setFilePath(path);
    if (workspaceId === '') {
      return;
    }
    setFileLoading(true);
    setFileError(null);
    try {
      const result = await api.fileContent(workspaceId, path);
      setFilePages([result]);
    } catch (err) {
      setFileError(errorText(err));
    } finally {
      setFileLoading(false);
    }
  }

  async function loadChanges(): Promise<void> {
    if (changeSessionId === '') {
      return;
    }
    setChangeError(null);
    try {
      const detail = await api.sessionDetail(changeSessionId);
      setChanges(detail.changes);
    } catch (err) {
      setChangeError(errorText(err));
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
          {treeError !== null && <span className="error-text">{treeError}</span>}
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
        {fileError !== null && <div className="alert error">{fileError}</div>}
        {lastPage !== undefined && (
          <div className="file-view" data-testid="file-content">
            <div className="muted">
              {lastPage.path} · 编码 {lastPage.encoding ?? 'utf-8'} · 共 {lastPage.totalLines ?? '?'} 行
              {lastPage.startLine !== undefined && lastPage.endLine !== undefined
                ? ` · 显示 ${String(lastPage.startLine)}-${String(lastPage.endLine)} 行`
                : ''}
              {lastPage.truncated ? ' · 已截断' : ''}
            </div>
            {filePages.map((page, index) => (
              <pre className="content-preview" key={`${page.path}-${String(index)}`}>
                {page.content}
              </pre>
            ))}
            {lastPage.nextOffset !== undefined && (
              <div className="card-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={fileLoading}
                  onClick={() => void loadFile(lastPage.nextOffset as number, true)}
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
            onChange={(event) => setChangeSessionId(event.target.value)}
          >
            <option value="">选择会话…</option>
            {sessions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title || '未命名会话'}
              </option>
            ))}
          </select>
          <button type="button" className="btn" onClick={() => void loadChanges()}>
            加载变更
          </button>
        </div>
        {changeError !== null && <div className="alert error">{changeError}</div>}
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
