import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@cra2/protocol': fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
    },
  },
  test: {
    // Shell-spawning command tests and SQLite temp databases run concurrently on
    // Windows; 15s avoids flaky 5s timeouts under full-suite load.
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
