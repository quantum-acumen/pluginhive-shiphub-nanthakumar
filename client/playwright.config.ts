import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4173'

export default defineConfig({
  testDir: 'tests/browser',
  use: { baseURL, browserName: 'chromium', trace: 'retain-on-failure' },
  outputDir: 'node_modules/.playwright-results',
  webServer: {
    command: 'vite --config tests/browser/vite.config.ts --host 127.0.0.1 --port 4173 --strictPort',
    url: baseURL,
  },
})
