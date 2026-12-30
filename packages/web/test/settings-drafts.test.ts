import { describe, expect, it } from 'vitest';
import type { Settings } from '@cra2/protocol';
import { settingsDraftsFromSettings, settingsFromDrafts } from '../src/settings-drafts';

const BASE: Settings = {
  permissionMode: 'ask',
  rounds: { default: 10, limit: 50 },
  memory: { enabled: true },
  compaction: { threshold: 0.8 },
  command: { timeoutMs: 120_000 },
};

describe('settings numeric drafts', () => {
  it('initializes string drafts from settings', () => {
    expect(settingsDraftsFromSettings(BASE)).toEqual({
      threshold: '0.8',
      timeoutMs: '120000',
      roundsDefault: '10',
      roundsLimit: '50',
    });
  });

  it('accepts valid fractional thresholds and parses all fields on save', () => {
    const parsed = settingsFromDrafts(BASE, {
      threshold: '0.9',
      timeoutMs: '30000',
      roundsDefault: '20',
      roundsLimit: '40',
    });
    expect(parsed.compaction.threshold).toBe(0.9);
    expect(parsed.command.timeoutMs).toBe(30000);
    expect(parsed.rounds).toEqual({ default: 20, limit: 40 });
    expect(parsed.permissionMode).toBe('ask');
    expect(parsed.memory.enabled).toBe(true);
  });

  it('rejects empty, intermediate and out-of-range values with readable errors', () => {
    const withDrafts = (patch: Partial<Parameters<typeof settingsFromDrafts>[1]>) =>
      settingsFromDrafts(BASE, { ...settingsDraftsFromSettings(BASE), ...patch });

    expect(() => withDrafts({ threshold: '' })).toThrow(/上下文压缩阈值不能为空/);
    expect(() => withDrafts({ threshold: '0.' })).toThrow(/上下文压缩阈值/);
    expect(() => withDrafts({ threshold: '0' })).toThrow(/上下文压缩阈值/);
    expect(() => withDrafts({ threshold: '9' })).toThrow(/上下文压缩阈值/);
    expect(() => withDrafts({ timeoutMs: '' })).toThrow(/命令超时不能为空/);
    expect(() => withDrafts({ timeoutMs: '0' })).toThrow(/命令超时/);
    expect(() => withDrafts({ timeoutMs: '1.5' })).toThrow(/命令超时/);
    expect(() => withDrafts({ timeoutMs: '600001' })).toThrow(/命令超时/);
    expect(() => withDrafts({ roundsDefault: '0' })).toThrow(/默认轮次/);
    expect(() => withDrafts({ roundsLimit: '51' })).toThrow(/轮次上限/);
    expect(() => withDrafts({ roundsDefault: '20', roundsLimit: '10' })).toThrow(
      /默认轮次不能大于轮次上限/,
    );
  });
});
