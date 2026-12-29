import { useState, type FormEvent, type ReactNode } from 'react';
import type { SessionDto, WorkspaceDto } from '@cra2/protocol';

export type View = 'chat' | 'review' | 'files' | 'memory' | 'usage' | 'settings' | 'help';

type IconName = 'chat' | 'review' | 'files' | 'memory' | 'usage' | 'settings' | 'help';

const ICON_PATHS: Record<IconName, string> = {
  chat: 'M4 5h16v10H9l-5 4V5Z',
  review: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 4 4M8.5 11l2 2 4-4',
  files: 'M3 6h6l2 2h10v10H3V6Z',
  memory: 'M6 4h12v16l-3-2-3 2-3-2-3 2V4Zm3 5h6M9 12h6',
  usage: 'M5 19V9m5 10V5m5 14v-7m5 7V8',
  settings:
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm7.4 2.1 1.6 1.2-1.4 3-1.9-.5a7 7 0 0 1-1.4 1.4l.3 1.9-3.2.9-1-1.7a7 7 0 0 1-1.9 0l-1 1.7-3.2-.9.3-1.9a7 7 0 0 1-1.4-1.4l-1.9.5-1.4-3 1.6-1.2a7 7 0 0 1 0-2.2L3.6 9.9l1.4-3 1.9.5a7 7 0 0 1 1.4-1.4l-.3-1.9 3.2-.9 1 1.7a7 7 0 0 1 1.9 0l1-1.7 3.2.9-.3 1.9a7 7 0 0 1 1.4 1.4l1.9-.5 1.4 3-1.6 1.2a7 7 0 0 1 0 2.2Z',
  help: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Zm-2.5 5.8a2.5 2.5 0 1 1 4.2 1.8c-.9.7-1.7 1.2-1.7 2.4m0 2.6h.01',
};

function NavIcon({ name }: { name: IconName }): ReactNode {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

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
    <aside className="sidebar" aria-label="工作区与会话导航">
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
        <form className="inline-form workspace-add" onSubmit={(event) => void handleAddWorkspace(event)}>
          <input
            className="input"
            aria-label="工作区目录路径"
            placeholder="工作区目录绝对路径"
            value={workspacePath}
            onChange={(event) => setWorkspacePath(event.target.value)}
          />
          <button type="submit" className="btn small" disabled={adding || workspacePath.trim() === ''}>
            {adding ? '添加中…' : '添加工作区'}
          </button>
        </form>
      </section>

      <nav className="sidebar-nav" aria-label="主导航">
        <button
          type="button"
          className={`nav-item ${view === 'chat' ? 'active' : ''}`}
          aria-current={view === 'chat' ? 'page' : undefined}
          onClick={() => onNavigate('chat')}
        >
          <NavIcon name="chat" />
          <span>对话</span>
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'review' ? 'active' : ''}`}
          aria-current={view === 'review' ? 'page' : undefined}
          onClick={() => onNavigate('review')}
        >
          <NavIcon name="review" />
          <span>代码审查</span>
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'files' ? 'active' : ''}`}
          aria-current={view === 'files' ? 'page' : undefined}
          onClick={() => onNavigate('files')}
        >
          <NavIcon name="files" />
          <span>文件浏览</span>
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'memory' ? 'active' : ''}`}
          aria-current={view === 'memory' ? 'page' : undefined}
          onClick={() => onNavigate('memory')}
        >
          <NavIcon name="memory" />
          <span>记忆</span>
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'usage' ? 'active' : ''}`}
          aria-current={view === 'usage' ? 'page' : undefined}
          onClick={() => onNavigate('usage')}
        >
          <NavIcon name="usage" />
          <span>用量与缓存</span>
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
          aria-current={view === 'settings' ? 'page' : undefined}
          onClick={() => onNavigate('settings')}
        >
          <NavIcon name="settings" />
          <span>设置</span>
        </button>
        <button
          type="button"
          className={`nav-item ${view === 'help' ? 'active' : ''}`}
          aria-current={view === 'help' ? 'page' : undefined}
          onClick={() => onNavigate('help')}
        >
          <NavIcon name="help" />
          <span>帮助</span>
        </button>
      </nav>
    </aside>
  );
}
