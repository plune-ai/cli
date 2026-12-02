// The built package may load at runtime only node builtins and its own declared dependencies. The MCP client and its
// tree (cross-spawn included) are bundled into `cli` and `index` (tsup.config.ts) and are not in `dependencies`, so a
// host that installs the package for `mcp-http` / `mcp-tools` gets no client. If a client update adds a runtime
// import that tsup.config.ts does not bundle, the installed CLI would fail on it; this test fails first.

import { builtinModules } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const dist = new URL('../../dist/', import.meta.url);
const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as Record<string, Record<string, string> | undefined>;
const declared = new Set(
  ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((k) =>
    Object.keys(pkg[k] ?? {}),
  ),
);
const builtins = new Set(builtinModules);

/** `ajv-formats` here is a string ajv's code generator writes into standalone code, not a load of the bundle. */
const NOT_A_LOAD = new Set(['ajv-formats/dist/formats']);

const packageOf = (spec: string) =>
  spec
    .split('/')
    .slice(0, spec.startsWith('@') ? 2 : 1)
    .join('/');

const bundles = readdirSync(dist).filter((f) => /\.(c?js)$/.test(f));

describe('dist runtime imports', () => {
  it('found the built bundles', () => {
    expect(bundles).toEqual(
      expect.arrayContaining(['cli.cjs', 'index.js', 'index.cjs', 'mcp-http.js', 'mcp-tools.js']),
    );
  });

  it('keeps the MCP client out of dependencies', () => {
    expect(pkg.dependencies?.['@modelcontextprotocol/client']).toBeUndefined();
  });

  it.each(bundles)('%s loads only builtins and declared dependencies', (file) => {
    const src = readFileSync(new URL(file, dist), 'utf8');
    const specs = [
      ...src.matchAll(
        /(?:\brequire\(|__require\(|\bimport\(|^(?:import|export)\b[^\n]*?\bfrom )\s*["']([^"'./\s][^"'\s]*)["']/gm,
      ),
    ].map((m) => m[1]!);
    const undeclared = [...new Set(specs)].filter(
      (s) =>
        !NOT_A_LOAD.has(s) &&
        !s.startsWith('node:') &&
        !builtins.has(s) &&
        !declared.has(packageOf(s)),
    );
    expect(undeclared).toEqual([]);
  });

  it.each(['mcp-http.js', 'mcp-http.cjs', 'mcp-tools.js', 'mcp-tools.cjs'])(
    '%s carries no MCP client',
    (file) => {
      expect(readFileSync(new URL(file, dist), 'utf8')).not.toMatch(
        /cross-spawn|StdioClientTransport/,
      );
    },
  );
});
