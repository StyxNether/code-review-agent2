function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export interface MemoryMutationOptions {
  action: () => Promise<unknown>;
  successMessage: string;
  refresh: () => Promise<void>;
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
}

/**
 * Runs one memory mutation and reports whether it succeeded. Refresh failures
 * never turn a persisted write into a failure, and callers only close edit
 * state when `true` is returned so failed saves keep the user's input.
 */
export async function runMemoryMutation(options: MemoryMutationOptions): Promise<boolean> {
  const { action, successMessage, refresh, setError, setNotice } = options;
  setError(null);
  setNotice(null);
  try {
    const result = await action();
    const mirrorStale =
      typeof result === 'object' &&
      result !== null &&
      (result as { mirrorStale?: unknown }).mirrorStale === true;
    setNotice(
      mirrorStale
        ? `${successMessage}；Markdown 镜像重建失败，已标记为陈旧（SQLite 真源不受影响）`
        : successMessage,
    );
    try {
      await refresh();
    } catch (error) {
      setError(`操作已完成，但刷新列表失败：${errorText(error)}`);
    }
    return true;
  } catch (error) {
    setError(errorText(error));
    return false;
  }
}
