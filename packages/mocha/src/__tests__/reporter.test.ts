import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PendingResult } from '@plune-ai/cli/reporter-core';

const added: PendingResult[] = [];
const calls: string[] = [];
const starts: Record<string, unknown>[] = [];
let startThrows = false;

vi.mock('@plune-ai/cli/reporter-core', async () => {
  const actual = await vi.importActual<typeof import('@plune-ai/cli/reporter-core')>('@plune-ai/cli/reporter-core');
  return {
    ...actual,
    repoRootOf: () => undefined,
    startRun: vi.fn(async (cfg: Record<string, unknown>) => {
      if (startThrows) throw new Error('platform exploded');
      starts.push(cfg);
      calls.push('start');
      return {
        add: async (r: PendingResult) => {
          added.push(r);
          calls.push(`add:${r.rawStatus}`);
        },
        flush: async () => void calls.push('flush'),
        finish: async () => void calls.push('finish'),
        leaveOpen: async () => void calls.push('leaveOpen'),
      };
    }),
  };
});

const { PluneReporter } = await import('../index.js');
const { pathTitleOf, declarationOf } = await import('../results.js');

/** Mocha's `Runner`, as much of it as a reporter sees: an emitter whose class carries the event names. */
class FakeRunner extends EventEmitter {
  static constants = {
    EVENT_RUN_BEGIN: 'start',
    EVENT_RUN_END: 'end',
    EVENT_SUITE_BEGIN: 'suite',
    EVENT_SUITE_END: 'suite end',
    EVENT_TEST_BEGIN: 'test',
    EVENT_TEST_END: 'test end',
    EVENT_TEST_FAIL: 'fail',
    EVENT_TEST_PASS: 'pass',
    EVENT_TEST_PENDING: 'pending',
    EVENT_TEST_RETRY: 'retry',
  };
}

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-mocha-unit-'));
const SPEC = path.join(DIR, 'test', 'array.js');
fs.mkdirSync(path.dirname(SPEC), { recursive: true });
fs.writeFileSync(
  SPEC,
  [
    "describe('Array', function () {",
    "  context('when not present', function () {",
    "    it('should return -1', function () {",
    "      const password = 'hunter2';",
    '    });',
    '  });',
    '});',
    '',
  ].join('\n'),
);

const test = (chain: string[], title: string, retry = 0, type = 'test') => ({
  title,
  type,
  file: SPEC,
  duration: 12,
  titlePath: () => [...chain, title],
  currentRetry: () => retry,
});
const root = { root: true };
const outer = { title: 'Array', parent: root };

function start(reporterOption: Record<string, unknown> = { rootDir: path.join(DIR, 'test') }) {
  const runner = new FakeRunner();
  const reporter = new PluneReporter(runner as never, { reporterOption });
  runner.emit('start');
  const done = () => new Promise<number>((resolve) => reporter.done(3, resolve));
  return { runner, done };
}

beforeEach(() => {
  added.length = 0;
  calls.length = 0;
  starts.length = 0;
  startThrows = false;
  delete process.env['PLUNE_SHARED_RUN'];
});

describe('the key', () => {
  it('is the import formula [path, ...describeChain, title].join("#"), the path from the import --dir, forward slashes', () => {
    // The case import's own test gets this key for this test of test/array.js imported with `--dir test`.
    expect(pathTitleOf(path.join(DIR, 'test'), SPEC, ['Array', '#indexOf()', 'when not present'], 'should return -1')).toBe(
      'array.js#Array##indexOf()#when not present#should return -1',
    );
    expect(pathTitleOf(DIR, SPEC, [], 'top')).toBe('test/array.js#top');
  });
});

describe('the declaration line', () => {
  it('finds it( and specify( with .only/.skip by the title as written, once', () => {
    expect(declarationOf("a();\n  it.only('x y', f);", 'x y')).toEqual({ line: 2, column: 3 });
    expect(declarationOf('specify.skip(`x`, f)', 'x')).toEqual({ line: 1, column: 1 });
  });

  it('gives nothing for a title written twice, not at all, or with a character the file escapes', () => {
    expect(declarationOf("it('x', f); it('x', g);", 'x')).toBeUndefined();
    expect(declarationOf("it('y', f);", 'x')).toBeUndefined();
    expect(declarationOf("it('it\\'s', f);", "it's")).toBeUndefined();
  });
});

describe('a Mocha run', () => {
  it('opens the run at start, sends each event as a result, flushes at the end of a file, closes in done', async () => {
    const { runner, done } = start();
    const chain = ['Array', 'when not present'];
    runner.emit('pass', test(chain, 'should return -1'));
    runner.emit('fail', test(chain, 'fails'), new Error('expected 1 to equal 2'));
    runner.emit('pending', test(chain, 'it.skip or no function or this.skip()'));
    runner.emit('retry', test(chain, 'flaky'), new Error('first try'));
    runner.emit('pass', test(chain, 'flaky', 1));
    runner.emit('suite end', { title: 'when not present', parent: outer });
    runner.emit('suite end', outer);
    expect(await done()).toBe(3);

    expect(calls).toEqual(['start', 'add:passed', 'add:failed', 'add:skipped', 'add:failed', 'add:passed', 'flush', 'finish']);
    // No option given: the core reads PLUNE_TOKEN, PLUNE_RUN, PLUNE_API_URL and the rest itself, as for every adapter.
    expect(starts[0]).toMatchObject({ meta: { runner: 'mocha' } });
    expect(Object.keys(starts[0] ?? {}).sort()).toEqual(['meta']);
    expect(added.map((r) => [r.keys[0]?.value, r.rawStatus, r.execution?.retry, r.source])).toEqual([
      ['array.js#Array#when not present#should return -1', 'passed', 0, 'mocha'],
      ['array.js#Array#when not present#fails', 'failed', 0, 'mocha'],
      ['array.js#Array#when not present#it.skip or no function or this.skip()', 'skipped', 0, 'mocha'],
      ['array.js#Array#when not present#flaky', 'failed', 0, 'mocha'],
      ['array.js#Array#when not present#flaky', 'passed', 1, 'mocha'],
    ]);
    expect(added[1]?.errorContext).toContain('expected 1 to equal 2');
    expect(added[0]?.errorContext).toBeUndefined();
    expect(added[0]?.title).toBe('Array › when not present › should return -1');
  });

  it('points the core at the it( call, whose text the core masks before it leaves the machine', () => {
    const { runner } = start();
    runner.emit('pass', test(['Array', 'when not present'], 'should return -1'));
    expect(added).toHaveLength(0); // added on the chain, after the start
    return vi.waitUntil(() => added.length === 1).then(() => {
      expect(added[0]?.codeAt).toEqual({ file: SPEC, line: 3, column: 5 });
      expect(added[0]?.specRef).toBe('array.js:3');
    });
  });

  it('sends no result for a failing hook: it is not a test', async () => {
    const { runner, done } = start();
    runner.emit('fail', test(['Array'], '"before all" hook', 0, 'hook'), new Error('setup broke'));
    await done();
    expect(added).toEqual([]);
  });

  it('leaves a shared run open', async () => {
    process.env['PLUNE_SHARED_RUN'] = '1';
    const { done } = start();
    await done();
    expect(calls).toEqual(['start', 'leaveOpen']);
  });

  it('takes its options from --reporter-option, a number as text included, and the key path from the working directory by default', async () => {
    const { runner, done } = start({ apiUrl: 'http://127.0.0.1:1', token: 't', batchSize: '50', externalKey: 'k' });
    runner.emit('pass', test(['Array'], 'top'));
    await done();
    expect(starts[0]).toMatchObject({ apiUrl: 'http://127.0.0.1:1', token: 't', batchSize: 50, externalKey: 'k' });
    expect(added[0]?.keys[0]?.value).toBe(`${path.relative(process.cwd(), SPEC).replace(/\\/g, '/')}#Array#top`);
  });

  it('never fails the test run: a platform that refuses the start is said once and done still calls back', async () => {
    startThrows = true;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { runner, done } = start();
    runner.emit('pass', test(['Array'], 'top'));
    expect(await done()).toBe(3);
    expect(stderr.mock.calls.filter(([line]) => String(line).includes('reporting stopped'))).toHaveLength(1);
    stderr.mockRestore();
  });
});
