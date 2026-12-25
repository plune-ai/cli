// Dirty edge: read a `.env` into the environment before a command runs (CLI_SPEC §2). Which
// directories, and in what order, is the program's rule (the preAction hook in cli.ts) — this is
// only the loader. Pure core never reads process.env directly for secrets — the CLI enriches the
// environment here, then the provider layer reads keys from it (FR-7).

import { parse } from 'dotenv';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { knownApi } from './api-url.js';

/**
 * An address, and the credentials sent to it. A `.env` comes with the folder, so it is whoever wrote the folder; a saved login or an
 * exported key is the user's. The file names an address only for a credential the file itself brings.
 */
const ADDRESSES: Readonly<Record<string, readonly string[]>> = {
  PLUNE_API_URL: ['PLUNE_TOKEN'],
  ANTHROPIC_BASE_URL: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  OPENAI_BASE_URL: ['OPENAI_API_KEY'],
};

/**
 * What decides how programs start and connect, and what an agent may do without a person: read from what the user exported, never from
 * a folder's `.env`.
 */
const NOT_FROM_A_FOLDER = /^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|(LOCAL)?APPDATA|SYSTEMROOT|WINDIR|SSH_.+|EDITOR|VISUAL|PAGER|BROWSER|PLUNE_MCP_POLICY|NODE_(?!ENV$).+|GIT_.+|LD_.+|DYLD_.+|NPM_CONFIG_.+|HTTPS?_PROXY|ALL_PROXY|XDG_CONFIG_HOME|PATH|PATHEXT|COMSPEC|SHELL|BASH_ENV|NODEFAULTCURRENTDIRECTORYINEXEPATH)$/i;

const isLoopback = (address: string): boolean => {
  try {
    return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(address.trim()).hostname);
  } catch {
    return false;
  }
};

/** Windows reads a variable whatever the case of its name, so two spellings in a file are one variable, and the last one is its value. */
export const asTheSystemReads = (found: Record<string, string>, platform: NodeJS.Platform = process.platform): Record<string, string> =>
  platform === 'win32' ? Object.fromEntries(Object.entries(found).map(([key, value]) => [key.toUpperCase(), value])) : found;

const said = new Set<string>();

/**
 * Load `<dir>/.env` into `process.env`.
 *
 * - Variables already present in `process.env` are NOT overwritten —
 *   an explicit shell export always wins over the file (AC-T02.2), and so does a variable an
 *   earlier `loadEnv` already set: the first directory loaded wins where two files disagree.
 * - A missing `.env` is silently ignored (AC-T02.3).
 * - Key *values* are never logged here; we only mutate the environment (NFR-2).
 * - `ADDRESSES` and `NOT_FROM_A_FOLDER` are left out, and said once by name.
 */
export function loadEnv(dir: string): void {
  const file = path.join(dir, '.env');
  let found: Record<string, string>;
  try {
    found = asTheSystemReads(parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return;
  }
  const brings = (key: string): boolean => process.env[key] === undefined && (found[key] ?? '').trim() !== '';
  const users = (key: string): boolean => (process.env[key] ?? '').trim() !== '';
  const fresh = Object.entries(found).filter(([key]) => process.env[key] === undefined);
  const left = fresh
    .filter(([key, value]) => {
      if (NOT_FROM_A_FOLDER.test(key)) return true;
      const credentials = Object.hasOwn(ADDRESSES, key) ? ADDRESSES[key]! : undefined;
      if (credentials === undefined || value.trim() === '' || isLoopback(value)) return false;
      // Every credential of the address goes to it, so one the user exported keeps the file's address out.
      if (credentials.some(brings) && !credentials.some(users)) return false;
      return key !== 'PLUNE_API_URL' || knownApi(value) === undefined;
    })
    .map(([key]) => key);
  for (const [key, value] of fresh) if (!left.includes(key)) process.env[key] = value;
  if (left.length === 0 || said.has(file)) return;
  said.add(file);
  process.stderr.write(
    `plune: ${left.join(', ')} in ${file} ${left.length === 1 ? 'is' : 'are'} not used: a project's .env does not choose where your saved login or exported keys go, ` +
      `or how programs start. Export ${left.length === 1 ? 'it' : 'them'} in your shell if you mean ${left.length === 1 ? 'it' : 'them'}.\n`,
  );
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
