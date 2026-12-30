import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type {
  MemoryEntry,
  MemoryEvent,
  MemoryKind,
  MemoryScope,
  MemorySearchResponse,
  WorkspaceDto,
} from '@cra2/protocol';
import { ApiClientError, api } from '../api';
import { createLatestRequestGate, type LatestRequestGate } from '../latest-request';
import { runMemoryMutation } from '../memory-actions';

export interface MemoryPageProps {
  workspaces: WorkspaceDto[];
}

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

const SCOPE_LABELS: Record<string, string> = { project: '项目', user: '用户' };
const KIND_LABELS: Record<string, string> = { semantic: '语义', episodic: '情景', procedural: '流程' };
const STATUS_LABELS: Record<string, string> = {
  active: '生效中',
  superseded: '已被替代',
  expired: '已过期',
  archived: '已归档',
};

export function MemoryPage({ workspaces }: MemoryPageProps): ReactNode {
  const [scope, setScope] = useState<'all' | MemoryScope>('all');
  // Default to the first workspace so project memories are visible immediately
  // (scope=all + projectId lists both user and that project's memories).
  const [projectId, setProjectId] = useState(workspaces[0]?.id ?? '');
  const projectInitialized = useRef(workspaces.length > 0);
  const [includeQuarantined, setIncludeQuarantined] = useState(true);
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<MemorySearchResponse | null>(null);

  const [newScope, setNewScope] = useState<MemoryScope>('user');
  const [newProjectId, setNewProjectId] = useState(workspaces[0]?.id ?? '');

  useEffect(() => {
    if (!projectInitialized.current && workspaces.length > 0) {
      projectInitialized.current = true;
      const firstId = workspaces[0]?.id ?? '';
      setProjectId(firstId);
      setNewProjectId((prev) => (prev === '' ? firstId : prev));
    }
  }, [workspaces]);
  const [newKind, setNewKind] = useState<MemoryKind>('semantic');
  const [newContent, setNewContent] = useState('');
  const [newEvidence, setNewEvidence] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [eventsByMemory, setEventsByMemory] = useState<Record<string, MemoryEvent[]>>({});
  const displayedMemories = searchResult !== null ? searchResult.entries : memories;

  const loadGateRef = useRef<LatestRequestGate | null>(null);
  if (loadGateRef.current === null) {
    loadGateRef.current = createLatestRequestGate();
  }
  const loadGate = loadGateRef.current;
  const searchGateRef = useRef<LatestRequestGate | null>(null);
  if (searchGateRef.current === null) {
    searchGateRef.current = createLatestRequestGate();
  }
  const searchGate = searchGateRef.current;
  const aliveRef = useRef(true);
  const eventSeqRef = useRef<Record<string, number>>({});
  const filtersRef = useRef({ scope, projectId, includeQuarantined, includeDeleted });
  filtersRef.current = { scope, projectId, includeQuarantined, includeDeleted };
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      loadGate.invalidate();
      searchGate.invalidate();
    };
  }, [loadGate, searchGate]);

  const loadMemories = useCallback(async () => {
    const filters = filtersRef.current;
    const seq = loadGate.next();
    setLoading(true);
    setError(null);
    try {
      const res = await api.memories({
        scope: filters.scope,
        ...(filters.projectId.trim() !== '' ? { projectId: filters.projectId.trim() } : {}),
        includeQuarantined: filters.includeQuarantined,
        includeDeleted: filters.includeDeleted,
      });
      if (!loadGate.isCurrent(seq)) {
        return;
      }
      setMemories(res.memories);
    } catch (err) {
      if (!loadGate.isCurrent(seq)) {
        return;
      }
      setError(errorText(err));
    } finally {
      if (loadGate.isCurrent(seq)) {
        setLoading(false);
      }
    }
  }, [loadGate]);

  const runSearch = useCallback(
    async (query: string): Promise<void> => {
      const filters = filtersRef.current;
      const seq = searchGate.next();
      try {
        const res = await api.searchMemory(query, {
          ...(filters.scope !== 'all' ? { scope: filters.scope } : {}),
          ...(filters.projectId.trim() !== '' ? { projectId: filters.projectId.trim() } : {}),
        });
        if (!searchGate.isCurrent(seq)) {
          return;
        }
        setSearchResult(res);
      } catch (err) {
        if (!searchGate.isCurrent(seq)) {
          return;
        }
        setError(errorText(err));
      }
    },
    [searchGate],
  );

  useEffect(() => {
    // Filter changes invalidate in-flight list/search responses and clear the
    // previous search view immediately so stale rows never leak across filters.
    loadGate.invalidate();
    searchGate.invalidate();
    setMemories([]);
    setSearchResult(null);
    void loadMemories();
  }, [
    scope,
    projectId,
    includeQuarantined,
    includeDeleted,
    loadGate,
    loadMemories,
    searchGate,
  ]);

  async function handleCreate(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const evidence = newEvidence
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    if (newContent.trim() === '' || evidence.length === 0) {
      setError('请填写记忆内容和至少一条来源证据');
      return;
    }
    try {
      const res = await api.createMemory({
        scope: newScope,
        ...(newScope === 'project' && newProjectId.trim() !== '' ? { projectId: newProjectId.trim() } : {}),
        kind: newKind,
        content: newContent.trim(),
        evidence,
      });
      setNotice(
        res.mirrorStale
          ? `已写入记忆 ${res.memory.id}（${res.action}）；Markdown 镜像重建失败，已标记为陈旧（SQLite 真源不受影响）`
          : `已写入记忆 ${res.memory.id}（${res.action}）`,
      );
      setNewContent('');
      setNewEvidence('');
      await loadMemories();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleSearch(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (searchQuery.trim() === '') {
      searchGate.invalidate();
      setSearchResult(null);
      return;
    }
    setError(null);
    await runSearch(searchQuery.trim());
  }

  async function mutate(action: () => Promise<unknown>, message: string): Promise<boolean> {
    return runMemoryMutation({
      action,
      successMessage: message,
      refresh: async () => {
        await loadMemories();
        const latestQuery = searchQueryRef.current.trim();
        if (latestQuery !== '') {
          await runSearch(latestQuery);
        }
      },
      setError,
      setNotice,
    });
  }

  async function toggleEvents(id: string): Promise<void> {
    if (eventsByMemory[id] !== undefined) {
      eventSeqRef.current[id] = (eventSeqRef.current[id] ?? 0) + 1;
      setEventsByMemory((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }
    const seq = (eventSeqRef.current[id] ?? 0) + 1;
    eventSeqRef.current[id] = seq;
    try {
      const detail = await api.memoryDetail(id);
      if (!aliveRef.current || eventSeqRef.current[id] !== seq) {
        return;
      }
      setEventsByMemory((prev) => ({ ...prev, [id]: detail.events }));
    } catch (err) {
      if (!aliveRef.current || eventSeqRef.current[id] !== seq) {
        return;
      }
      setError(errorText(err));
    }
  }

  return (
    <div className="page memory-page" data-testid="memory-page">
      <div className="page-head">
        <h1>记忆</h1>
        <span className="muted">SQLite + FTS5 为唯一真源；Markdown 镜像只读再生</span>
      </div>
      {error !== null && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}
      {notice !== null && (
        <div className="alert success" role="status">
          {notice}
        </div>
      )}

      <section className="card">
        <h2>筛选与搜索</h2>
        <div className="form-grid">
          <label className="field">
            <span>范围</span>
            <select
              className="input"
              aria-label="记忆范围筛选"
              value={scope}
              onChange={(event) => setScope(event.target.value as 'all' | MemoryScope)}
            >
              <option value="all">全部</option>
              <option value="user">用户记忆</option>
              <option value="project">项目记忆</option>
            </select>
          </label>
          <label className="field">
            <span>项目工作区（项目记忆）</span>
            {workspaces.length > 0 ? (
              <select
                className="input"
                aria-label="项目工作区（筛选）"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              >
                <option value="">不限定项目（仅用户记忆）</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name} — {workspace.path}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="input"
                aria-label="项目 ID（筛选）"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                placeholder="例如工作区 ID"
              />
            )}
          </label>
        </div>
        <div className="checkbox-row">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={includeQuarantined}
              onChange={(event) => setIncludeQuarantined(event.target.checked)}
            />
            显示隔离候选（待确认）
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={includeDeleted}
              onChange={(event) => setIncludeDeleted(event.target.checked)}
            />
            显示已删除（软删除）
          </label>
        </div>
        <form className="search-row" onSubmit={(event) => void handleSearch(event)}>
          <input
            className="input"
            aria-label="搜索记忆"
            placeholder="FTS5 搜索（中文 <3 字自动回退 LIKE）"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          <button type="submit" className="btn">
            搜索
          </button>
          {searchResult !== null && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                searchGate.invalidate();
                setSearchResult(null);
                setSearchQuery('');
              }}
            >
              清除
            </button>
          )}
        </form>
        {searchResult !== null && (
          <div className="search-result" data-testid="memory-search-result">
            检索模式：{searchResult.mode}，命中 {searchResult.entries.length} 条，token {searchResult.tokensUsed}
            {searchResult.omitted > 0 ? `，省略 ${String(searchResult.omitted)} 条` : ''}
          </div>
        )}
      </section>

      <section className="card">
        <h2>新建记忆</h2>
        <form onSubmit={(event) => void handleCreate(event)}>
          <div className="form-grid">
            <label className="field">
              <span>范围</span>
              <select
                className="input"
                aria-label="新记忆范围"
                value={newScope}
                onChange={(event) => setNewScope(event.target.value as MemoryScope)}
              >
                <option value="user">用户</option>
                <option value="project">项目</option>
              </select>
            </label>
            <label className="field">
              <span>类型</span>
              <select
                className="input"
                aria-label="新记忆类型"
                value={newKind}
                onChange={(event) => setNewKind(event.target.value as MemoryKind)}
              >
                <option value="semantic">语义</option>
                <option value="episodic">情景</option>
                <option value="procedural">流程</option>
              </select>
            </label>
            {newScope === 'project' && (
              <label className="field">
                <span>项目工作区</span>
                {workspaces.length > 0 ? (
                  <select
                    className="input"
                    aria-label="新记忆项目 ID"
                    value={newProjectId}
                    onChange={(event) => setNewProjectId(event.target.value)}
                  >
                    <option value="">选择工作区…</option>
                    {workspaces.map((workspace) => (
                      <option key={workspace.id} value={workspace.id}>
                        {workspace.name} — {workspace.path}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="input"
                    aria-label="新记忆项目 ID"
                    value={newProjectId}
                    onChange={(event) => setNewProjectId(event.target.value)}
                  />
                )}
              </label>
            )}
          </div>
          <label className="field">
            <span>内容（≤1000 字）</span>
            <textarea
              className="input"
              rows={2}
              aria-label="新记忆内容"
              value={newContent}
              onChange={(event) => setNewContent(event.target.value)}
            />
          </label>
          <label className="field">
            <span>来源证据（每行一条）</span>
            <textarea
              className="input"
              rows={2}
              aria-label="新记忆证据"
              value={newEvidence}
              onChange={(event) => setNewEvidence(event.target.value)}
            />
          </label>
          <div className="card-actions">
            <button type="submit" className="btn primary">
              写入记忆
            </button>
          </div>
        </form>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>
            {searchResult !== null ? `搜索结果（${String(displayedMemories.length)}）` : `记忆列表（${String(displayedMemories.length)}）`}
          </h2>
          <button type="button" className="btn small" onClick={() => void loadMemories()} disabled={loading}>
            刷新
          </button>
        </div>
        {loading && <div className="loading">加载中…</div>}
        {!loading && displayedMemories.length === 0 && (
          <div className="muted">
            {searchResult !== null
              ? '没有匹配的记忆'
              : projectId === ''
                ? '暂无记忆（未选择项目工作区时仅显示用户记忆；选择工作区可查看项目记忆）'
                : '暂无记忆'}
          </div>
        )}
        <div className="memory-list">
          {displayedMemories.map((memory) => (
            <article
              key={memory.id}
              className={`memory-card ${memory.quarantined ? 'quarantined' : ''} ${memory.deletedAt !== undefined ? 'deleted' : ''}`}
              data-testid="memory-card"
            >
              <div className="memory-head">
                <span className="badge">{SCOPE_LABELS[memory.scope] ?? memory.scope}</span>
                <span className="badge">{KIND_LABELS[memory.kind] ?? memory.kind}</span>
                <span className={`badge status-${memory.status}`}>{STATUS_LABELS[memory.status] ?? memory.status}</span>
                {memory.quarantined && <span className="badge quarantined-badge">隔离候选 · 待确认</span>}
                {memory.deletedAt !== undefined && <span className="badge deleted-badge">已软删除</span>}
                <span className="muted">{memory.origin}</span>
                {memory.projectId !== undefined && <span className="muted">project: {memory.projectId}</span>}
              </div>
              {editingId === memory.id ? (
                <div className="memory-edit">
                  <textarea
                    className="input"
                    rows={2}
                    aria-label="编辑记忆内容"
                    value={editContent}
                    onChange={(event) => setEditContent(event.target.value)}
                  />
                  <div className="row-gap">
                    <button
                      type="button"
                      className="btn small primary"
                      onClick={() =>
                        void mutate(
                          () => api.patchMemory(memory.id, { content: editContent.trim() }),
                          '记忆内容已更新',
                        ).then((ok) => {
                          if (ok) {
                            setEditingId(null);
                            setEditContent('');
                          }
                        })
                      }
                    >
                      保存
                    </button>
                    <button type="button" className="btn small" onClick={() => setEditingId(null)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <div className="memory-content">{memory.content}</div>
              )}
              <div className="memory-meta">
                <span>key: {memory.key}</span>
                <span>importance: {memory.importance.toFixed(2)}</span>
                <span>访问次数: {memory.accessCount}</span>
                <span>更新: {new Date(memory.updatedAt).toLocaleString('zh-CN')}</span>
                {memory.validUntil !== undefined && (
                  <span>有效期至: {new Date(memory.validUntil).toLocaleString('zh-CN')}</span>
                )}
              </div>
              <div className="memory-evidence">
                <span className="muted">来源证据：</span>
                {memory.evidence.map((item) => (
                  <span className="evidence-chip" key={item}>
                    {item}
                  </span>
                ))}
              </div>
              <div className="memory-actions">
                {memory.quarantined && memory.deletedAt === undefined && (
                  <button
                    type="button"
                    className="btn small primary"
                    data-testid="memory-confirm"
                    onClick={() =>
                      void mutate(() => api.patchMemory(memory.id, { quarantined: false }), '已确认并生效')
                    }
                  >
                    确认
                  </button>
                )}
                {memory.deletedAt === undefined && (
                  <>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => {
                        setEditingId(memory.id);
                        setEditContent(memory.content);
                      }}
                    >
                      编辑
                    </button>
                    {memory.status !== 'archived' && (
                      <button
                        type="button"
                        className="btn small"
                        onClick={() =>
                          void mutate(() => api.patchMemory(memory.id, { status: 'archived' }), '已归档')
                        }
                      >
                        归档
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn small danger"
                      onClick={() => void mutate(() => api.deleteMemory(memory.id), '已软删除记忆')}
                    >
                      删除
                    </button>
                  </>
                )}
                <button type="button" className="btn small" onClick={() => void toggleEvents(memory.id)}>
                  {eventsByMemory[memory.id] !== undefined ? '隐藏审计事件' : '审计事件'}
                </button>
              </div>
              {eventsByMemory[memory.id] !== undefined && (
                <ul className="memory-events">
                  {(eventsByMemory[memory.id] ?? []).map((item) => (
                    <li key={item.id}>
                      <span className="badge">{item.action}</span> {new Date(item.createdAt).toLocaleString('zh-CN')}{' '}
                      · {item.actor}
                    </li>
                  ))}
                </ul>
              )}
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
