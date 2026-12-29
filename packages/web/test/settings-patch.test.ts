import { describe, expect, it } from 'vitest';
import type { Settings } from '@cra2/protocol';
import { diffSettings, isSettingsPatchEmpty } from '../src/settings-patch';

const BASE: Settings = {
  permissionMode: 'ask',
  rounds: { default: 10, limit: 50 },
  memory: { enabled: true },
  compaction: { threshold: 0.8 },
  command: { timeoutMs: 120_000 },
};

describe('settings sparse patch', () => {
  it('returns an empty patch when nothing changed', () => {
    const patch = diffSettings(BASE, {
      ...BASE,
      rounds: { ...BASE.rounds },
      memory: { ...BASE.memory },
      compaction: { ...BASE.compaction },
      command: { ...BASE.command },
    });
    expect(patch).toEqual({});
    expect(isSettingsPatchEmpty(patch)).toBe(true);
  });

  it('omits command.timeoutMs default when only permissionMode changes', () => {
    const patch = diffSettings(BASE, { ...BASE, permissionMode: 'auto' });
    expect(patch).toEqual({ permissionMode: 'auto' });
    expect('command' in patch).toBe(false);
    expect('rounds' in patch).toBe(false);
  });

  it('includes only changed nested fields', () => {
    const patch = diffSettings(BASE, {
      ...BASE,
      command: { timeoutMs: 30_000 },
      rounds: { ...BASE.rounds, default: 5 },
      memory: { enabled: false },
    });
    expect(patch).toEqual({
      command: { timeoutMs: 30_000 },
      rounds: { default: 5 },
      memory: { enabled: false },
    });
    expect(isSettingsPatchEmpty(patch)).toBe(false);
  });
});
