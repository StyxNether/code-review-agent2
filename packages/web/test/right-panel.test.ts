import { describe, expect, it } from 'vitest';
import {
  RIGHT_PANEL_STORAGE_KEY,
  parseRightPanelPreference,
  readRightPanelCollapsed,
  readRightPanelPreference,
  rightPanelToggleLabel,
  writeRightPanelCollapsed,
  type StorageLike,
} from '../src/right-panel';

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem(key: string): string | null {
      return Object.prototype.hasOwnProperty.call(data, key) ? (data[key] ?? null) : null;
    },
    setItem(key: string, value: string): void {
      data[key] = value;
    },
  };
}

const throwingStorage: StorageLike = {
  getItem(): string | null {
    throw new Error('storage blocked');
  },
  setItem(): void {
    throw new Error('storage blocked');
  },
};

describe('right panel preference helpers', () => {
  it('parses persisted values and rejects unknown input', () => {
    expect(parseRightPanelPreference('true')).toBe(true);
    expect(parseRightPanelPreference('1')).toBe(true);
    expect(parseRightPanelPreference('false')).toBe(false);
    expect(parseRightPanelPreference('0')).toBe(false);
    expect(parseRightPanelPreference(null)).toBeNull();
    expect(parseRightPanelPreference('')).toBeNull();
    expect(parseRightPanelPreference('TRUE')).toBeNull();
    expect(parseRightPanelPreference('maybe')).toBeNull();
  });

  it('reads the preference from storage without leaking storage errors', () => {
    expect(readRightPanelPreference(null)).toBeNull();
    expect(readRightPanelPreference(memoryStorage())).toBeNull();
    expect(readRightPanelPreference(memoryStorage({ [RIGHT_PANEL_STORAGE_KEY]: 'true' }))).toBe(true);
    expect(readRightPanelPreference(memoryStorage({ [RIGHT_PANEL_STORAGE_KEY]: 'false' }))).toBe(false);
    expect(readRightPanelPreference(memoryStorage({ [RIGHT_PANEL_STORAGE_KEY]: 'bogus' }))).toBeNull();
    expect(readRightPanelPreference(throwingStorage)).toBeNull();
  });

  it('defaults collapsed on narrow viewports and expanded on desktop when no preference exists', () => {
    expect(readRightPanelCollapsed(null, false)).toBe(false);
    expect(readRightPanelCollapsed(null, true)).toBe(true);
    expect(readRightPanelCollapsed(memoryStorage(), false)).toBe(false);
    expect(readRightPanelCollapsed(memoryStorage(), true)).toBe(true);
    expect(readRightPanelCollapsed(throwingStorage, true)).toBe(true);
  });

  it('lets an explicit preference override the viewport default', () => {
    const collapsed = memoryStorage({ [RIGHT_PANEL_STORAGE_KEY]: 'true' });
    const expanded = memoryStorage({ [RIGHT_PANEL_STORAGE_KEY]: 'false' });
    expect(readRightPanelCollapsed(collapsed, false)).toBe(true);
    expect(readRightPanelCollapsed(expanded, true)).toBe(false);
  });

  it('writes the preference and tolerates unavailable storage', () => {
    const storage = memoryStorage();
    writeRightPanelCollapsed(storage, true);
    expect(storage.data[RIGHT_PANEL_STORAGE_KEY]).toBe('true');
    writeRightPanelCollapsed(storage, false);
    expect(storage.data[RIGHT_PANEL_STORAGE_KEY]).toBe('false');
    expect(() => writeRightPanelCollapsed(null, true)).not.toThrow();
    expect(() => writeRightPanelCollapsed(throwingStorage, true)).not.toThrow();
  });

  it('uses readable toggle labels', () => {
    expect(rightPanelToggleLabel(false)).toBe('收起右侧面板');
    expect(rightPanelToggleLabel(true)).toBe('展开右侧面板');
  });
});
