// Asserted on the built artifact (`pnpm test` runs tsup first): what installing this package costs a host, and that
// the bundle serves the Plune tools on its own, without the CLI.

import { builtinModules } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
};
const bundles = ['index.js', 'index.cjs', 'http.js', 'http.cjs'];
const read = (file: string) => fs.readFileSync(path.join(root, 'dist', file), 'utf8');

describe('MCP server package · what installing it costs', () => {
  it('depends on the MCP server SDK and zod only: no MCP client, no CLI', () => {
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
      '@modelcontextprotocol/server',
      'zod',
    ]);
  });

  it('pins the same versions as the CLI, so the two never serve different SDKs', () => {
    const cli = JSON.parse(
      fs.readFileSync(path.join(root, '..', '..', 'package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };
    for (const [name, range] of Object.entries(manifest.dependencies ?? {}))
      expect([name, range]).toEqual([name, cli.dependencies[name]]);
  });

  it.each(bundles)('%s loads only Node and its two dependencies', (file) => {
    const specifiers = [
      ...read(file).matchAll(
        /(?:\brequire\(|\bimport\(|^(?:import|export)\b[^\n]*?\bfrom )\s*["']([^"'./\s][^"'\s]*)["']/gm,
      ),
    ].map((m) => m[1] as string);
    expect(specifiers.length).toBeGreaterThan(0);
    const allowed = (s: string) =>
      s.startsWith('node:') ||
      builtinModules.includes(s) ||
      s === 'zod' ||
      s.startsWith('zod/') ||
      s.startsWith('@modelcontextprotocol/server');
    expect(specifiers.filter((s) => !allowed(s))).toEqual([]);
  });

  it.each(bundles)('%s carries no MCP client code', (file) => {
    expect(read(file)).not.toMatch(
      /cross-spawn|StdioClientTransport|@modelcontextprotocol\/client/,
    );
  });
});

describe('MCP server package · the built bundle serves the tools', () => {
  type Http = typeof import('../http.js');
  type Tools = typeof import('../index.js');
  const caller = {
    token: 'plt_test',
    apiUrl: 'https://api.test',
    fetchImpl: (() => Promise.reject(new Error('no platform in this test'))) as typeof fetch,
  };
  let id = 1;
  const post = (method: string, params: Record<string, unknown> = {}) =>
    new Request('https://mcp.test/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }),
    });

  it('the tool contract is exported from the root entry', async () => {
    const tools = (await import(pathToFileURL(path.join(root, 'dist', 'index.js')).href)) as Tools;
    expect(tools.PLUNE_TOOL_NAMES).toContain('plune_discover_tools');
    expect(typeof tools.createPluneToolExecutor).toBe('function');
  });

  it('the http entry answers tools/list and a local tool call, and refuses GET', async () => {
    const { createPluneMcpHttpHandler } = (await import(
      pathToFileURL(path.join(root, 'dist', 'http.js')).href
    )) as Http;
    const handler = createPluneMcpHttpHandler({ version: '0.0.0-test' });

    const list = (await (await handler(post('tools/list'), caller)).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((t) => t.name)).toContain('plune_discover_tools');

    const call = (await (
      await handler(post('tools/call', { name: 'plune_discover_tools', arguments: {} }), caller)
    ).json()) as {
      result: { isError?: boolean };
    };
    expect(call.result.isError).not.toBe(true);

    expect((await handler(new Request('https://mcp.test/mcp'), caller)).status).toBe(405);
  });
});
