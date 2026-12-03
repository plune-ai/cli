import { defineConfig, configDefaults } from 'vitest/config';

// The e2e spec spawns the real Cypress runner against `dist`, which takes many seconds. `pnpm test` stays fast;
// `pnpm test:e2e` runs it. The fixture's specs are Cypress's, not vitest's.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts', 'e2e/fixture/**'],
  },
});
