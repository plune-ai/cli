/**
 * One line after a refused token when this CLI is older than the one on npm (#438).
 *
 * An old global install keeps the default address it was built with, and a production token sent there is
 * refused like a revoked one. The refusal text cannot know that, so the latest version is asked for here,
 * only after a 401: never on a run that went well, never in CI, never with `PLUNE_NO_UPDATE_CHECK` set.
 * Any failure (offline, slow, a registry answer we cannot read) prints nothing.
 */

const LATEST_URL = 'https://registry.npmjs.org/@plune-ai/cli/latest';
const TIMEOUT_MS = 1500;

/** `a` is newer than `b`, by the numbers of `major.minor.patch`. A pre-release tag is ignored. */
export function isNewer(a: string, b: string): boolean {
  const pa = a.split('-')[0]!.split('.').map(Number);
  const pb = b.split('-')[0]!.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (Number.isNaN(x) || Number.isNaN(y)) return false;
    if (x !== y) return x > y;
  }
  return false;
}

export async function outdatedCliLine(
  installed: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  // `||`, as for every variable here: set but empty is not set.
  if (env['CI']?.trim() || env['PLUNE_NO_UPDATE_CHECK']?.trim()) return undefined;
  try {
    const res = await fetchImpl(LATEST_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return undefined;
    const { version } = (await res.json()) as { version?: unknown };
    if (typeof version !== 'string' || !isNewer(version, installed)) return undefined;
    return (
      `This CLI is ${installed} and the latest is ${version}; an older version may send the token to an old ` +
      `address. Update: npm i -g @plune-ai/cli@latest`
    );
  } catch {
    return undefined;
  }
}
