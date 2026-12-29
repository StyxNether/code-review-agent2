/**
 * Helpers for the chat right-panel collapse preference. Pure storage helpers
 * accept an injected Storage-like object so they stay testable in Node and
 * degrade gracefully when localStorage is unavailable (private mode/quota).
 */
export const RIGHT_PANEL_STORAGE_KEY = 'cra2.rightPanelCollapsed';
export const RIGHT_PANEL_NARROW_QUERY = '(max-width: 1100px)';
export const RIGHT_PANEL_ELEMENT_ID = 'chat-right-panel';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Parses the persisted preference; returns null for absent or unrecognized values. */
export function parseRightPanelPreference(raw: string | null): boolean | null {
  if (raw === 'true' || raw === '1') {
    return true;
  }
  if (raw === 'false' || raw === '0') {
    return false;
  }
  return null;
}

/** Reads the persisted preference, treating storage errors as unset. */
export function readRightPanelPreference(storage: StorageLike | null): boolean | null {
  if (storage === null) {
    return null;
  }
  try {
    return parseRightPanelPreference(storage.getItem(RIGHT_PANEL_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * Resolves the initial collapsed state: an explicit stored preference wins,
 * otherwise the panel starts collapsed on narrow layouts so it never squeezes
 * the main chat area by default, and expanded on desktop.
 */
export function readRightPanelCollapsed(storage: StorageLike | null, isNarrow: boolean): boolean {
  return readRightPanelPreference(storage) ?? isNarrow;
}

/** Persists the preference; storage failures are ignored so toggling still works in memory. */
export function writeRightPanelCollapsed(storage: StorageLike | null, collapsed: boolean): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(RIGHT_PANEL_STORAGE_KEY, collapsed ? 'true' : 'false');
  } catch {
    // Storage may be unavailable (private mode / quota); state still toggles in memory.
  }
}

/** Returns the visible label (and accessible name) for the panel toggle button. */
export function rightPanelToggleLabel(collapsed: boolean): string {
  return collapsed ? '展开右侧面板' : '收起右侧面板';
}

/** Returns window.localStorage when usable, otherwise null. */
export function browserStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Detects whether the viewport currently matches the narrow-layout breakpoint. */
export function isNarrowLayout(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(RIGHT_PANEL_NARROW_QUERY).matches;
  }
  return window.innerWidth <= 1100;
}
