import { removeStagingRoot, sweepStaleRuns, TEST_TMP_ROOT } from './tmp-root.js';

/** Sweeps dead-process staging roots before tests; concurrent runs' roots stay untouched. */
export function setup(): void {
  sweepStaleRuns();
}

/** Removes only this Vitest run's validated staging root after all core test files finish. */
export function teardown(): void {
  removeStagingRoot(TEST_TMP_ROOT);
}
