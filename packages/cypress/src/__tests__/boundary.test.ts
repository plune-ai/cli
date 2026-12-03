import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = ['index.ts', 'results.ts']
  .map((f) => fs.readFileSync(path.join(root, 'src', f), 'utf8'))
  .join('\n');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  files?: string[];
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

/** The split the Playwright adapter keeps, kept here too: the adapter knows Cypress, the core knows the platform. */
describe('the adapter knows Cypress, not the platform', () => {
  it.each([
    ['a request', /\bfetch\s*\(/],
    ['an auth header', /Bearer/],
    ['a platform route', /\/v1\//],
  ])('contains no %s', (_what, pattern) => {
    expect(pattern.test(source)).toBe(false);
  });
});

describe('what installing this package costs', () => {
  it('declares no runtime dependencies', () => {
    expect(manifest.dependencies ?? {}).toEqual({});
  });

  it('asks only for the runner it reports on', () => {
    expect(Object.keys(manifest.peerDependencies ?? {})).toEqual(['cypress']);
  });

  it('imports nothing at runtime but Node itself, in both builds', () => {
    for (const file of ['index.js', 'index.cjs']) {
      const bundle = fs.readFileSync(path.join(root, 'dist', file), 'utf8');
      const specifiers = [...bundle.matchAll(/(?:from|require\()\s*["']([^"']+)["']/g)].map(
        (m) => m[1] as string,
      );

      expect(specifiers.length).toBeGreaterThan(0);
      expect(specifiers.filter((s) => !s.startsWith('node:') && !isNodeBuiltin(s))).toEqual([]);
    }
  });

  // The tripwire the Playwright adapter has: the core plus a mapping weighs this much, a library sneaking in weighs more.
  it('weighs what the core and a mapping weigh', () => {
    expect(fs.statSync(path.join(root, 'dist', 'index.js')).size).toBeLessThan(96 * 1024);
  });

  it('promises no file it does not have', () => {
    expect((manifest.files ?? []).filter((f) => !fs.existsSync(path.join(root, f)))).toEqual([]);
  });
});

function isNodeBuiltin(specifier: string): boolean {
  return ['crypto', 'fs', 'http', 'https', 'os', 'path', 'stream', 'url', 'util'].includes(
    specifier,
  );
}
