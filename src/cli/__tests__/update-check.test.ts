import { describe, expect, it, vi } from 'vitest';
import { isNewer, outdatedCliLine } from '../update-check.js';

// #438: after a refused token, say when the installed CLI is older than the one on npm.
const registry = (version: string) =>
  vi.fn(async () => new Response(JSON.stringify({ version }), { status: 200 })) as unknown as typeof fetch;

describe('update line after a refused token (#438)', () => {
  it('an outdated CLI gets one line with both versions and the upgrade command', async () => {
    const fetchImpl = registry('0.48.0');
    const line = await outdatedCliLine('0.24.0', {}, fetchImpl);
    expect(line).toContain('0.24.0');
    expect(line).toContain('0.48.0');
    expect(line).toContain('npm i -g @plune-ai/cli@latest');
    expect(line).not.toContain('\n');
    expect(fetchImpl).toHaveBeenCalledWith('https://registry.npmjs.org/@plune-ai/cli/latest', expect.anything());
  });

  it('the latest CLI gets no line', async () => {
    expect(await outdatedCliLine('0.48.0', {}, registry('0.48.0'))).toBeUndefined();
  });

  it.each([{ CI: 'true' }, { PLUNE_NO_UPDATE_CHECK: '1' }])('makes no network call with %o', async (env) => {
    const fetchImpl = registry('9.9.9');
    expect(await outdatedCliLine('0.24.0', env, fetchImpl)).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a failed lookup prints nothing', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await outdatedCliLine('0.24.0', {}, fetchImpl)).toBeUndefined();
  });

  it('compares versions by number, not as text', () => {
    expect(isNewer('0.48.0', '0.9.0')).toBe(true);
    expect(isNewer('1.0.0', '0.48.0')).toBe(true);
    expect(isNewer('0.48.0', '0.48.0')).toBe(false);
    expect(isNewer('0.47.9', '0.48.0')).toBe(false);
  });
});
