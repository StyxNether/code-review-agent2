import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { resolveTestTmpRoot } from './test/tmp-root-path.js';

// Give each Vitest run its own validated temp root so concurrent runs never
// delete each other's SQLite/workspace dirs; workers inherit this env var.
// Empty or unsafe values fall back to the per-process staging root here rather
// than being propagated to workers.
process.env.CRA2_CORE_TEST_TMP_ROOT = resolveTestTmpRoot(
  process.env.CRA2_CORE_TEST_TMP_ROOT,
);

export default defineConfig({
  resolve: {
    alias: {
      '@cra2/protocol': fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
    },
  },
  test: {
    setupFiles: [fileURLToPath(new URL('../../vitest.setup.ts', import.meta.url))],
    // Sweep dead-process staging roots once before all tests and remove this
    // run's root after all test files finish (per-file afterAll only removes
    // its own dirs).
    globalSetup: ['./test/global-setup.ts'],
    // Shell-spawning command tests and SQLite temp databases run concurrently on
    // Windows; 15s avoids flaky 5s timeouts under full-suite load.
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
