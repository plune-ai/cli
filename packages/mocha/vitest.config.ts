import { defineConfig, configDefaults } from 'vitest/config';

// The e2e spec spawns the real `mocha` against `dist`. The fixture's specs are Mocha's, not vitest's.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts', 'e2e/fixture/**'],
  },
});
