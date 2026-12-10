// Dirty edge: read a `.env` into the environment before a command runs (CLI_SPEC §2). Which
// directories, and in what order, is the program's rule (the preAction hook in cli.ts) — this is
// only the loader. Pure core never reads process.env directly for secrets — the CLI enriches the
// environment here, then the provider layer reads keys from it (FR-7).

import { config as dotenvConfig, parse } from 'dotenv';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Load `<dir>/.env` into `process.env`.
 *
 * - Variables already present in `process.env` are NOT overwritten (`override: false`) —
 *   an explicit shell export always wins over the file (AC-T02.2), and so does a variable an
 *   earlier `loadEnv` already set: the first directory loaded wins where two files disagree.
 * - A missing `.env` is silently ignored — dotenv reports it via `result.error`, never throws
 *   (AC-T02.3).
 * - Key *values* are never logged here; we only mutate the environment (NFR-2).
 */
export function loadEnv(dir: string): void {
  // quiet: dotenv 17 and later print «injected env (N) from .env» on every load unless told not to (#480).
  dotenvConfig({ path: path.join(dir, '.env'), override: false, quiet: true });
}

/** `--env-file` names a file that cannot be read: said, never a quiet run without the token it was meant to give. */
export class EnvFileError extends Error {
  constructor(file: string, reason: string) {
    super(`--env-file: cannot read ${file}: ${reason}`);
    this.name = 'EnvFileError';
  }
}

/**
 * `--env-file <file>`: its `PLUNE_*` variables into `process.env`, and no other key: the file may be a project's whole
 * `.env`, and the CLI has no business with its other secrets. Parsed as `loadEnv` parses (dotenv), and like it never
 * overrides a variable that is already set.
 */
export function loadPluneEnvFile(file: string): void {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new EnvFileError(file, code === 'ENOENT' ? 'no such file' : code === 'EISDIR' ? 'it is a directory' : (code ?? 'unreadable'));
  }
  for (const [key, value] of Object.entries(parse(text)))
    if (key.startsWith('PLUNE_') && process.env[key] === undefined) process.env[key] = value;
}
