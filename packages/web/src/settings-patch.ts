import type { Settings } from '@cra2/protocol';

/** Sparse settings patch sent to PUT /api/config (only explicitly changed fields). */
export interface SettingsPatch {
  permissionMode?: Settings['permissionMode'];
  rounds?: Partial<Settings['rounds']>;
  memory?: Partial<Settings['memory']>;
  compaction?: Partial<Settings['compaction']>;
  command?: Partial<Settings['command']>;
}

function diffObject<T extends object>(initial: T, current: T): Partial<T> {
  const diff: Partial<T> = {};
  for (const key of Object.keys(current) as Array<keyof T>) {
    if (!Object.is(current[key], initial[key])) {
      diff[key] = current[key];
    }
  }
  return diff;
}

/**
 * Computes a sparse settings patch relative to the loaded snapshot. Saving an
 * unrelated setting must not persist schema defaults (e.g. `command.timeoutMs`)
 * that would mask environment fallbacks such as `CRA2_EXEC_TIMEOUT`.
 */
export function diffSettings(initial: Settings, current: Settings): SettingsPatch {
  const patch: SettingsPatch = {};
  if (!Object.is(current.permissionMode, initial.permissionMode)) {
    patch.permissionMode = current.permissionMode;
  }
  const rounds = diffObject(initial.rounds, current.rounds);
  if (Object.keys(rounds).length > 0) {
    patch.rounds = rounds;
  }
  const memory = diffObject(initial.memory, current.memory);
  if (Object.keys(memory).length > 0) {
    patch.memory = memory;
  }
  const compaction = diffObject(initial.compaction, current.compaction);
  if (Object.keys(compaction).length > 0) {
    patch.compaction = compaction;
  }
  const command = diffObject(initial.command, current.command);
  if (Object.keys(command).length > 0) {
    patch.command = command;
  }
  return patch;
}

/** True when the patch contains no changes. */
export function isSettingsPatchEmpty(patch: SettingsPatch): boolean {
  return (
    patch.permissionMode === undefined &&
    patch.rounds === undefined &&
    patch.memory === undefined &&
    patch.compaction === undefined &&
    patch.command === undefined
  );
}
