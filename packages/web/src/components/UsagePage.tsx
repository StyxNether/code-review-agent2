import { useEffect, useState, type ReactNode } from 'react';
import type { CallUsageRecord, UsageResponse } from '@cra2/protocol';
import { ApiClientError, api } from '../api';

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

  async function load(): Promise<void> {
    setLoading(true);
    setError(null);
    try {
      setUsage(await api.usage());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function loadSession(sessionId: string): Promise<void> {
    setError(null);
    try {
      const res = await api.usage(sessionId);
      setSessionCalls({ sessionId, calls: res.calls ?? [], summary: res.summary });
    } catch (err) {
      setError(errorText(err));
    }
  }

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
        {usage === null || usage.sessions.length === 0 ? (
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

      {sessionCalls !== null && (
        <section className="card">
          <h2>会话调用明细</h2>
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
        </section>
      )}
    </div>
  );
}
