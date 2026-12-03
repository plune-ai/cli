import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PendingResult } from '@plune-ai/cli/reporter-core';

const added: PendingResult[] = [];
const calls: string[] = [];
const starts: Record<string, unknown>[] = [];
let startThrows = false;

vi.mock('@plune-ai/cli/reporter-core', async () => {
  const actual = await vi.importActual<typeof import('@plune-ai/cli/reporter-core')>(
    '@plune-ai/cli/reporter-core',
  );
  return {
    ...actual,
    repoRootOf: () => undefined,
    startRun: vi.fn(async (cfg: Record<string, unknown>) => {
      if (startThrows) throw new Error('platform exploded');
      starts.push(cfg);
      return {
        add: async (r: PendingResult) => {
          // The core uploads a screenshot by its path: it must still be on disk when the result is added.
          for (const f of r.files ?? []) if (f.path !== undefined) expect(fs.existsSync(f.path)).toBe(true);
          added.push(r);
        },
        flush: async () => void calls.push(`flush:${added.length}`),
        finish: async () => void calls.push('finish'),
        leaveOpen: async () => void calls.push('leaveOpen'),
      };
    }),
  };
});

const { PluneReporter, PluneService, LAUNCHER_VAR } = await import('../index.js');
const { pathTitleOf, screenshotsOf, specPath } = await import('../results.js');

const ROOT = path.resolve('/proj');
const SPEC = pathToFileURL(path.join(ROOT, 'test', 'specs', 'cart.e2e.js')).href;
/** A 1×1 PNG, as `takeScreenshot` returns it. */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const ENV_KEYS = ['PLUNE_RUN', 'PLUNE_SHARD', 'PLUNE_SHARED_RUN', LAUNCHER_VAR];
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  added.length = 0;
  calls.length = 0;
  starts.length = 0;
  startThrows = false;
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** A reporter fed the raw events a WebdriverIO worker emits, through `@wdio/reporter`'s own handling of them. */
function worker() {
  const reporter = new PluneReporter({ writeStream: { write: () => true } as never });
  const emit = (event: string, payload: Record<string, unknown>) => reporter.emit(event, payload);
  let n = 0;
  const test = (title: string, parent: string) => ({ uid: `t${++n}`, cid: '0-0', title, fullTitle: `${parent} ${title}`, parent, specs: [SPEC] });
  return {
    reporter,
    start: () => emit('runner:start', { cid: '0-0', specs: [SPEC], config: { rootDir: ROOT }, capabilities: {} }),
    suite: (title: string, parent?: string) => {
      const s = { uid: `s-${title}`, title, fullTitle: title, cid: '0-0', ...(parent !== undefined ? { parent } : {}) };
      emit('suite:start', s);
      return () => emit('suite:end', s);
    },
    pass: (title: string, parent: string, output: unknown[] = []) => {
      const t = test(title, parent);
      emit('test:start', t);
      for (const o of output) emit('client:afterCommand', o as Record<string, unknown>);
      emit('test:pass', t);
      emit('test:end', t);
    },
    fail: (title: string, parent: string, output: unknown[] = [], retry = false) => {
      const t = test(title, parent);
      emit('test:start', t);
      for (const o of output) emit('client:afterCommand', o as Record<string, unknown>);
      const error = { message: 'expected 1 to equal 2', stack: 'AssertionError: expected 1 to equal 2\n    at Context.<anonymous>' };
      emit(retry ? 'test:retry' : 'test:fail', { ...t, error });
      if (!retry) emit('test:end', t);
    },
    skip: (title: string, parent: string) => {
      const t = test(title, parent);
      emit('test:pending', { ...t, pending: true, state: 'pending' });
      emit('test:end', t);
    },
    end: async () => {
      emit('runner:end', { cid: '0-0', failures: 1, retries: 0 });
      await vi.waitUntil(() => reporter.isSynchronised, { timeout: 2000 });
    },
  };
}

describe('the key', () => {
  it('is the spec path from the project root, each describe and the it, with forward slashes', () => {
    expect(pathTitleOf(ROOT, SPEC, ['cart', 'checkout'], 'pays with a card')).toBe(
      'test/specs/cart.e2e.js#cart#checkout#pays with a card',
    );
    expect(pathTitleOf(ROOT, path.join(ROOT, 'a.js'), [], 'top')).toBe('a.js#top');
  });

  it('reads a spec WebdriverIO names as a file URL', () => {
    expect(specPath(SPEC)).toBe(path.join(ROOT, 'test', 'specs', 'cart.e2e.js'));
  });
});

describe('screenshots in the command log', () => {
  it('finds a Classic takeScreenshot, a BiDi capture, and one picture seen twice once', () => {
    const shots = screenshotsOf([
      { type: 'command', command: 'takeScreenshot' },
      { type: 'result', command: 'takeScreenshot', endpoint: '/session/:sessionId/screenshot', result: { value: PNG_B64 } },
      { type: 'result', command: 'saveScreenshot', result: { value: PNG_B64 } },
      { type: 'result', command: 'browsingContextCaptureScreenshot', result: { data: Buffer.concat([Buffer.from(PNG_B64, 'base64'), Buffer.from([0])]).toString('base64') } },
      { type: 'result', command: 'getTitle', result: { value: PNG_B64 } },
      { type: 'result', command: 'takeScreenshot', result: { value: 'not a picture at all' } },
    ]);
    expect(shots).toHaveLength(2);
  });
});

describe('a worker', () => {
  it('sends passed, failed with its error and screenshot, and skipped, keyed by path-title', async () => {
    const w = worker();
    w.start();
    const endCart = w.suite('cart');
    w.pass('adds an item', 'cart');
    const endCheckout = w.suite('checkout', 'cart');
    w.fail('pays with a card', 'checkout', [
      { type: 'result', command: 'takeScreenshot', endpoint: '/session/:sessionId/screenshot', result: { value: PNG_B64 } },
    ]);
    endCheckout();
    w.skip('removes an item', 'cart');
    endCart();
    await w.end();

    expect(added.map((r) => [r.keys[0]?.value, r.rawStatus, r.execution?.retry])).toEqual([
      ['test/specs/cart.e2e.js#cart#adds an item', 'passed', 0],
      ['test/specs/cart.e2e.js#cart#checkout#pays with a card', 'failed', 0],
      ['test/specs/cart.e2e.js#cart#removes an item', 'skipped', 0],
    ]);
    const failed = added[1]!;
    expect(failed.failure?.headline).toContain('expected 1 to equal 2');
    expect(failed.files?.map((f) => [f.name, f.contentType])).toEqual([['screenshot-1.png', 'image/png']]);
    expect(failed.source).toBe('webdriverio');
    expect(failed.specRef).toBe('test/specs/cart.e2e.js');
    expect(added[0]!.files).toBeUndefined();
    // Sent when the spec's outer describe ended, then the run left as the environment says.
    expect(calls).toEqual(['flush:3', 'finish']);
    expect(starts[0]?.['meta']).toMatchObject({ runner: 'webdriverio' });
  });

  it('sends each attempt of a retried test as its own result', async () => {
    const w = worker();
    w.start();
    const end = w.suite('cart');
    w.fail('flaky', 'cart', [], true);
    w.pass('flaky', 'cart');
    end();
    await w.end();
    expect(added.map((r) => [r.rawStatus, r.execution?.retry, r.resultKey])).toEqual([
      ['failed', 0, expect.any(String)],
      ['passed', 1, expect.any(String)],
    ]);
    expect(added[0]!.resultKey).not.toBe(added[1]!.resultKey);
  });

  it('under the service leaves the run open and does not tell anyone to close it', async () => {
    process.env[LAUNCHER_VAR] = '1';
    const w = worker();
    w.start();
    const end = w.suite('cart');
    w.pass('adds an item', 'cart');
    end();
    await w.end();
    expect(calls.at(-1)).toBe('leaveOpen');
    const log = starts[0]?.['log'] as (line: string) => void;
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    log('plune: run r1 is still open — close it with "plune run finish r1".');
    log('plune: 1 accepted');
    expect(err.mock.calls.map((c) => String(c[0]))).toEqual(['plune: 1 accepted\n']);
    err.mockRestore();
  });

  it('opens no run when nothing ran, and never throws when the platform does', async () => {
    const quiet = worker();
    quiet.start();
    await quiet.end();
    expect(starts).toHaveLength(0);

    startThrows = true;
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const w = worker();
    w.start();
    const end = w.suite('cart');
    w.pass('a', 'cart');
    w.pass('b', 'cart');
    end();
    await w.end();
    expect(err.mock.calls.map((c) => String(c[0]))).toEqual(['plune: reporting stopped — platform exploded\n']);
    err.mockRestore();
  });
});

describe('the launcher service', () => {
  it('gives every worker one run key, keeps the shard to itself, and closes the run after the last worker', async () => {
    process.env['PLUNE_SHARD'] = '2/3';
    const service = new PluneService({ apiUrl: 'http://127.0.0.1:1' });
    service.onPrepare();
    const key = process.env['PLUNE_RUN'];
    expect(key).toMatch(/^wdio-[0-9a-f-]{36}$/);
    expect(process.env[LAUNCHER_VAR]).toBe('1');
    // A worker must not report the shard done: only the launcher, once.
    expect(process.env['PLUNE_SHARD']).toBeUndefined();

    await service.onComplete(1, {}, {}, { finished: 2, failed: 1 });
    expect(starts).toEqual([expect.objectContaining({ externalKey: key, apiUrl: 'http://127.0.0.1:1' })]);
    expect(process.env['PLUNE_SHARD']).toBe('2/3');
    expect(calls).toEqual(['leaveOpen']);
  });

  it('keeps a PLUNE_RUN it was given, finishes an unshared run, and opens nothing when no worker ran', async () => {
    process.env['PLUNE_RUN'] = 'ci-42';
    const service = new PluneService();
    service.onPrepare();
    expect(process.env['PLUNE_RUN']).toBe('ci-42');
    await service.onComplete(0, {}, {}, { finished: 3, failed: 0 });
    expect(calls).toEqual(['finish']);
    expect(process.env[LAUNCHER_VAR]).toBeUndefined();

    const idle = new PluneService();
    idle.onPrepare();
    await idle.onComplete(0, {}, {}, { finished: 0, failed: 0 });
    expect(starts).toHaveLength(1);
  });

  it('never throws out of onComplete, which would fail the test run', async () => {
    startThrows = true;
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const service = new PluneService();
    service.onPrepare();
    await expect(service.onComplete(0, {}, {}, { finished: 1, failed: 0 })).resolves.toBeUndefined();
    expect(String(err.mock.calls[0]?.[0])).toContain('could not close the run — platform exploded');
    err.mockRestore();
  });
});
