import { defineConfig } from '@playwright/test'

// Real-browser tests (npm run test:e2e). They need things Node can't stand in
// for - canvas re-encoding, createImageBitmap, the HEIC decoder - so they
// drive the actual app in Chromium. Named *.e2e.ts so Vitest doesn't pick
// them up.
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  timeout: 120_000,
  use: { baseURL: 'http://localhost:5199' },
  webServer: {
    command: 'npx vite --port 5199 --strictPort',
    url: 'http://localhost:5199',
    reuseExistingServer: true,
  },
})
