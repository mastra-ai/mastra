import { defineConfig, devices } from '@playwright/test';

const STORYBOOK_URL = 'http://127.0.0.1:6007';

/** Smoke tests that drive the Storybook dev server in Chromium. Run with `pnpm test:storybook`; CI doesn't run them. */
export default defineConfig({
  testDir: '.',
  outputDir: 'test-results',
  // Leaves room for an app's first load, which can wait on Vite pre-bundling its dependencies.
  timeout: 90_000,
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  use: {
    baseURL: STORYBOOK_URL,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm storybook --ci',
    url: STORYBOOK_URL,
    // Reuse a Storybook you already have open on its port.
    reuseExistingServer: true,
    // The first start pre-bundles the apps' dependencies.
    timeout: 180_000,
  },
});
