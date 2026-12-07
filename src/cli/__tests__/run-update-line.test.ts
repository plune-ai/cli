// #451: a `run` command that ends with `process.exit` on a refused token still prints the update line (#438)
// before it exits, with the same exit code. The handler is replaced to refuse as the real one does on a 401.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../commands/run-lifecycle.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../commands/run-lifecycle.js')>();
  const { tokenRefusedBy } = await import('../api-url.js');
  return {
    ...real,
    handleRunStart: async () => {
      throw new real.RunCommandError(
        `Your API token was rejected (401). ${tokenRefusedBy('http://127.0.0.1:1')}`,
      );
    },
  };
});
vi.mock('../update-check.js', () => ({ outdatedCliLine: async () => 'UPDATE LINE' }));

import { createProgram } from '../../cli.js';

let stderr: string;
beforeEach(() => {
  stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${String(code)}`);
  });
});
afterEach(() => vi.restoreAllMocks());

it('CLI · run start · a refused token prints the update line before exit 1', async () => {
  await expect(createProgram().parseAsync(['node', 'plune', 'run', 'start'])).rejects.toThrow(
    'exit 1',
  );
  expect(stderr).toContain('rejected (401)');
  expect(stderr.indexOf('UPDATE LINE')).toBeGreaterThan(stderr.indexOf('rejected (401)'));
});
