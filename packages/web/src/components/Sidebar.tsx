import { useState, type FormEvent, type ReactNode } from 'react';
import type { SessionDto, WorkspaceDto } from '@cra2/protocol';

export type View = 'chat' | 'review' | 'files' | 'memory' | 'usage' | 'settings' | 'help';

export interface SidebarProps {
  workspaces: WorkspaceDto[];
  selectedWorkspaceId: string;
  onSelectWorkspace(id: string): void;
  onAddWorkspace(path: string): Promise<void>;
  sessions: SessionDto[];
  activeSessionId: string | null;
  onSelectSession(id: string): void;
  onNewSession(): Promise<void>;
  onDeleteSession(id: string): Promise<void>;
  view: View;
  onNavigate(view: View): void;
}

export function Sidebar({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  onAddWorkspace,
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  view,
  onNavigate,
}: SidebarProps): ReactNode {
  const [workspacePath, setWorkspacePath] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState(false);

  const filteredSessions = sessions.filter((session) =>
    session.title.toLowerCase().includes(search.trim().toLowerCase()),
  );

  async function handleAddWorkspace(event: FormEvent): Promise<void> {
    event.preventDefault();
    const path = workspacePath.trim();
    if (path === '' || adding) {
      return;
    }
    setAdding(true);
    setError(null);
    try {
      await onAddWorkspace(path);
      setWorkspacePath('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  }

  async function handleNewSession(): Promise<void> {
    if (creating) {
      return;
    }
    setCreating(true);
    setError(null);
    try {
      await onNewSession();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }

  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark">C</div>
        <div>
          <div className="brand-name">code-review-agent2</div>
          <div className="brand-sub">本地编码助手 · 代码审查</div>
        </div>
      </div>

      <section className="sidebar-section">
        <div className="section-title">工作区</div>
        <select
          className="select"
          aria-label="当前工作区"
          value={selectedWorkspaceId}
          onChange={(event) => onSelectWorkspace(event.target.value)}
        >
          <option value="">选择工作区…</option>
          {workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.name} — {workspace.path}
            </option>
          ))}
        </select>
        <form className="inline-form" onSubmit={(event) => void handleAddWorkspace(event)}>
          <input
            className="input"
            aria-label="工作区目录路径"
            placeholder="工作区目录绝对路径"
            value={workspacePath}
            onChange={(event) => setWorkspacePath(event.target.value)}
          />
          <button type="submit" className="btn" disabled={adding || workspacePath.trim() === ''}>
            {adding ? '添加中…' : '添加工作区'}
          </button>
        </form>
      </section>

      <nav className="sidebar-nav" aria-label="主导航">
        <button
          type="button"
          className={`nav-item ${view === 'chat' ? 'active' : ''}`}
          onClick={() => onNavigate('chat')}
        >
          对话
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'review' ? 'active' : ''}`}
          onClick={() => onNavigate('review')}
        >
          代码审查
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'files' ? 'active' : ''}`}
          onClick={() => onNavigate('files')}
        >
          文件浏览
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'memory' ? 'active' : ''}`}
          onClick={() => onNavigate('memory')}
        >
          记忆
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'usage' ? 'active' : ''}`}
          onClick={() => onNavigate('usage')}
        >
          用量与缓存
        </button>
      </nav>

      <section className="sidebar-section sessions-section">
        <div className="section-head">
          <span className="section-title">会话历史</span>
          <button
            type="button"
            className="btn small primary"
            data-testid="new-session"
            disabled={creating || selectedWorkspaceId === ''}
            title={selectedWorkspaceId === '' ? '请先选择或添加工作区' : '在当前工作区新建会话'}
            onClick={() => void handleNewSession()}
          >
            {creating ? '创建中…' : '新建会话'}
          </button>
        </div>
        <input
          className="input"
          aria-label="搜索会话"
          placeholder="搜索会话标题…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <ul className="session-list">
          {filteredSessions.length === 0 && <li className="muted empty-item">暂无会话</li>}
          {filteredSessions.map((session) => (
            <li key={session.id}>
              <div className={`session-item ${activeSessionId === session.id && view === 'chat' ? 'active' : ''}`}>
                <button
                  type="button"
                  className="session-select"
                  onClick={() => {
                    onSelectSession(session.id);
                    onNavigate('chat');
                  }}
                  title={session.title}
                >
                  <span className="session-title">{session.title || '未命名会话'}</span>
                  <span className="session-meta">
                    {session.modelRef} · {session.permissionMode}
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`删除会话 ${session.title}`}
                  title="删除会话"
                  onClick={() => {
                    if (window.confirm(`确认删除会话“${session.title || '未命名会话'}”？`)) {
                      void onDeleteSession(session.id);
                    }
                  }}
                >
                  ×
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>

      {error !== null && (
        <div className="alert error sidebar-alert" role="alert">
          {error}
        </div>
      )}

      <nav className="sidebar-footer" aria-label="次要导航">
        <button
          type="button"
          className={`nav-item ${view === 'settings' ? 'active' : ''}`}
          onClick={() => onNavigate('settings')}
        >
          设置
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'help' ? 'active' : ''}`}
          onClick={() => onNavigate('help')}
        >
          帮助
        </button>
      </nav>
    </aside>
  );
}
