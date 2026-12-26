import { defineConfig } from '@playwright/test';

// The console's browser spec runs only at a milestone close (owner, 2026-12-21), like apps/web's. The API is mocked at
// the network layer in every spec: no server runs. `screenshots` specs are for local review only (git-ignored output).
export default defineConfig({
  testDir: 'tests',
  timeout: 30_000,
  retries: 0,
  use: {
    baseURL: 'http://localhost:4180',
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined },
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: [
    {
      command: 'npx vite --port 4180 --strictPort',
      port: 4180,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
