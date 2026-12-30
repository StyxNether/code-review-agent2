import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { CallUsageRecord, UsageResponse } from '@cra2/protocol';
import { ApiClientError, api } from '../api';
import { createLatestRequestGate, type LatestRequestGate } from '../latest-request';

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function percent(rate: number | undefined): string {
  return rate === undefined ? '—' : `${(rate * 100).toFixed(1)}%`;
}

function num(value: number | undefined): string {
  return value === undefined ? '—' : value.toLocaleString('zh-CN');
}

export function UsagePage(): ReactNode {
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [sessionCalls, setSessionCalls] = useState<{ sessionId: string; calls: CallUsageRecord[]; summary: UsageResponse['summary'] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);
  const usageGateRef = useRef<LatestRequestGate | null>(null);
  if (usageGateRef.current === null) {
    usageGateRef.current = createLatestRequestGate();
  }
  const usageGate = usageGateRef.current;
  const sessionGateRef = useRef<LatestRequestGate | null>(null);
  if (sessionGateRef.current === null) {
    sessionGateRef.current = createLatestRequestGate();
  }
  const sessionGate = sessionGateRef.current;

  useEffect(() => {
    return () => {
      usageGate.invalidate();
      sessionGate.invalidate();
    };
  }, [usageGate, sessionGate]);

  const load = useCallback(async (): Promise<void> => {
    const seq = usageGate.next();
    setLoading(true);
    setError(null);
    try {
      const res = await api.usage();
      if (!usageGate.isCurrent(seq)) {
        return;
      }
      setUsage(res);
    } catch (err) {
      if (!usageGate.isCurrent(seq)) {
        return;
      }
      setError(errorText(err));
    } finally {
      if (usageGate.isCurrent(seq)) {
        setLoading(false);
      }
    }
  }, [usageGate]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadSession = useCallback(
    async (sessionId: string): Promise<void> => {
      const seq = sessionGate.next();
      setSessionLoading(true);
      setError(null);
      setSessionCalls(null);
      try {
        const res = await api.usage(sessionId);
        if (!sessionGate.isCurrent(seq)) {
          return;
        }
        setSessionCalls({ sessionId, calls: res.calls ?? [], summary: res.summary });
      } catch (err) {
        if (!sessionGate.isCurrent(seq)) {
          return;
        }
        setError(errorText(err));
      } finally {
        if (sessionGate.isCurrent(seq)) {
          setSessionLoading(false);
        }
      }
    },
    [sessionGate],
  );

  const summary = usage?.summary;

  return (
    <div className="page usage-page" data-testid="usage-page">
      <div className="page-head">
        <h1>用量与缓存</h1>
        <button type="button" className="btn small" onClick={() => void load()} disabled={loading}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>
      {error !== null && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}
      {summary !== undefined && (
        <section className="stat-grid">
          <div className="stat-card">
            <div className="stat-label">模型调用</div>
            <div className="stat-value">{num(summary.calls)}</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">输入 tokens</div>
            <div className="stat-value">{num(summary.inputTokens)}</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">输出 tokens</div>
            <div className="stat-value">{num(summary.outputTokens)}</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">缓存 tokens</div>
            <div className="stat-value">{summary.cachedTokens === undefined ? '未知' : num(summary.cachedTokens)}</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">加权缓存命中率</div>
            <div className="stat-value">{percent(summary.cacheHitRate)}</div>
          </div>
        </section>
      )}

      {summary?.byModel !== undefined && Object.keys(summary.byModel).length > 0 && (
        <section className="card">
          <h2>按模型拆分</h2>
          <table className="data-table">
            <thead>
              <tr>
                <th>模型</th>
                <th>调用</th>
                <th>输入</th>
                <th>输出</th>
                <th>缓存 / 命中率</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(summary.byModel).map(([model, stats]) => (
                <tr key={model}>
                  <td className="mono">{model}</td>
                  <td>{stats.calls}</td>
                  <td>{num(stats.inputTokens)}</td>
                  <td>{num(stats.outputTokens)}</td>
                  <td>
                    {stats.cachedTokens === undefined ? '未知' : num(stats.cachedTokens)} /{' '}
                    {percent(stats.cacheHitRate)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="card">
        <h2>按会话统计</h2>
        {loading && usage === null ? (
          <div className="loading" data-testid="usage-loading">
            加载用量中…
          </div>
        ) : usage === null || usage.sessions.length === 0 ? (
          <div className="muted">暂无用量记录</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>会话</th>
                <th>调用</th>
                <th>输入</th>
                <th>输出</th>
                <th>缓存 / 命中率</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {usage.sessions.map((entry) => (
                <tr key={entry.sessionId}>
                  <td>{entry.title || entry.sessionId}</td>
                  <td>{entry.summary.calls}</td>
                  <td>{num(entry.summary.inputTokens)}</td>
                  <td>{num(entry.summary.outputTokens)}</td>
                  <td>
                    {entry.summary.cachedTokens === undefined ? '未知' : num(entry.summary.cachedTokens)} /{' '}
                    {percent(entry.summary.cacheHitRate)}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => void loadSession(entry.sessionId)}
                    >
                      调用明细
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {(sessionLoading || sessionCalls !== null) && (
        <section className="card">
          <h2>会话调用明细</h2>
          {sessionLoading && (
            <div className="loading" data-testid="usage-session-loading">
              加载会话调用明细中…
            </div>
          )}
          {!sessionLoading && sessionCalls !== null && (
            <>
              <div className="muted">
                会话 {sessionCalls.sessionId} · 调用 {sessionCalls.summary.calls} 次 · 缓存命中{' '}
                {percent(sessionCalls.summary.cacheHitRate)}
              </div>
              {sessionCalls.calls.length === 0 ? (
                <div className="muted">暂无调用</div>
              ) : (
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>模型</th>
                      <th>输入/输出</th>
                      <th>缓存</th>
                      <th>epoch</th>
                      <th>耗时</th>
                      <th>指纹（request）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessionCalls.calls.map((call) => (
                      <tr key={call.id}>
                        <td>{call.callIndex}</td>
                        <td>{call.model}</td>
                        <td>
                          {num(call.inputTokens)} / {num(call.outputTokens)}
                        </td>
                        <td>
                          {call.cachedTokens === undefined ? '未知' : num(call.cachedTokens)}（{percent(call.cacheHitRate)}）
                        </td>
                        <td>{call.contextEpoch ?? '—'}</td>
                        <td>{call.durationMs === undefined ? '—' : `${Math.round(call.durationMs)} ms`}</td>
                        <td className="mono small-text" title={call.requestPrefixFingerprint ?? ''}>
                          {call.requestPrefixFingerprint !== undefined
                            ? `${call.requestPrefixFingerprint.slice(0, 12)}…`
                            : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
