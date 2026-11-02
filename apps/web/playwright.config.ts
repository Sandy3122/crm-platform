import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  timeout: 30_000,
  retries: 0,
  use: {
    baseURL: 'http://localhost:4174',
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined,
    },
    bypassCSP: true,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: [
    {
      command: 'npx vite --port 4174 --strictPort',
      port: 4174,
      reuseExistingServer: !process.env.CI,
    },
    {
      // the production build (built before the UI tests in CI): the service worker exists only there
      command: 'npx vite preview --port 4175 --strictPort',
      port: 4175,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
