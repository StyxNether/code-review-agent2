export interface LatestRequestGate {
  /** Starts a new request and returns its sequence token. */
  next(): number;
  /** True only while `seq` is the most recently started request. */
  isCurrent(seq: number): boolean;
  /** Invalidates all in-flight requests (filter change or unmount). */
  invalidate(): void;
}

/**
 * Monotonic request gate used to discard stale async responses so slower
 * earlier requests can never overwrite newer UI state.
 */
export function createLatestRequestGate(): LatestRequestGate {
  let current = 0;
  return {
    next() {
      current += 1;
      return current;
    },
    isCurrent(seq) {
      return seq === current;
    },
    invalidate() {
      current += 1;
    },
  };
}
