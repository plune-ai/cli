import { defineConfig } from 'tsup';

// Two build targets (ADR-S10-03):
//   1. CLI binary  — dist/cli.cjs, executable (#! shebang), no .d.ts.
//   2. Public API  — dist/index.{js,cjs} + dist/index.d.ts, NO shebang (it is required(), not run).
// `skipNodeModulesBundle` keeps dependencies external (required from node_modules at runtime) —
// essential for native modules like better-sqlite3 that esbuild cannot bundle, and it keeps the
// public bundle free of CLI-only deps (commander is never imported by src/index.ts → NFR-3).
//
// COLD-START (NFR-1): the CLI is CJS-only ON PURPOSE. esbuild leaves CJS `require()` of the heavy
// deps (transformers, better-sqlite3, provider SDKs) INSIDE lazy init functions, so the dynamic
// import() in each command action stays lazy → `plune --version` is ~100ms. An ESM bundle hoists
// those imports to the top (eager), blowing the 300ms budget (~630ms measured). See cli.ts.
// The MCP client (`plune mcp check` / `lint` and the agent's MCP connections) and its runtime dependency tree,
// cross-spawn included, are bundled into `cli` and `index` and kept out of `dependencies`: a host that installs this
// package for `mcp-http` / `mcp-tools` gets no client in its tree. A runtime import of the client that is neither a
// declared dependency nor listed here breaks the installed package; src/__tests__/dist-externals.e2e.test.ts catches it.
const MCP_CLIENT_BUNDLED =
  /^(@modelcontextprotocol\/(client|core)|cross-spawn|path-key|shebang-command|shebang-regex|which|isexe|eventsource|eventsource-parser|pkce-challenge)(\/|$)/;

export default defineConfig([
  {
    entry: { cli: 'src/cli.ts' },
    format: ['cjs'],
    target: 'node20',
    banner: { js: '#!/usr/bin/env node' },
    clean: true,
    dts: false,
    outDir: 'dist',
    splitting: false,
    shims: true,
    skipNodeModulesBundle: true,
    noExternal: [MCP_CLIENT_BUNDLED],
  },
  {
    // Two library entries, and `reporter-core` is separate from `index` for the reason `exports`
    // lists it separately: an adapter bundles what it imports, and importing the package root
    // would pull the CLI's dependency graph into a project that only wanted to report results
    // (feature ADR C1/0001). Nothing in `src/index.ts` re-exports it, so the two never merge.
    // `mcp-tools` is separate for the same reason: the platform's built-in agent imports the tool contract and the
    // executor, never the MCP transport or the CLI. `mcp-http` is the fetch-shaped handler for a host that serves the
    // tools over streamable HTTP: it carries the server, so the host uses this package's copy of the MCP SDK.
    entry: {
      index: 'src/index.ts',
      'reporter-core': 'src/reporter-core/index.ts',
      'mcp-tools': 'src/mcp-tools/index.ts',
      'mcp-http': 'src/mcp/http.ts',
    },
    format: ['esm', 'cjs'],
    target: 'node20',
    // No shebang: this is a library entry, imported/required — not an executable. The ESM build gets a real `require`
    // because the bundled MCP client's cross-spawn is CommonJS and requires node builtins, which esbuild's ESM
    // `__require` stub refuses («Dynamic require ... is not supported»).
    banner: (ctx) =>
      ctx.format === 'esm'
        ? {
            js: "import { createRequire as __plnCreateRequire } from 'node:module';\nconst require = __plnCreateRequire(import.meta.url);",
          }
        : {},
    clean: false, // the cli target already cleaned dist/
    dts: true,
    outDir: 'dist',
    splitting: false,
    shims: true,
    skipNodeModulesBundle: true,
    noExternal: [MCP_CLIENT_BUNDLED],
  },
]);
