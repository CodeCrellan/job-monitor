import { defineConfig } from '@playwright/test';

const viewport = (width: number, height: number) => ({ browserName: 'chromium' as const, viewport: { width, height }, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' as const });

export default defineConfig({
  testDir: 'tests/e2e/admin',
  outputDir: 'artifacts/playwright/results',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://localhost:4173', trace: 'retain-on-failure' },
  expect: { toHaveScreenshot: { animations: 'disabled', caret: 'hide', scale: 'css', maxDiffPixels: 0 } },
  projects: [
    { name: 'desktop-1280x800', use: viewport(1280, 800) },
    { name: 'tablet-768x1024', use: viewport(768, 1024) },
    { name: 'mobile-390x844', use: viewport(390, 844) },
  ],
  webServer: { command: './node_modules/.bin/tsc && ./node_modules/.bin/astro build && ./node_modules/.bin/tsx tests/e2e/admin/fixtures.ts --serve', url: 'http://localhost:4173/health/live', reuseExistingServer: false, timeout: 120_000 },
});
