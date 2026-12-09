import { defineConfig } from 'tsup';

/**
 * `@plune-ai/mcp-server` is the server side of the CLI's MCP code, for a host that serves the Plune tools: the
 * `mcp-tools` contract and executor, and the `mcp-http` handler. The CLI's source stays the one copy: the two entries
 * re-export it by relative path and tsup compiles it into this bundle, types included. Depending on `@plune-ai/cli` at
 * runtime instead would bring the MCP client, and cross-spawn under its stdio transport, into the host's tree, though
 * the host only serves tools and never starts an MCP server.
 *
 * What stays external is what the bundle loads at runtime: the MCP server SDK and zod, the two `dependencies`.
 */
export default defineConfig({
  entry: { index: 'src/index.ts', http: 'src/http.ts' },
  format: ['esm', 'cjs'],
  target: 'node20',
  // tsup 8 sets the deprecated `baseUrl` for the declaration build; TypeScript 6 needs this to accept it (see the root tsup.config.ts).
  dts: { compilerOptions: { ignoreDeprecations: '6.0' } },
  clean: true,
  splitting: false,
  shims: true,
  external: ['@modelcontextprotocol/server', 'zod'],
});
