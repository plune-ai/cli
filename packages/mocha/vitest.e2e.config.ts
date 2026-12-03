import { defineConfig } from 'vitest/config';

// Spawns `mocha` over the fixture project, against a stub of the platform on localhost.
export default defineConfig({
  test: {
    include: ['**/*.e2e.test.ts'],
    testTimeout: 120_000,
  },
});
