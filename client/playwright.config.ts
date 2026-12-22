import { defineConfig, devices } from '@playwright/test';

/**
 * Phase 8 e2e: the real server on an in-memory MongoDB seeded from the cached OSM / OCM downloads
 * (server/test/e2e/stack.ts, port 4100), and Vite on 5174 proxying to it. Widths 390, 768 and
 * 1440 px are covered inside the specs (design-lock §1.8). Runs one worker: every spec shares one
 * live simulation, as the hosted demo does.
 *
 * Browsers: Chromium while a screen is developed (`--project=chromium`); the
 * whole matrix before each screen group's commit: Chromium, Firefox and WebKit at desktop size, and
 * an iPhone and an Android device running the phone tests (tagged @mobile).
 */
const API_PORT = 4100;
// When this run started (read by the teardown: the in-memory MongoDB folders created since; ).
// Set once by the runner; the workers inherit it.
process.env.GF_E2E_RUN_START ??= String(Date.now());
const WEB_PORT = 5174;

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  outputDir: './test-results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: './playwright-report' }]],
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    timezoneId: 'Asia/Kolkata',
    locale: 'en-IN',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
    { name: 'iphone', use: { ...devices['iPhone 13'] }, grep: /@mobile/ },
    { name: 'android', use: { ...devices['Pixel 7'] }, grep: /@mobile/ },
  ],
  webServer: [
    {
      command: 'npx tsx test/e2e/stack.ts',
      cwd: '../server',
      env: { GF_E2E_PORT: String(API_PORT), GF_E2E_ORIGIN: `http://127.0.0.1:${WEB_PORT}` },
      url: `http://127.0.0.1:${API_PORT}/api/health`,
      timeout: 240_000,
      reuseExistingServer: !!process.env.GF_E2E_REUSE,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command: `npx vite --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
      env: { GF_API: `http://127.0.0.1:${API_PORT}` },
      url: `http://127.0.0.1:${WEB_PORT}/login`,
      timeout: 60_000,
      reuseExistingServer: !!process.env.GF_E2E_REUSE,
    },
  ],
});
