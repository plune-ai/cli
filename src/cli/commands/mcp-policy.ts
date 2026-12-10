import { readFile } from 'node:fs/promises';
import { parsePolicy, type PermissionPolicy } from '../../mcp-tools/index.js';

/**
 * #3510: the rules of what may be done without a person, as they are read from the settings of the caller.
 *
 * The value is a path to a file, or the rules themselves when it starts with `{`. A file that cannot be read, or rules
 * that cannot be read, only narrow the permission: the rules that are left are none, so every write is asked about.
 * The reason is written to the log, never to the protocol: stdout carries the protocol alone.
 */
export async function readPolicy(value: string | undefined, sessionId?: string): Promise<PermissionPolicy> {
  const raw = value?.trim();
  if (raw === undefined || raw === '') return { rules: [], sessionId };
  const text = raw.startsWith('{') ? raw : await readFile(raw, 'utf8').catch(() => undefined);
  if (text === undefined) {
    process.stderr.write(`plune mcp: the permission rules of ${raw} could not be read, so every write is asked about\n`);
    return { rules: [], sessionId };
  }
  return parsePolicy(text, sessionId);
}
