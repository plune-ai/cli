#!/usr/bin/env node
// Every package beside the CLI compiles the CLI's own source into itself, and one tag publishes them all. A package
// whose version is on npm already is skipped without a word, so a fix in the shared source reaches nobody until
// somebody remembers the number (0.54.0 went out that way). This compares what was just built with what npm serves
// under the same version, and fails while a release is being cut: when the CLI's own version is not on npm yet.
//
//   node scripts/adapter-versions.mjs        after `build` in every package

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REGISTRY = 'https://registry.npmjs.org';

/** The names of the shipped files that differ between two `dist` folders; source maps and types are left out. */
export function changedFiles(built, published) {
  const list = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => /\.(js|cjs|mjs)$/.test(f)) : []);
  const text = (dir, file) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n') : undefined);
  return [...new Set([...list(built), ...list(published)])].filter((f) => text(built, f) !== text(published, f)).sort();
}

/** The tarball address of a version, or undefined when npm has no such version. Any other answer is an error. */
async function tarballOf(name, version) {
  const res = await fetch(`${REGISTRY}/${name.replace('/', '%2F')}`);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`npm answered ${res.status} for ${name}`);
  return (await res.json()).versions?.[version]?.dist?.tarball;
}

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const cli = manifest(root);
  if ((await tarballOf(cli.name, cli.version)) !== undefined) {
    console.log(`${cli.name} ${cli.version} is on npm: no release is being cut, nothing to compare.`);
    return;
  }
  const stale = [];
  for (const entry of readdirSync(join(root, 'packages'))) {
    const dir = join(root, 'packages', entry);
    if (!existsSync(join(dir, 'package.json'))) continue;
    const { name, version, private: hidden } = manifest(dir);
    if (hidden === true) continue;
    const url = await tarballOf(name, version);
    if (url === undefined) {
      console.log(`${name} ${version}: a new version, published with this release.`);
      continue;
    }
    if (!existsSync(join(dir, 'dist'))) throw new Error(`${name} is not built`);
    const temp = mkdtempSync(join(tmpdir(), 'adapter-'));
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`npm answered ${res.status} for ${url}`);
      execFileSync('tar', ['-xz'], { cwd: temp, input: Buffer.from(await res.arrayBuffer()) });
      const files = changedFiles(join(dir, 'dist'), join(temp, 'package', 'dist'));
      if (files.length > 0) stale.push(`${name} ${version} is on npm already, and its ${files.join(', ')} changed since`);
      else console.log(`${name} ${version}: the same as on npm.`);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (stale.length === 0) return;
  console.error(`${stale.join('\n')}\nGive each of them a new version and a line in CHANGELOG.md, or the release leaves them as they are.`);
  process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
