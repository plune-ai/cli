// A schema of a server judged in bounded time: a pattern that never ends is not a hang.

import { expect, it } from 'vitest';
import { ConnectError } from '../../connect/session.js';
import { lost } from '../../../cli/commands/mcp-conformance.js';
import { createRedactor } from '../../connect/redact.js';
import { collectIssued, type OauthContext } from '../checks/auth.js';
import type { ConformanceContext } from '../checks/index.js';
import { judge } from '../checks/schema.js';
import { TOOLS } from '../checks/tools.js';

it('CLI · mcp conformance · a pattern that never ends is stopped', () => {
  const j = judge({ type: 'string', pattern: '^(a+)+$' });
  if (j.valid !== true) throw new Error('the schema is valid');
  expect(j.check('aaa')).toBeUndefined();
  expect(j.check('b')).toContain('must match pattern');
  // Not a wrong schema: the check could not run.
  expect(() => j.check(`${'a'.repeat(40)}!`)).toThrow(new RangeError('a schema took over 2 seconds'));
  const properties = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`p${i}`, { type: 'string' }]));
  expect(() => judge({ type: 'object', properties })).toThrow(RangeError);
}, 20_000);

it('CLI · mcp conformance · a check that threw on a deep answer costs that check alone', () => {
  expect(lost(new RangeError('Maximum call stack size exceeded'))).toMatchObject({ state: 'could-not-run', reason: 'prerequisite-failed' });
  expect(() => lost(new TypeError('a bug'))).toThrow('a bug');
  expect(lost(new ConnectError('timeout', 'no answer', []))).toMatchObject({ reason: 'timeout', actual: 'no answer' });
});

it('CLI · mcp conformance · a server cannot break the masking with half a character or a flood of values', () => {
  expect(createRedactor(['\ud800abcdefgh']).text('x \ud800abcdefgh')).toBe('x ***');
  const ctx = { secrets: new Set<string>() } as unknown as OauthContext;
  expect(() => collectIssued(ctx, { my_token: Array.from({ length: 5000 }, (_, i) => `value-${i}`) })).toThrow(RangeError);
});

it('CLI · mcp conformance · a schema too large to check does not hide a wrong one beside it', async () => {
  const properties = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`p${i}`, { type: 'string' }]));
  const large = { name: 'large', inputSchema: { type: 'object', properties } };
  const wrong = { name: 'wrong', inputSchema: { type: 'object', required: 'a' } };
  const check = (items: unknown[]) =>
    TOOLS['tools-input-schema-valid']!({
      era: 'modern',
      discover: { kind: 'result', result: { capabilities: { tools: {} } } },
      memo: async () => ({ items, pages: [items], results: [], ended: true, repeatedCursor: false }),
    } as unknown as ConformanceContext);
  expect(await check([large])).toMatchObject({ state: 'could-not-run', actual: expect.stringContaining('large: ') });
  expect(await check([large, wrong])).toMatchObject({ state: 'failed', actual: expect.stringContaining('wrong: ') });
});
