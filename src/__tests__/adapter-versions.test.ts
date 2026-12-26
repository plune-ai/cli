// The release gate that keeps an adapter from being left behind: a changed bundle under a version npm already serves.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const folder = (files: Record<string, string>): string => {
  const dir = join(mkdtempSync(join(tmpdir(), 'adapter-versions-')), 'dist');
  mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
};

it('names a shipped file that changed, came or went, and nothing else', async () => {
  const { changedFiles } = (await import(new URL('../../scripts/adapter-versions.mjs', import.meta.url).href)) as {
    changedFiles: (built: string, published: string) => string[];
  };
  const published = folder({ 'index.js': 'a\n', 'index.cjs': 'b', 'gone.js': 'c', 'index.d.ts': 'types' });
  expect(changedFiles(published, published)).toEqual([]);
  const built = folder({ 'index.js': 'a\r\n', 'index.cjs': 'B', 'new.mjs': 'd', 'index.d.ts': 'other types' });
  expect(changedFiles(built, published)).toEqual(['gone.js', 'index.cjs', 'new.mjs']);
  expect(changedFiles(join(built, 'no-such-folder'), published)).toEqual(['gone.js', 'index.cjs', 'index.js']);
});
