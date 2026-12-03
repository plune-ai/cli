import { defineConfig } from 'vitest/config';

// Spawns `cypress run` over the fixture project, several times. Slow by nature: a real runner and its browser.
export default defineConfig({
  test: {
    include: ['**/*.e2e.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 600_000,
  },
});
