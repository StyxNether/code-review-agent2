import type { Settings } from '@cra2/protocol';

/** String drafts for numeric settings so users can clear/type intermediate values. */
export interface SettingsDrafts {
  threshold: string;
  timeoutMs: string;
  roundsDefault: string;
  roundsLimit: string;
}

export function settingsDraftsFromSettings(settings: Settings): SettingsDrafts {
  return {
    threshold: String(settings.compaction.threshold),
    timeoutMs: String(settings.command.timeoutMs),
    roundsDefault: String(settings.rounds.default),
    roundsLimit: String(settings.rounds.limit),
  };
}

function parseNumber(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new Error(`${label}不能为空`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new Error(`${label}必须是数字`);
  }
  return value;
}

function parseInteger(raw: string, label: string, min: number, max: number): number {
  const value = parseNumber(raw, label);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label}必须是 ${String(min)}–${String(max)} 的整数`);
  }
  return value;
}

/** Validates numeric drafts with the same bounds as schema and returns typed settings. */
export function settingsFromDrafts(settings: Settings, drafts: SettingsDrafts): Settings {
  const threshold = parseNumber(drafts.threshold, '上下文压缩阈值');
  if (!(threshold > 0 && threshold <= 1)) {
    throw new Error('上下文压缩阈值必须是大于 0 且不超过 1 的数字（例如 0.8）');
  }
  const timeoutMs = parseInteger(drafts.timeoutMs, '命令超时', 1, 600_000);
  const roundsDefault = parseInteger(drafts.roundsDefault, '默认轮次', 1, 50);
  const roundsLimit = parseInteger(drafts.roundsLimit, '轮次上限', 1, 50);
  if (roundsDefault > roundsLimit) {
    throw new Error('默认轮次不能大于轮次上限');
  }
  return {
    ...settings,
    compaction: { ...settings.compaction, threshold },
    command: { ...settings.command, timeoutMs },
    rounds: { ...settings.rounds, default: roundsDefault, limit: roundsLimit },
  };
}
