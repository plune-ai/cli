import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const sources = fs
  .readdirSync(path.join(root, 'src'), { withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith('.ts'))
  .map((e) => fs.readFileSync(path.join(root, 'src', e.name), 'utf8'));

/**
 * The platform's design splits the reporter in two: a core that knows the platform and adapters that know a
 * runner. That split is a sentence in a document until something checks it — and the way it
 * erodes is not a rewrite, it is one `fetch` added here because it was three lines shorter than
 * threading it through the core.
 */
describe('the adapter knows Playwright, not the platform', () => {
  it.each([
    ['a request', /\bfetch\s*\(/],
    ['an auth header', /Bearer/],
    ['a platform route', /\/v1\//],
    ['a key ranking', /allure-history|cairn-stable|testrail/],
  ])('contains no %s', (_what, pattern) => {
    expect(sources.filter((src) => pattern.test(src))).toEqual([]);
  });
});

/**
 * AC-13, asserted on the artifact rather than on the intention.
 *
 * The failure this guards is specific and has happened here before, one level down: a package
 * that pulls a native SQLite build and two provider SDKs behind it because something in the
 * dependency graph needed one function. `4ea7d92` fixed that for the CLI's consumers; this keeps
 * it fixed for the adapter's.
 */
describe('what installing this package costs', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };

  it('declares no runtime dependencies', () => {
    expect(manifest.dependencies ?? {}).toEqual({});
  });

  it('asks only for the runner it reports on', () => {
    expect(Object.keys(manifest.peerDependencies ?? {})).toEqual(['@playwright/test']);
  });

  it('imports nothing at runtime but Node itself', () => {
    const bundle = fs.readFileSync(path.join(root, 'dist', 'index.js'), 'utf8');
    const specifiers = [...bundle.matchAll(/(?:from|require\()\s*["']([^"']+)["']/g)].map(
      (m) => m[1] as string,
    );

    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => !s.startsWith('node:') && !isNodeBuiltin(s))).toEqual([]);
  });

  it('ships every file the fixture entry names', () => {
    const entry = (manifest as { exports?: Record<string, Record<string, string>> }).exports?.['./fixture'];

    expect(Object.keys(entry ?? {})).toEqual(['types', 'import', 'require']);
    expect(Object.values(entry ?? {}).filter((f) => !fs.existsSync(path.join(root, f)))).toEqual([]);
  });

  // The fixture is the one entry that needs the runner at runtime, and nothing else: it bundles the masker,
  // not the client, the session or anything the reporter talks to the platform with.
  it('lets the fixture entry import only Node and the runner', () => {
    for (const file of ['fixture.js', 'fixture.cjs']) {
      const bundle = fs.readFileSync(path.join(root, 'dist', file), 'utf8');
      const specifiers = [...bundle.matchAll(/(?:from|require\()\s*["']([^"']+)["']/g)].map((m) => m[1] as string);

      expect(specifiers).toContain('@playwright/test');
      expect(
        specifiers.filter((s) => s !== '@playwright/test' && !s.startsWith('node:') && !isNodeBuiltin(s)),
      ).toEqual([]);
      expect(bundle).not.toMatch(/\/v1\/|Bearer \$\{/);
      expect(Buffer.byteLength(bundle)).toBeLessThan(24 * 1024);
    }
  });

  /**
   * The size ceiling is the one that can actually go red, and it took a deliberate attempt to
   * break the others to find that out.
   *
   * tsup bundles anything not declared in `dependencies`/`peerDependencies`, and it cannot
   * externalize a subpath import at all — so the check above cannot fail while the manifest stays
   * clean, whatever anyone imports. What *does* change when a library sneaks in is the weight:
   * this bundle is the core plus a few hundred lines of Playwright mapping, and any real
   * dependency doubles it several times over.
   *
   * The number is generous on purpose. It is not a budget for the adapter to grow into — it is a
   * tripwire for "something else came along".
   */
  it('weighs what a fetch client and a mapping layer weigh', () => {
    const bytes = fs.statSync(path.join(root, 'dist', 'index.js')).size;

    // 100 KiB since the masker read Testing Library typing (that pushed it past 96 KiB); 96 KiB since the code snapshot upload joined the reporter core (85.6 KiB with it; 80 KiB after the bulk file routes, 57.8 KiB before them): still the tripwire for "something else came along".
    expect(bytes).toBeLessThan(100 * 1024);
  });
});

/**
 * What the tarball says, as opposed to what the manifest meant.
 *
 * `npm pack --dry-run` lists filenames and nothing else, so both of these shipped once before
 * anything noticed: a `files` entry pointing at a LICENSE that was never copied into the package,
 * and — because npm publishes package.json verbatim — a `workspace:*` range reaching the registry
 * as a dependency no client can resolve. pnpm rewrites that range while packing; npm does not,
 * which is why the publish route is part of the contract and not an implementation detail.
 */
describe('what the published tarball would carry', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    files?: string[];
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };

  it('promises no file it does not have', () => {
    const missing = (manifest.files ?? []).filter((f) => !fs.existsSync(path.join(root, f)));

    expect(missing).toEqual([]);
  });

  it('is published by whatever resolves its workspace ranges', () => {
    const ranges = Object.values({
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    });
    if (!ranges.some((r) => r.startsWith('workspace:'))) return;

    const workflow = fs.readFileSync(
      path.join(root, '..', '..', '.github', 'workflows', 'publish.yml'),
      'utf8',
    );
    const steps = workflow.split(/^ {6}- name: /m).filter((s) => s.includes('packages/playwright'));

    expect(steps.length).toBeGreaterThan(0);
    expect(steps.filter((s) => !/pnpm publish/.test(s))).toEqual([]);
  });
});

/** The builtins this bundle actually reaches for. Named rather than derived from `module.builtinModules`
 * so that adding a new one is a visible change, not a silent one. */
function isNodeBuiltin(specifier: string): boolean {
  // `http`/`https`: the core's own transport, not `fetch` (cli#58). `stream`: a file goes to a bucket piped from disk.
  return ['crypto', 'fs', 'http', 'https', 'os', 'path', 'stream', 'url', 'util'].includes(specifier);
}
