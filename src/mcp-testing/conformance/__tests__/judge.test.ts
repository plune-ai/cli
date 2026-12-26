// A schema of a server judged in bounded time: a pattern that never ends is a problem to report, not a hang.

import { expect, it } from 'vitest';
import { ConnectError } from '../../connect/session.js';
import { lost } from '../../../cli/commands/mcp-conformance.js';
import { judge } from '../checks/schema.js';

it('CLI · mcp conformance · a pattern that never ends is stopped and named', () => {
  const j = judge({ type: 'string', pattern: '^(a+)+$' });
  if (j.valid !== true) throw new Error('the schema is valid');
  expect(j.check('aaa')).toBeUndefined();
  expect(j.check('b')).toContain('must match pattern');
  expect(j.check(`${'a'.repeat(40)}!`)).toBe('it could not be checked in 2 seconds');
}, 20_000);

it('CLI · mcp conformance · a check that threw on a deep answer costs that check alone', () => {
  expect(lost(new RangeError('Maximum call stack size exceeded'))).toMatchObject({ state: 'could-not-run', reason: 'prerequisite-failed' });
  expect(() => lost(new TypeError('a bug'))).toThrow('a bug');
  expect(lost(new ConnectError('timeout', 'no answer', []))).toMatchObject({ reason: 'timeout', actual: 'no answer' });
});
