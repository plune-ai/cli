/// <reference types="cypress" />
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PendingResult } from '@plune-ai/cli/reporter-core';
import type { CypressSpecResults } from '../results.js';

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
    repoRootOf: () => '/repo',
    startRun: vi.fn(async (cfg: Record<string, unknown>) => {
      if (startThrows) throw new Error('platform exploded');
      starts.push(cfg);
      return {
        add: async (r: PendingResult) => void added.push(r),
        flush: async () => void calls.push(`flush:${added.length}`),
        finish: async () => void calls.push('finish'),
        leaveOpen: async () => void calls.push('leaveOpen'),
      };
    }),
  };
});

const { plune } = await import('../index.js');
const { pathTitleOf, resultsOf, screenshotOwner } = await import('../results.js');

type Handler = (...args: unknown[]) => unknown;

/** Cypress's `on`, recording what was registered. */
function events(): {
  on: Parameters<typeof plune>[0];
  fire: (event: string, ...args: unknown[]) => Promise<unknown>;
} {
  const handlers = new Map<string, Handler>();
  const on = ((event: string, fn: Handler) => void handlers.set(event, fn)) as Parameters<
    typeof plune
  >[0];
  return { on, fire: async (event, ...args) => handlers.get(event)?.(...args) };
}

const spec = { relative: 'cypress/e2e/cart.cy.js', absolute: '/repo/cypress/e2e/cart.cy.js' };
const results = (over: Partial<CypressSpecResults> = {}): CypressSpecResults => ({
  stats: { startedAt: '2026-12-03T10:00:00.000Z' },
  tests: [
    {
      title: ['cart', 'adds an item'],
      state: 'passed',
      displayError: null,
      duration: 120,
      attempts: [{ state: 'passed' }],
    },
    {
      title: ['cart', 'checkout', 'pays'],
      state: 'failed',
      displayError: 'AssertionError: expected 1 to equal 2',
      duration: 300,
      attempts: [{ state: 'failed' }],
    },
    {
      title: ['cart', 'removes an item'],
      state: 'pending',
      displayError: null,
      duration: 0,
      attempts: [],
    },
  ],
  screenshots: [
    { path: '/repo/cypress/screenshots/cart.cy.js/cart -- checkout -- pays (failed).png' },
  ],
  video: null,
  ...over,
});

beforeEach(() => {
  added.length = 0;
  calls.length = 0;
  starts.length = 0;
  startThrows = false;
  for (const name of [
    'PLUNE_SHARD',
    'PLUNE_SHARED_RUN',
    'PLUNE_PROCEED',
    'GITHUB_ACTIONS',
    'GITLAB_CI',
    'JENKINS_URL',
  ])
    vi.stubEnv(name, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the key a test is found by', () => {
  it('is the spec path from the project root, then every describe/context title, then the it title, joined by #', () => {
    expect(pathTitleOf(spec, { title: ['cart', 'checkout', 'pays'] })).toBe(
      'cypress/e2e/cart.cy.js#cart#checkout#pays',
    );
  });

  it('is spelled with forward slashes on Windows too', () => {
    expect(pathTitleOf({ relative: 'cypress\\e2e\\cart.cy.js' }, { title: ['t'] })).toBe(
      'cypress/e2e/cart.cy.js#t',
    );
  });
});

describe('a spec’s results, as the core takes them', () => {
  const sent = resultsOf(spec, results(), '/repo');
  const byTitle = (t: string) =>
    sent.find((r) => r.title === t) as PendingResult & Record<string, unknown>;

  it('one per test, keyed by path-title, from source cypress', () => {
    expect(sent.map((r) => r.keys)).toEqual([
      [{ kind: 'path-title', value: 'cypress/e2e/cart.cy.js#cart#adds an item' }],
      [{ kind: 'path-title', value: 'cypress/e2e/cart.cy.js#cart#checkout#pays' }],
      [{ kind: 'path-title', value: 'cypress/e2e/cart.cy.js#cart#removes an item' }],
    ]);
    expect(new Set(sent.map((r) => r.source))).toEqual(new Set(['cypress']));
    expect(sent.map((r) => r.resultKey)).toEqual([
      'cypress/e2e/cart.cy.js#cart#adds an item#0',
      'cypress/e2e/cart.cy.js#cart#checkout#pays#0',
      'cypress/e2e/cart.cy.js#cart#removes an item#0',
    ]);
  });

  it('passed and failed as Cypress said them, and it.skip (Mocha’s "pending") as skipped', () => {
    expect(sent.map((r) => r.rawStatus)).toEqual(['passed', 'failed', 'skipped']);
  });

  it('a failure carries its error and its screenshot; the others carry neither', () => {
    const failed = byTitle('cart › checkout › pays');
    expect(failed['errorContext']).toBe('AssertionError: expected 1 to equal 2');
    expect(failed['failure']).toMatchObject({ headline: 'AssertionError: expected 1 to equal 2' });
    expect(failed['files']).toEqual([
      {
        name: 'cart -- checkout -- pays (failed).png',
        contentType: 'image/png',
        path: '/repo/cypress/screenshots/cart.cy.js/cart -- checkout -- pays (failed).png',
      },
    ]);
    expect(byTitle('cart › adds an item')['files']).toBeUndefined();
    expect(byTitle('cart › adds an item')['errorContext']).toBeUndefined();
  });

  it('names the test by its @P token when the title has one', () => {
    const [one] = resultsOf(
      spec,
      results({
        tests: [
          {
            title: ['logs in @P42'],
            state: 'passed',
            displayError: null,
            attempts: [{ state: 'passed' }],
          },
        ],
      }),
    );
    expect(one?.testCaseId).toBe('42');
  });

  it('a retried test is one result per attempt, the screenshot of each on its own attempt', () => {
    const flaky = resultsOf(
      spec,
      results({
        tests: [
          {
            title: ['cart', 'pays'],
            state: 'passed',
            displayError: null,
            duration: 50,
            attempts: [{ state: 'failed' }, { state: 'passed' }],
          },
        ],
        screenshots: [{ path: '/s/cart -- pays (failed).png' }],
        video: '/v/cart.cy.js.mp4',
      }),
    );
    expect(flaky.map((r) => [r.resultKey, r.rawStatus, r.execution?.retry])).toEqual([
      ['cypress/e2e/cart.cy.js#cart#pays#0', 'failed', 0],
      ['cypress/e2e/cart.cy.js#cart#pays#1', 'passed', 1],
    ]);
    // The video only on the attempt that failed.
    expect(flaky[0]?.files).toEqual([
      {
        name: 'cart -- pays (failed).png',
        contentType: 'image/png',
        path: '/s/cart -- pays (failed).png',
      },
      { name: 'cart.cy.js.mp4', contentType: 'video/mp4', path: '/v/cart.cy.js.mp4' },
    ]);
    expect(flaky[1]?.files).toBeUndefined();
  });
});

describe('which test a screenshot is of', () => {
  const tests = [{ title: ['a'] }, { title: ['a', 'b'] }, { title: ['what?', 'x/y'] }];

  it.each([
    ['a -- b (failed).png', { test: 1, attempt: 0 }],
    ['a (failed).png', { test: 0, attempt: 0 }],
    ['a -- b (failed) (attempt 3).png', { test: 1, attempt: 2 }],
    ['a -- b (1).png', { test: 1, attempt: 0 }],
    ['what -- xy (failed).png', { test: 2, attempt: 0 }],
    ['my-own-name.png', undefined],
    ['a -- bc.png', undefined],
  ])('%s', (file, owner) => {
    expect(screenshotOwner(`/shots/spec.cy.js/${file}`, tests)).toEqual(owner);
  });
});

describe('the plugin in setupNodeEvents', () => {
  it('sends each spec as it finishes, and closes the run after the last', async () => {
    const { on, fire } = events();
    expect(plune(on, { projectRoot: '/repo' })).toEqual({ projectRoot: '/repo' });

    await fire('after:spec', spec, results());
    expect(calls).toEqual(['flush:3']);
    await fire('after:spec', { relative: 'cypress/e2e/b.cy.js' }, results());
    await fire('after:run', {});

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ meta: { runner: 'cypress' } });
    expect(calls).toEqual(['flush:3', 'flush:6', 'finish']);
  });

  it('a shard leaves the run open for the others', async () => {
    vi.stubEnv('PLUNE_SHARD', '1/2');
    const { on, fire } = events();
    plune(on);
    await fire('after:spec', spec, results());
    await fire('after:run', {});
    expect(calls.at(-1)).toBe('leaveOpen');
  });

  it('opens no run when nothing ran — and none under cypress open, which gives no results', async () => {
    const { on, fire } = events();
    plune(on);
    await fire('after:spec', spec, undefined);
    await fire('after:spec', spec, results({ tests: [] }));
    await fire('after:run', undefined);
    expect(starts).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('never fails the Cypress run: a broken platform is one line on stderr', async () => {
    startThrows = true;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { on, fire } = events();
    plune(on);
    await expect(fire('after:spec', spec, results())).resolves.toBeUndefined();
    await expect(fire('after:spec', spec, results())).resolves.toBeUndefined();
    await expect(fire('after:run', {})).resolves.toBeUndefined();
    expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
      'plune: reporting stopped — platform exploded\n',
    ]);
    stderr.mockRestore();
  });

  it('takes Cypress’s own on and config types as they are', () => {
    // Compile-time: `pnpm typecheck` fails here if the plugin's signature drifts from Cypress's.
    const setup = (
      on: Cypress.PluginEvents,
      config: Cypress.PluginConfigOptions,
    ): Cypress.PluginConfigOptions | undefined => plune(on, config);
    expect(typeof setup).toBe('function');
  });
});
