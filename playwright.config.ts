import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// Runs against the built client served by the Node server (DESIGN §8.1 demo/prod mode).
const PORT = Number(process.env.E2E_PORT ?? 5199);
const DB_PATH = path.join(os.tmpdir(), `cme-e2e-${Date.now()}.sqlite`);

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: `http://localhost:${PORT}`, ...devices['Desktop Chrome'] },
  webServer: {
    command: 'node --import tsx server/src/index.ts',
    url: `http://localhost:${PORT}/`,
    env: { PORT: String(PORT), DB_PATH },
    reuseExistingServer: false,
    timeout: 20_000,
  },
});
