import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type {
  Approval,
  ConfigSnapshot,
  EphemeralEvent,
  EventEnvelope,
  PermissionMode,
  SessionDetailResponse,
} from '@cra2/protocol';
import { ApiClientError, api } from '../api';
import {
  RIGHT_PANEL_ELEMENT_ID,
  RIGHT_PANEL_NARROW_QUERY,
  browserStorage,
  isNarrowLayout,
  readRightPanelCollapsed,
  readRightPanelPreference,
  rightPanelToggleLabel,
  writeRightPanelCollapsed,
} from '../right-panel';
import {
  applyDurableEvent,
  applyEphemeralEvent,
  createChatState,
  isReviewSessionDetail,
  messagesFromDetail,
  toolResultContent,
  type ChatMessageView,
  type ChatStreamState,
} from '../state';
import type { FileLinkTarget } from '../file-links';
import { ApprovalModal, type ApprovalDecisionInput } from './ApprovalModal';
import { EventStream } from './EventStream';
import { Markdown } from './Markdown';
import { ToolCard, toolLabel } from './ToolCard';
import { sanitizeToolOutputText } from '../tool-artifact';

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

interface ModelOption {
  ref: string;
  label: string;
}

function modelOptions(config: ConfigSnapshot, current?: string): ModelOption[] {
  const options: ModelOption[] = [];
  for (const provider of config.models?.providers ?? []) {
    for (const model of provider.models) {
      const name = typeof model === 'string' ? model : model.name;
      options.push({ ref: `${provider.name}/${name}`, label: `${provider.name} / ${name}` });
    }
  }
  if (current !== undefined && !options.some((option) => option.ref === current)) {
    options.unshift({ ref: current, label: current });
  }
  return options;
}

function formatPercent(rate: number | undefined): string {
  return rate === undefined ? '—' : `${(rate * 100).toFixed(1)}%`;
}

function formatTokens(value: number | undefined): string {
  return value === undefined ? '—' : value.toLocaleString('zh-CN');
}

const PERMISSION_LABELS: Record<string, string> = {
  ask: 'ask（变更前确认）',
  auto: 'auto（风险审批）',
  full: 'full（完全访问）',
};

const PLAN_STATUS_LABELS: Record<string, string> = {
  pending: '待办',
  in_progress: '进行中',
  completed: '已完成',
  cancelled: '已取消',
};

const CHANGE_KIND_LABELS: Record<string, string> = {
  create: '新建',
  update: '修改',
  delete: '删除',
};

/** Permission selector locked while a run is active (server rejects PATCH with 409 run_active). */
export function PermissionModeSelect({
  value,
  running,
  onRequestChange,
}: {
  value: PermissionMode;
  running: boolean;
  onRequestChange: (next: PermissionMode) => void;
}): ReactNode {
  return (
    <select
      aria-label="权限模式"
      value={value}
      disabled={running}
      title={running ? '运行中不能切换权限模式，请等待当前运行结束或先取消运行' : undefined}
      onChange={(event) => {
        const next = event.target.value as PermissionMode;
        if (next === value || running) {
          event.target.value = value;
          return;
        }
        const confirmed =
          typeof window === 'undefined'
            ? true
            : window.confirm(`确认将权限模式从 ${value} 切换为 ${next}？`);
        if (!confirmed) {
          event.target.value = value;
          return;
        }
        onRequestChange(next);
      }}
    >
      {(['ask', 'auto', 'full'] as const).map((mode) => (
        <option key={mode} value={mode}>
          {PERMISSION_LABELS[mode]}
        </option>
      ))}
    </select>
  );
}

export interface ChatViewProps {
  sessionId: string;
  config: ConfigSnapshot;
  onSessionsChanged: () => Promise<void> | void;
  onOpenFile?: (workspaceId: string, target: FileLinkTarget) => void;
  initialDraft?: string;
  onDraftConsumed?: () => void;
}

export function ChatView({
  sessionId,
  config,
  onSessionsChanged,
  onOpenFile,
  initialDraft,
  onDraftConsumed,
}: ChatViewProps): ReactNode {
  const [detail, setDetail] = useState<SessionDetailResponse | null>(null);
  const [chat, setChat] = useState<ChatStreamState>(() => createChatState());
  const [pendingApprovals, setPendingApprovals] = useState<Approval[]>([]);
  const [streamStart, setStreamStart] = useState<{ after: number; key: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [approvalError, setApprovalError] = useState<string | undefined>(undefined);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState(true);
  const [panelCollapsed, setPanelCollapsed] = useState<boolean>(() =>
    readRightPanelCollapsed(browserStorage(), isNarrowLayout()),
  );
  const [dismissedApprovalId, setDismissedApprovalId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [connected, setConnected] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const approvalReopenRef = useRef<HTMLButtonElement | null>(null);
  const refreshRevisionRef = useRef(0);
  const approvalsRevisionRef = useRef(0);

  // When there is no explicit preference yet, follow breakpoint changes so a
  // narrow window starts compact instead of squeezing the main column.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia(RIGHT_PANEL_NARROW_QUERY);
    const handleChange = (event: MediaQueryListEvent): void => {
      if (readRightPanelPreference(browserStorage()) !== null) {
        return;
      }
      setPanelCollapsed(event.matches);
    };
    media.addEventListener('change', handleChange);
    return () => {
      media.removeEventListener('change', handleChange);
    };
  }, []);

  function toggleRightPanel(): void {
    const next = !panelCollapsed;
    setPanelCollapsed(next);
    writeRightPanelCollapsed(browserStorage(), next);
  }

  const refreshApprovals = useCallback(async () => {
    try {
      const res = await api.approvals('pending', sessionId);
      setPendingApprovals(res.approvals);
    } catch {
      // Pending list refresh is best-effort.
    }
  }, [sessionId]);

  const refreshDetail = useCallback(async () => {
    const [detailRes, pendingRes] = await Promise.all([
      api.sessionDetail(sessionId),
      api.approvals('pending', sessionId),
    ]);
    const running = detailRes.runs.some((run) => run.status === 'running');
    setDetail(detailRes);
    setPendingApprovals(pendingRes.approvals);
    setChat((prev) => ({
      ...prev,
      messages: messagesFromDetail(detailRes),
      usage: detailRes.usage,
      running,
      // The session detail carries the authoritative effective budget after
      // model switches; sync the last status snapshot so it does not keep
      // showing the previous model's budget until the next run starts.
      ...(prev.status !== undefined
        ? { status: { ...prev.status, maxContextTokens: detailRes.maxContextTokens } }
        : {}),
      ...(running ? {} : { streaming: {} }),
    }));
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // Fetch events first, then the session detail. The detail snapshot is
        // therefore at least as new as the event replay; any events written in
        // between are replayed by the SSE stream starting at latestSeq.
        const eventsRes = await api.events(sessionId, 0);
        const [detailRes, pendingRes] = await Promise.all([
          api.sessionDetail(sessionId),
          api.approvals('pending', sessionId),
        ]);
        if (cancelled) {
          return;
        }
        let state = createChatState();
        for (const raw of eventsRes.events) {
          state = applyDurableEvent(state, raw as EventEnvelope);
        }
        state = {
          ...state,
          lastSeq: eventsRes.latestSeq,
          messages: messagesFromDetail(detailRes),
          usage: detailRes.usage,
          running: detailRes.runs.some((run) => run.status === 'running'),
          streaming: {},
          approvalsRevision: 0,
          refreshRevision: 0,
        };
        setDetail(detailRes);
        setChat(state);
        setPendingApprovals(pendingRes.approvals);
        setTitleDraft(detailRes.session.title);
        setStreamStart({ after: eventsRes.latestSeq, key: 1 });
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(errorText(err));
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    if (initialDraft !== undefined && initialDraft !== '') {
      setInput(initialDraft);
      onDraftConsumed?.();
    }
    // Only consume the draft once when the view mounts for a new session.
  }, []);

  useEffect(() => {
    if (chat.refreshRevision > refreshRevisionRef.current) {
      refreshRevisionRef.current = chat.refreshRevision;
      void refreshDetail()
        .then(() => onSessionsChanged())
        .catch((err: unknown) => setError(errorText(err)));
    }
  }, [chat.refreshRevision, refreshDetail, onSessionsChanged]);

  useEffect(() => {
    if (chat.approvalsRevision > approvalsRevisionRef.current) {
      approvalsRevisionRef.current = chat.approvalsRevision;
      void refreshApprovals();
    }
  }, [chat.approvalsRevision, refreshApprovals]);

  const handleDurable = useCallback((envelope: EventEnvelope) => {
    setChat((prev) => applyDurableEvent(prev, envelope));
  }, []);
  const handleEphemeral = useCallback((event: EphemeralEvent) => {
    setChat((prev) => applyEphemeralEvent(prev, event));
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: 'end' });
  }, [chat.messages.length, chat.streaming]);

  useEffect(() => {
    if (dismissedApprovalId === null) {
      return;
    }
    // Focus lands on the control that reopens the dismissed approval instead of
    // being lost after the dialog's own focus-restore targets a disabled button.
    approvalReopenRef.current?.focus();
  }, [dismissedApprovalId]);

  useEffect(() => {
    if (
      dismissedApprovalId !== null &&
      !pendingApprovals.some((approval) => approval.id === dismissedApprovalId)
    ) {
      setDismissedApprovalId(null);
    }
  }, [pendingApprovals, dismissedApprovalId]);

  async function handleSend(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if (detail !== null && isReviewSessionDetail(detail)) {
      return;
    }
    const text = input.trim();
    if (text === '' || sending || chat.running) {
      return;
    }
    setSending(true);
    setError(null);
    setActionNotice(null);
    const clientMessageId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `msg-${String(Date.now())}-${String(Math.random()).slice(2)}`;
    const localId = `local-${clientMessageId}`;
    const localMessage: ChatMessageView = {
      id: localId,
      role: 'user',
      kind: 'user',
      content: text,
      local: true,
      createdAt: new Date().toISOString(),
    };
    setChat((prev) => ({
      ...prev,
      messages: [...prev.messages, localMessage],
      running: true,
    }));
    setInput('');
    try {
      await api.sendMessage(sessionId, { text, clientMessageId });
    } catch (err) {
      setChat((prev) => ({
        ...prev,
        messages: prev.messages.filter((message) => message.id !== localId),
        running: false,
      }));
      setInput(text);
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  }

  async function saveTitle(): Promise<void> {
    if (detail === null) {
      return;
    }
    const next = titleDraft.trim();
    if (next === '' || next === detail.session.title) {
      setTitleDraft(detail.session.title);
      return;
    }
    try {
      const res = await api.patchSession(sessionId, { title: next });
      setDetail((prev) => (prev === null ? prev : { ...prev, session: res.session }));
      setActionNotice('会话标题已更新');
      await onSessionsChanged();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function changeModel(modelRef: string): Promise<void> {
    if (detail === null || modelRef === detail.session.modelRef) {
      return;
    }
    try {
      const res = await api.patchSession(sessionId, { modelRef });
      setDetail((prev) => (prev === null ? prev : { ...prev, session: res.session }));
      setActionNotice(
        `已切换模型为 ${modelRef}（保留历史对话${res.needsCompaction === true ? '；上下文将在下次调用前压缩' : ''}）`,
      );
      await onSessionsChanged();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function archiveSession(): Promise<void> {
    if (!window.confirm('确认归档该会话？归档后不在默认列表显示，可通过历史会话接口恢复。')) {
      return;
    }
    try {
      const res = await api.patchSession(sessionId, { archived: true });
      setDetail((prev) => (prev === null ? prev : { ...prev, session: res.session }));
      setActionNotice('会话已归档');
      await onSessionsChanged();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function changePermission(permissionMode: string): Promise<void> {
    if (detail === null || chat.running || permissionMode === detail.session.permissionMode) {
      return;
    }
    try {
      const res = await api.patchSession(sessionId, {
        permissionMode: permissionMode as 'ask' | 'auto' | 'full',
      });
      setDetail((prev) => (prev === null ? prev : { ...prev, session: res.session }));
      setActionNotice(
        permissionMode === 'full'
          ? '权限模式已切换为 full（普通操作免审批，但仍受凭证与工作区外门禁约束）'
          : `权限模式已切换为 ${permissionMode}`,
      );
      await onSessionsChanged();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleCancel(): Promise<void> {
    try {
      const res = await api.cancel(sessionId);
      setActionNotice(res.cancelled ? '已请求取消当前运行' : '当前没有运行中的任务');
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleUndo(): Promise<void> {
    setConfirmUndo(false);
    setError(null);
    try {
      const res = await api.undo(sessionId, restoreFiles);
      if (res.undone === true) {
        const restored = res.restoredFileChanges?.length ?? 0;
        setActionNotice(restored > 0 ? `已撤销上一轮并恢复 ${String(restored)} 个文件` : '已撤销上一轮');
      } else {
        setActionNotice('没有可撤销的轮次');
      }
      await refreshDetail();
      await onSessionsChanged();
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function handleDecision(input: ApprovalDecisionInput): Promise<void> {
    const approval = pendingApprovals[0];
    if (approval === undefined) {
      return;
    }
    setDeciding(true);
    setApprovalError(undefined);
    try {
      await api.decideApproval(approval.id, input);
      setActionNotice(input.allow ? '已允许该操作' : '已拒绝该操作');
      setDismissedApprovalId(null);
      await refreshApprovals();
    } catch (err) {
      setApprovalError(errorText(err));
      await refreshApprovals();
    } finally {
      setDeciding(false);
    }
  }

  const modelChoice = useMemo(
    () => modelOptions(config, detail?.session.modelRef),
    [config, detail?.session.modelRef],
  );
  const visibleMessages = chat.messages.filter(
    (message) => message.role === 'user' || message.role === 'assistant',
  );
  const streamingEntries = Object.entries(chat.streaming).filter(
    ([, entry]) => entry.text !== '' || entry.reasoning !== '',
  );
  const usage = chat.usage ?? detail?.usage;
  const latestSnapshot = detail?.snapshots.at(-1);
  const workspaceId = detail?.workspace?.id ?? detail?.session.workspaceId ?? '';
  const handleFileLink = useMemo(
    () =>
      onOpenFile === undefined
        ? undefined
        : (target: FileLinkTarget) => {
            onOpenFile(workspaceId, target);
          },
    [onOpenFile, workspaceId],
  );
  const activeApproval = pendingApprovals[0];
  const approvalDismissed =
    activeApproval !== undefined && dismissedApprovalId === activeApproval.id;
  const reviewReadOnly = detail !== null && isReviewSessionDetail(detail);

  if (loading) {
    return (
      <div className="chat-view">
        <div className="loading" role="status">
          正在加载会话…
        </div>
      </div>
    );
  }
  if (detail === null) {
    return (
      <div className="chat-view">
        <div className="alert error" role="alert">{error ?? '会话加载失败'}</div>
      </div>
    );
  }

  return (
    <div className="chat-view" data-testid="chat-view">
      {streamStart !== null && (
        <EventStream
          sessionId={sessionId}
          afterSeq={streamStart.after}
          onDurable={handleDurable}
          onEphemeral={handleEphemeral}
          onConnectionChange={setConnected}
        />
      )}
      <header className="chat-header">
        <div className="chat-title-row">
          <input
            className="title-input"
            aria-label="会话标题"
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={() => void saveTitle()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.currentTarget.blur();
              }
            }}
          />
          <span
            className={`connection-dot ${connected ? 'online' : 'offline'}`}
            role="img"
            aria-label={connected ? '事件流已连接' : '事件流未连接'}
            title={connected ? '事件流已连接' : '事件流未连接'}
          />
        </div>
        <div className="chat-controls">
          <label className="control">
            <span>模型</span>
            <select
              aria-label="模型选择"
              value={detail.session.modelRef}
              onChange={(event) => void changeModel(event.target.value)}
            >
              {modelChoice.map((option) => (
                <option key={option.ref} value={option.ref}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="control">
            <span>权限</span>
            <PermissionModeSelect
              value={detail.session.permissionMode}
              running={chat.running}
              onRequestChange={(next) => void changePermission(next)}
            />
          </label>
          <div className="header-actions">
            {activeApproval !== undefined && approvalDismissed && (
              <button
                ref={approvalReopenRef}
                type="button"
                className="btn primary"
                data-testid="approval-reopen"
                onClick={() => setDismissedApprovalId(null)}
              >
                处理待审批（{pendingApprovals.length}）
              </button>
            )}
            {chat.running && (
              <button type="button" className="btn danger" onClick={() => void handleCancel()}>
                取消运行
              </button>
            )}
            <a
              className="btn link-btn"
              href={api.sessionExportUrl(sessionId, 'md')}
              download={`session-${sessionId}.md`}
            >
              导出 MD
            </a>
            <a
              className="btn link-btn"
              href={api.sessionExportUrl(sessionId, 'json')}
              download={`session-${sessionId}.json`}
            >
              导出 JSON
            </a>
            <button type="button" className="btn" onClick={() => void archiveSession()}>
              归档
            </button>
            <button
              type="button"
              className="btn"
              data-testid="right-panel-toggle"
              aria-expanded={!panelCollapsed}
              aria-controls={RIGHT_PANEL_ELEMENT_ID}
              aria-label={rightPanelToggleLabel(panelCollapsed)}
              title={rightPanelToggleLabel(panelCollapsed)}
              onClick={toggleRightPanel}
            >
              {rightPanelToggleLabel(panelCollapsed)}
            </button>
          </div>
        </div>
        {detail.session.permissionMode === 'full' && (
          <div className="hint">full 模式抑制普通审批，但凭证类读取与工作区外访问仍需显式允许规则。</div>
        )}
      </header>

      {actionNotice !== null && (
        <div className="alert info" role="status">
          <span>{actionNotice}</span>
          <button type="button" className="alert-close" onClick={() => setActionNotice(null)} aria-label="关闭提示">
            ×
          </button>
        </div>
      )}
      {error !== null && (
        <div className="alert error" role="alert">
          <span>{error}</span>
          <button type="button" className="alert-close" onClick={() => setError(null)} aria-label="关闭错误">
            ×
          </button>
        </div>
      )}

      <div className="chat-body">
        <section className="chat-column">
          <div className="messages" data-testid="messages">
            {visibleMessages.length === 0 && streamingEntries.length === 0 && (
              <div className="empty-chat">
                <h2>开始新的对话</h2>
                <p>描述你想完成的修改或问题；助手会阅读、搜索并编辑工作区内的文件，修改前会按权限模式请求确认。</p>
              </div>
            )}
            {visibleMessages.map((message) =>
              message.role === 'user' ? (
                <div className="msg user" key={message.id} data-testid="message-user">
                  <div className="msg-role">你</div>
                  <div className="bubble user">{message.content}</div>
                </div>
              ) : (
                <div className="msg assistant" key={message.id} data-testid="message-assistant">
                  <div className="msg-role">助手</div>
                  <div className="bubble assistant">
                    {message.content !== '' && <Markdown content={message.content} onFileLink={handleFileLink} />}
                    {message.toolCalls?.map((call) => (
                      <ToolCard
                        key={call.id}
                        sessionId={sessionId}
                        call={call}
                        event={chat.tools[call.id]}
                        resultContent={toolResultContent(chat.messages, call.id)}
                      />
                    ))}
                  </div>
                </div>
              ),
            )}
            {streamingEntries.map(([messageId, entry]) => (
              <div
                className="msg assistant streaming"
                key={messageId}
                data-testid="message-streaming"
                role="status"
                aria-live="polite"
                aria-atomic="false"
              >
                <div className="msg-role">助手</div>
                <div className="bubble assistant">
                  {entry.reasoning !== '' && (
                    <details className="reasoning">
                      <summary>思考过程</summary>
                      <pre>{entry.reasoning}</pre>
                    </details>
                  )}
                  {entry.text !== '' ? (
                    <Markdown content={entry.text} onFileLink={handleFileLink} highlightCode={false} />
                  ) : (
                    <span className="muted">正在生成…</span>
                  )}
                  <span className="cursor" aria-hidden="true">▍</span>
                </div>
              </div>
            ))}
            {chat.running && streamingEntries.length === 0 && (
              <div className="msg assistant" role="status" aria-live="polite">
                <div className="msg-role">助手</div>
                <div className="bubble assistant thinking">正在处理…（等待模型或工具完成）</div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {reviewReadOnly ? (
            <div className="composer review-readonly" data-testid="review-session-readonly" role="status">
              <span className="muted">
                代码审查会话为只读记录，不能在聊天中继续发送消息；请在审查页使用「一键进入修复会话」创建普通修复会话。
              </span>
            </div>
          ) : (
            <form className="composer" onSubmit={(event) => void handleSend(event)}>
              <textarea
                className="composer-input"
                aria-label="消息输入"
                placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
                value={input}
                rows={3}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={handleComposerKeyDown}
                disabled={sending}
              />
              <div className="composer-actions">
                <span className="muted">
                  {chat.running ? '运行中，可先取消再发送新消息' : '修改确认由权限模式决定'}
                </span>
                <button
                  type="submit"
                  className="btn primary"
                  data-testid="send-button"
                  disabled={sending || chat.running || input.trim() === ''}
                >
                  {sending ? '发送中…' : '发送'}
                </button>
              </div>
            </form>
          )}
        </section>

        <aside
          id={RIGHT_PANEL_ELEMENT_ID}
          className="right-panel"
          data-testid="right-panel"
          aria-label="会话信息面板"
          hidden={panelCollapsed}
        >
            <section className="panel-section">
              <h3>状态</h3>
              <div className="kv-grid">
                <span>运行</span>
                <strong>{chat.running ? '进行中' : '空闲'}</strong>
                <span>轮次</span>
                <strong>
                  {chat.status?.round ?? '—'} / {chat.status?.maxRounds ?? '—'}
                </strong>
                <span>工具调用</span>
                <strong>{chat.status?.toolCallCount ?? 0}</strong>
                <span>上下文</span>
                <strong>
                  {formatTokens(chat.status?.contextTokens ?? latestSnapshot?.tokensAfter)} /{' '}
                  {formatTokens(chat.status?.maxContextTokens ?? detail.maxContextTokens)}
                </strong>
                <span>待审批</span>
                <strong>{pendingApprovals.length}</strong>
                <span>工作区</span>
                <strong className="ellipsis" title={detail.workspace?.path ?? ''}>
                  {detail.workspace?.name ?? '—'}
                </strong>
              </div>
              {chat.status?.note !== undefined && <div className="hint">{chat.status.note}</div>}
            </section>

            <section className="panel-section">
              <h3>计划 TODO</h3>
              {chat.plan.length === 0 ? (
                <div className="muted">暂无计划</div>
              ) : (
                <ul className="plan-list">
                  {chat.plan.map((item) => (
                    <li key={item.id} className={`plan-item plan-${item.status}`}>
                      <span className="plan-status">{PLAN_STATUS_LABELS[item.status] ?? item.status}</span>
                      <span>{item.title}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="panel-section">
              <h3>工具时间线</h3>
              {chat.toolOrder.length === 0 ? (
                <div className="muted">暂无工具调用</div>
              ) : (
                <div className="timeline">
                  {chat.toolOrder.map((toolCallId) => {
                    const toolEvent = chat.tools[toolCallId];
                    if (toolEvent === undefined) {
                      return null;
                    }
                    const statusLabel =
                      toolEvent.status === 'completed'
                        ? toolEvent.ok === true
                          ? '成功'
                          : '失败'
                        : '运行中';
                    const statusClass =
                      toolEvent.status === 'completed' ? (toolEvent.ok === true ? 'ok' : 'failed') : 'running';
                    return (
                      <div className="timeline-item" key={toolCallId}>
                        <div className="timeline-head">
                          <strong>{toolLabel(toolEvent.tool)}</strong>
                          <span className={`badge tool-badge-${statusClass}`}>{statusLabel}</span>
                        </div>
                        {toolEvent.purpose !== undefined && toolEvent.purpose !== '' && (
                          <div className="muted">{toolEvent.purpose}</div>
                        )}
                        <div className="tool-args">{toolEvent.argsSummary}</div>
                        {toolEvent.durationMs !== undefined && (
                          <div className="muted">耗时 {Math.round(toolEvent.durationMs)} ms</div>
                        )}
                        {toolEvent.error !== undefined && (
                          <div className="tool-error">
                            {sanitizeToolOutputText(toolEvent.error, toolEvent.tool)}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="panel-section">
              <h3>变更与回滚</h3>
              {detail.changes.length === 0 ? (
                <div className="muted">暂无文件变更</div>
              ) : (
                <div className="changes">
                  {detail.changes.map((change) => (
                    <details className="change-item" key={change.snapshotId}>
                      <summary>
                        <span className={`badge change-${change.kind}`}>
                          {CHANGE_KIND_LABELS[change.kind] ?? change.kind}
                        </span>{' '}
                        {change.path}{' '}
                        <span className="change-stats">
                          +{change.addedLines} -{change.removedLines}
                        </span>
                      </summary>
                      <pre className="diff-preview">{change.diff}</pre>
                    </details>
                  ))}
                </div>
              )}
              <div className="undo-box">
                {confirmUndo ? (
                  <div className="undo-confirm" data-testid="undo-confirm">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={restoreFiles}
                        onChange={(event) => setRestoreFiles(event.target.checked)}
                      />
                      同时恢复该轮文件改动
                    </label>
                    <div className="undo-actions">
                      <button type="button" className="btn primary" onClick={() => void handleUndo()}>
                        确认撤销
                      </button>
                      <button type="button" className="btn" onClick={() => setConfirmUndo(false)}>
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    data-testid="undo-button"
                    disabled={chat.running}
                    onClick={() => setConfirmUndo(true)}
                  >
                    撤销上一轮
                  </button>
                )}
              </div>
            </section>

            <section className="panel-section">
              <h3>用量与缓存</h3>
              <div className="kv-grid">
                <span>模型调用</span>
                <strong>{usage?.calls ?? 0}</strong>
                <span>输入 / 输出</span>
                <strong>
                  {formatTokens(usage?.inputTokens)} / {formatTokens(usage?.outputTokens)}
                </strong>
                <span>缓存命中</span>
                <strong>
                  {usage?.cachedTokens === undefined ? '未知' : formatTokens(usage.cachedTokens)}（
                  {formatPercent(usage?.cacheHitRate)}）
                </strong>
                <span>推理 tokens</span>
                <strong>{formatTokens(usage?.reasoningTokens)}</strong>
                <span>上下文 epoch</span>
                <strong>{detail.session.contextEpoch}</strong>
                {latestSnapshot !== undefined && (
                  <>
                    <span>最近压缩</span>
                    <strong>
                      {formatTokens(latestSnapshot.tokensBefore)} → {formatTokens(latestSnapshot.tokensAfter)}
                    </strong>
                  </>
                )}
              </div>
              {chat.notices.length > 0 && (
                <ul className="notice-list">
                  {chat.notices.map((notice) => (
                    <li key={notice.id}>{notice.text}</li>
                  ))}
                </ul>
              )}
            </section>
        </aside>
      </div>

      {activeApproval !== undefined && !approvalDismissed && (
        <ApprovalModal
          key={activeApproval.id}
          approval={activeApproval}
          pendingCount={pendingApprovals.length}
          deciding={deciding}
          {...(approvalError !== undefined ? { error: approvalError } : {})}
          fallbackCwd={detail.workspace?.pathReal ?? detail.workspace?.path}
          onClose={() => setDismissedApprovalId(activeApproval.id)}
          onDecision={(decision) => void handleDecision(decision)}
        />
      )}
    </div>
  );
}
