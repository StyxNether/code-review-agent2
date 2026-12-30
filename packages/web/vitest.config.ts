import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@cra2/protocol/record': fileURLToPath(new URL('../protocol/src/record.ts', import.meta.url)),
      '@cra2/protocol': fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
    },
  },
  test: {
    setupFiles: [fileURLToPath(new URL('../../vitest.setup.ts', import.meta.url))],
    environment: 'node',
    testTimeout: 15_000,
  },
});
