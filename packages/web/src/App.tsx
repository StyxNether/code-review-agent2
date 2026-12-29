import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { BootstrapResponse, ConfigSnapshot, SessionDto, WorkspaceDto } from '@cra2/protocol';
import { ApiClientError, api } from './api';
import { ChatView } from './components/ChatView';
import { FilesPage } from './components/FilesPage';
import { HelpPage } from './components/HelpPage';
import { MemoryPage } from './components/MemoryPage';
import { Onboarding } from './components/Onboarding';
import { ReviewPage } from './components/ReviewPage';
import { SettingsPage } from './components/SettingsPage';
import { Sidebar, type View } from './components/Sidebar';
import { UsagePage } from './components/UsagePage';

type Phase = 'loading' | 'login' | 'onboarding' | 'ready' | 'error';

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable (private mode); state still works in memory.
  }
}

export function App(): ReactNode {
  const [phase, setPhase] = useState<Phase>('loading');
  const [bootError, setBootError] = useState<string | null>(null);
  const [loginToken, setLoginToken] = useState('');
  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [config, setConfig] = useState<ConfigSnapshot | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [sessions, setSessions] = useState<SessionDto[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [view, setView] = useState<View>('chat');
  const [chatDraft, setChatDraft] = useState<string | undefined>(undefined);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const refreshSessions = useCallback(async () => {
    const res = await api.sessions();
    setSessions(res.sessions);
    setActiveSessionId((current) => {
      if (current !== null && !res.sessions.some((session) => session.id === current)) {
        return null;
      }
      return current;
    });
    return res.sessions;
  }, []);

  const loadBootstrap = useCallback(async () => {
    try {
      const boot = await api.bootstrap();
      setBootstrap(boot);
      setConfig(boot.config);
      setWorkspaces(boot.workspaces);
      setSessions(boot.sessions);
      const storedWorkspace = readStorage('cra2.workspaceId');
      const nextWorkspace =
        boot.workspaces.find((item) => item.id === storedWorkspace)?.id ?? boot.workspaces[0]?.id ?? '';
      setSelectedWorkspaceId(nextWorkspace);
      const storedSession = readStorage('cra2.sessionId');
      const nextSession =
        boot.sessions.find((item) => item.id === storedSession)?.id ?? boot.sessions[0]?.id ?? null;
      setActiveSessionId(nextSession);
      if (boot.needsOnboarding) {
        setPhase('onboarding');
      } else {
        setPhase('ready');
      }
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 401) {
        setPhase('login');
        return;
      }
      setBootError(errorText(error));
      setPhase('error');
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const params = new URLSearchParams(window.location.search);
      const urlToken = params.get('token');
      if (urlToken !== null && urlToken !== '') {
        try {
          await api.login(urlToken);
          const url = new URL(window.location.href);
          url.searchParams.delete('token');
          window.history.replaceState({}, '', url.toString());
        } catch (error) {
          if (!cancelled) {
            setBootError(errorText(error));
            setPhase('login');
          }
          return;
        }
      }
      if (!cancelled) {
        await loadBootstrap();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadBootstrap]);

  const handleManualLogin = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      setBootError(null);
      try {
        await api.login(loginToken.trim());
        setLoginToken('');
        setPhase('loading');
        await loadBootstrap();
      } catch (error) {
        setBootError(errorText(error));
      }
    },
    [loginToken, loadBootstrap],
  );

  const handleSelectWorkspace = useCallback((id: string) => {
    setSelectedWorkspaceId(id);
    writeStorage('cra2.workspaceId', id);
  }, []);

  const handleAddWorkspace = useCallback(
    async (path: string) => {
      const res = await api.addWorkspace(path);
      const list = await api.workspaces();
      setWorkspaces(list.workspaces);
      setSelectedWorkspaceId(res.workspace.id);
      writeStorage('cra2.workspaceId', res.workspace.id);
    },
    [],
  );

  const handleNewSession = useCallback(async () => {
    if (selectedWorkspaceId === '') {
      throw new Error('请先选择或添加工作区');
    }
    const res = await api.createSession({ workspaceId: selectedWorkspaceId });
    await refreshSessions();
    setActiveSessionId(res.session.id);
    writeStorage('cra2.sessionId', res.session.id);
    writeStorage('cra2.workspaceId', selectedWorkspaceId);
    setChatDraft(undefined);
    setView('chat');
  }, [selectedWorkspaceId, refreshSessions]);

  const handleSelectSession = useCallback((id: string) => {
    setActiveSessionId(id);
    writeStorage('cra2.sessionId', id);
    setChatDraft(undefined);
  }, []);

  const handleDeleteSession = useCallback(
    async (id: string) => {
      try {
        await api.deleteSession(id);
        await refreshSessions();
        if (activeSessionId === id) {
          setActiveSessionId(null);
          try {
            window.localStorage.removeItem('cra2.sessionId');
          } catch {
            // Ignore storage errors.
          }
        }
      } catch (error) {
        setGlobalError(errorText(error));
      }
    },
    [activeSessionId, refreshSessions],
  );

  const handleConfigSaved = useCallback((snapshot: ConfigSnapshot) => {
    setConfig(snapshot);
    setBootstrap((prev) =>
      prev === null
        ? prev
        : {
            ...prev,
            config: snapshot,
            needsOnboarding: snapshot.needs_onboarding,
            defaultPermissionMode: snapshot.settings.permissionMode,
            memoryEnabled: snapshot.settings.memory.enabled,
          },
    );
  }, []);

  const handleOpenSession = useCallback(
    (sessionId: string, draft?: string) => {
      setActiveSessionId(sessionId);
      writeStorage('cra2.sessionId', sessionId);
      setChatDraft(draft);
      setView('chat');
      void refreshSessions().catch((error: unknown) => setGlobalError(errorText(error)));
    },
    [refreshSessions],
  );

  const handleDraftConsumed = useCallback(() => {
    setChatDraft(undefined);
  }, []);

  if (phase === 'loading') {
    return (
      <div className="fullscreen-center">
        <div className="loading">正在加载 code-review-agent2…</div>
      </div>
    );
  }

  if (phase === 'login') {
    return (
      <div className="fullscreen-center">
        <form className="login-card" onSubmit={(event) => void handleManualLogin(event)}>
          <h1>需要登录</h1>
          <p className="muted">
            请通过服务启动时打印的一次性 URL 打开页面，或粘贴其中的 token 换取会话 cookie（仅本机 127.0.0.1）。
          </p>
          {bootError !== null && (
            <div className="alert error" role="alert">
              {bootError}
            </div>
          )}
          <label className="field">
            <span>一次性 token</span>
            <input
              className="input"
              type="password"
              aria-label="token"
              value={loginToken}
              onChange={(event) => setLoginToken(event.target.value)}
            />
          </label>
          <button type="submit" className="btn primary" disabled={loginToken.trim() === ''}>
            登录
          </button>
        </form>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="fullscreen-center">
        <div className="login-card">
          <h1>加载失败</h1>
          <div className="alert error" role="alert">
            {bootError ?? '未知错误'}
          </div>
          <button type="button" className="btn primary" onClick={() => window.location.reload()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  if (phase === 'onboarding' && bootstrap !== null) {
    return (
      <Onboarding
        bootstrap={bootstrap}
        onComplete={async () => {
          await loadBootstrap();
        }}
      />
    );
  }

  if (config === null) {
    return (
      <div className="fullscreen-center">
        <div className="loading">正在加载配置…</div>
      </div>
    );
  }

  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? null;

  return (
    <div className="app-shell">
      <Sidebar
        workspaces={workspaces}
        selectedWorkspaceId={selectedWorkspaceId}
        onSelectWorkspace={handleSelectWorkspace}
        onAddWorkspace={handleAddWorkspace}
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        onDeleteSession={handleDeleteSession}
        view={view}
        onNavigate={(next) => setView(next)}
      />
      <main className="main-area">
        {globalError !== null && (
          <div className="alert error global-alert" role="alert">
            <span>{globalError}</span>
            <button
              type="button"
              className="alert-close"
              aria-label="关闭错误"
              onClick={() => setGlobalError(null)}
            >
              ×
            </button>
          </div>
        )}
        {view === 'chat' && activeSessionId !== null && (
          <ChatView
            key={activeSessionId}
            sessionId={activeSessionId}
            config={config}
            onSessionsChanged={async () => {
              await refreshSessions();
            }}
            {...(chatDraft !== undefined ? { initialDraft: chatDraft } : {})}
            onDraftConsumed={handleDraftConsumed}
          />
        )}
        {view === 'chat' && activeSessionId === null && (
          <div className="page empty-page" data-testid="empty-chat-page">
            <h1>开始使用</h1>
            {workspaces.length === 0 ? (
              <p className="muted">
                还没有工作区。请在左侧输入工作区目录的绝对路径并点击「添加工作区」，然后新建会话。
              </p>
            ) : (
              <p className="muted">
                在左侧选择一个会话，或点击「新建会话」开始新的对话。
                {activeSession === null && selectedWorkspaceId === '' ? '（尚未选择工作区）' : ''}
              </p>
            )}
            <div className="card quick-start">
              <h2>功能入口</h2>
              <ul className="plain-list">
                <li>代码审查：对文件/目录或粘贴的代码给出分级问题清单（默认静态审查）</li>
                <li>文件浏览：查看工作区目录树与文件内容（凭证路径不可直接读取）</li>
                <li>记忆：管理用户/项目长期记忆，确认隔离候选</li>
                <li>用量与缓存：查看逐调用 usage 与缓存命中率</li>
                <li>设置：供应商、模型、权限默认值、上下文阈值与命令超时</li>
              </ul>
            </div>
          </div>
        )}
        {view === 'review' && (
          <ReviewPage
            workspaces={workspaces}
            onOpenSession={handleOpenSession}
          />
        )}
        {view === 'files' && <FilesPage workspaces={workspaces} sessions={sessions} />}
        {view === 'memory' && <MemoryPage workspaces={workspaces} />}
        {view === 'usage' && <UsagePage />}
        {view === 'settings' && <SettingsPage onSaved={handleConfigSaved} />}
        {view === 'help' && <HelpPage />}
      </main>
    </div>
  );
}
