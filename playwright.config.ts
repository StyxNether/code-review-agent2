import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const PORT = 43127;
// Unique fixture home per Playwright process; globalTeardown and the fixture
// sweep use the embedded PID to avoid touching another concurrent run's home.
const E2E_HOME_ROOT = path.join(
  os.tmpdir(),
  `cra2-e2e-home-${String(process.pid)}-${String(Date.now())}`,
);
process.env.CRA2_E2E_HOME = E2E_HOME_ROOT;
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  expect: { timeout: 12_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  globalTeardown: './e2e/global-teardown.ts',
  use: {
    baseURL: `http://127.0.0.1:${String(PORT)}`,
    channel: 'chrome',
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      // Project-level webServer teardown runs before globalTeardown, so Playwright
      // has force-killed the fixture process before stale temp homes are removed.
      webServer: {
        command: 'node e2e/fixture-server.mjs',
        url: `http://127.0.0.1:${String(PORT)}/api/health`,
        reuseExistingServer: false,
        timeout: 30_000,
        env: {
          ...env,
          CRA2_E2E_PORT: String(PORT),
          CRA2_E2E_TOKEN: 'e2e-token-123',
          CRA2_E2E_HOME: E2E_HOME_ROOT,
        },
      },
    },
  ],
});
