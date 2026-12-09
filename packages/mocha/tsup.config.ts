import { defineConfig } from 'tsup';

/**
 * The published `@plune-ai/mocha` has **no runtime dependencies**, like `@plune-ai/playwright`:
 * `@plune-ai/cli/reporter-core` is a devDependency linked from the workspace and compiled INTO the
 * bundle (feature ADR C1/0001). It imports nothing from Mocha at run time: Mocha hands the reporter its runner, and
 * the event names come off that runner's class. `mocha` is external only for the types.
 */
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  target: 'node20',
  // tsup 8 sets the deprecated `baseUrl` for the declaration build; TypeScript 6 needs this to accept it (see the root tsup.config.ts).
  dts: { compilerOptions: { ignoreDeprecations: '6.0' } },
  clean: true,
  splitting: false,
  shims: true,
  // A regex: tsup matches it against the whole specifier `@plune-ai/cli/reporter-core`.
  noExternal: [/^@plune-ai\/cli/],
  external: ['mocha'],
});
