import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@cra2/protocol': fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
      '@cra2/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
      '@cra2/server': fileURLToPath(new URL('../server/src/index.ts', import.meta.url)),
    },
  },
  test: {
    setupFiles: [fileURLToPath(new URL('../../vitest.setup.ts', import.meta.url))],
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
