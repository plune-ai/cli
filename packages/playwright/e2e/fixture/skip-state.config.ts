import { defineConfig } from '@playwright/test';

/**
 * The shared skip-state examples (plune-ai/plune#3341), listed — never run: `--list` loads every test as Playwright
 * would and runs none, so no browser is needed. The reporter prints what `codeSkipOf` says of each test.
 */
export default defineConfig({
  testDir: './skip-state',
  testMatch: 'playwright-*.spec.ts',
  reporter: [['./skip-state-reporter.mjs']],
});
