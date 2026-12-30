import { describe, expect, it } from 'vitest';
import { runMemoryMutation } from '../src/memory-actions';

interface Sinks {
  error: string | null;
  notice: string | null;
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
}

function makeSinks(): Sinks {
  const sinks: Sinks = {
    error: null,
    notice: null,
    setError(message) {
      sinks.error = message;
    },
    setNotice(message) {
      sinks.notice = message;
    },
  };
  return sinks;
}

describe('memory mutation flow', () => {
  it('returns false on failure, keeps the error visible, and skips refresh', async () => {
    const sinks = makeSinks();
    let refreshed = false;
    const ok = await runMemoryMutation({
      action: async () => {
        throw new Error('记忆内容超过 1000 字符上限');
      },
      successMessage: '记忆内容已更新',
      refresh: async () => {
        refreshed = true;
      },
      setError: sinks.setError,
      setNotice: sinks.setNotice,
    });
    expect(ok).toBe(false);
    expect(sinks.error).toBe('记忆内容超过 1000 字符上限');
    expect(sinks.notice).toBeNull();
    expect(refreshed).toBe(false);
  });

  it('returns true on success, reports stale mirror, and isolates refresh failures', async () => {
    const sinks = makeSinks();
    const ok = await runMemoryMutation({
      action: async () => ({ mirrorStale: true }),
      successMessage: '记忆内容已更新',
      refresh: async () => {
        throw new Error('列表暂时不可用');
      },
      setError: sinks.setError,
      setNotice: sinks.setNotice,
    });
    expect(ok).toBe(true);
    expect(sinks.notice).toContain('记忆内容已更新');
    expect(sinks.notice).toContain('Markdown 镜像重建失败');
    expect(sinks.error).toContain('操作已完成，但刷新列表失败');
  });

  it('returns true and clears errors on a normal successful mutation', async () => {
    const sinks = makeSinks();
    let refreshed = false;
    const ok = await runMemoryMutation({
      action: async () => ({ mirrorStale: false }),
      successMessage: '已软删除记忆',
      refresh: async () => {
        refreshed = true;
      },
      setError: sinks.setError,
      setNotice: sinks.setNotice,
    });
    expect(ok).toBe(true);
    expect(sinks.error).toBeNull();
    expect(sinks.notice).toBe('已软删除记忆');
    expect(refreshed).toBe(true);
  });
});
