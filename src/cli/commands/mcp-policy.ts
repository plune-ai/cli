import { readFile } from 'node:fs/promises';
import { PolicyError, parsePolicy, type PermissionPolicy } from '../../mcp-tools/index.js';
import { safeLine } from '../../reporters/helpers.js';

/**
 * The rules of what may be done without a person, as they are read from the settings of the caller.
 *
 * The value is a path to a file, or the rules themselves when it starts with `{`. No value is no rules. A file that
 * cannot be read, or rules that are not rules, stop the server before it starts: running on without a `deny` the
 * person wrote would do what they forbade.
 */
export async function readPolicy(value: string | undefined, sessionId?: string): Promise<PermissionPolicy> {
  const raw = value?.replace(/^\uFEFF/, '').trim();
  if (raw === undefined || raw === '') return { rules: [], sessionId };
  const inline = raw.startsWith('{');
  try {
    return parsePolicy(inline ? raw : await readFile(raw, 'utf8'), sessionId);
  } catch (err) {
    const where = inline ? 'The permission rules' : `The permission rules of ${raw}`;
    throw new PolicyError(safeLine(`${where} could not be read, so the server did not start: ${(err as Error).message}`));
  }
}
