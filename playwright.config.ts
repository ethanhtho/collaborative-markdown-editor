import { defineConfig } from '@playwright/test'
import os from 'node:os'
import path from 'node:path'

const PORT = 4321

// Demo/prod mode (DESIGN.md 8.1): the Node server serves the built client, /api, and /ws.
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  use: { baseURL: `http://localhost:${PORT}` },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'npm run build && npm start',
    url: `http://localhost:${PORT}`,
    env: { PORT: String(PORT), DATA_DIR: path.join(os.tmpdir(), 'cme-e2e-data') },
    reuseExistingServer: false,
    timeout: 180_000
  }
})
