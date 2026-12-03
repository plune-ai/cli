import {
  ciCommit,
  readEnv,
  repoRootOf,
  startRun,
  type RunSession,
} from '@plune-ai/cli/reporter-core';
import { resultsOf, SOURCE, type CypressEvents } from './results.js';

export type { CypressEvents, CypressSpec, CypressSpecResults, CypressTest } from './results.js';

/**
 * The Cypress half of the Plune reporter: a plugin for `setupNodeEvents`.
 *
 * It listens to two events of the Cypress Node process (https://docs.cypress.io/api/node-events/overview):
 * `after:spec`, which hands over one spec file's results as soon as the file is done, and `after:run`,
 * which Cypress awaits before the process exits. Everything about the platform — batching, lookup,
 * uploads, what to do when it is down — is `@plune-ai/cli/reporter-core`, compiled into this package.
 *
 * Like the Playwright adapter, it never fails the test run: every reporter failure is said once on
 * stderr and the run's own outcome stays Cypress's.
 */

export interface PluneCypressOptions {
  /** Platform base URL. Defaults to `PLUNE_API_URL`, then production. */
  apiUrl?: string;
  /** API token. Defaults to `PLUNE_TOKEN`, then whatever `plune login` saved. */
  token?: string;
  /** The key that makes several processes land in one run. Falls back to `PLUNE_RUN`. */
  externalKey?: string;
  /** Results per request. The platform's ceiling is 500. */
  batchSize?: number;
  /** Where unsent batches are written. Defaults to `.plune/pending-results.jsonl`. */
  fallbackPath?: string;
}

/**
 * Register the reporter in `setupNodeEvents`:
 *
 * ```js
 * setupNodeEvents(on, config) {
 *   plune(on, config);
 * }
 * ```
 */
export function plune<C extends { projectRoot?: string }>(
  on: CypressEvents,
  config?: C,
  options: PluneCypressOptions = {},
): C | undefined {
  let session: Promise<RunSession> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let complained = false;
  const repoRoot = config?.projectRoot === undefined ? undefined : repoRootOf(config.projectRoot);

  const giveUp = (err: unknown): void => {
    if (complained) return;
    complained = true;
    process.stderr.write(
      `plune: reporting stopped — ${err instanceof Error ? err.message : String(err)}\n`,
    );
  };

  // The run opens on the first result, as in the Playwright adapter: a run with nothing in it is not a run.
  // No list of expected tests goes with it — Cypress knows a spec's tests only once the spec has run.
  const open = (): Promise<RunSession> =>
    (session ??= startRun({
      ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
      ...(options.token !== undefined ? { token: options.token } : {}),
      ...(options.externalKey !== undefined ? { externalKey: options.externalKey } : {}),
      ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
      ...(options.fallbackPath !== undefined ? { fallbackPath: options.fallbackPath } : {}),
      meta: { runner: SOURCE, ...ciCommit() },
    }));

  on('after:spec', (spec, results) => {
    // `cypress open` gives no results (https://docs.cypress.io/api/node-events/after-spec-api).
    if (
      results === undefined ||
      results === null ||
      !Array.isArray(results.tests) ||
      results.tests.length === 0
    )
      return;
    chain = chain
      .then(async () => {
        const run = await open();
        for (const result of resultsOf(spec, results, repoRoot)) await run.add(result);
        // Sent now, not at the end: what makes this a live reporter rather than a report read later.
        await run.flush();
      })
      .catch(giveUp);
    return chain;
  });

  on('after:run', async () => {
    if (session === null) return;
    try {
      await chain;
      const run = await session;
      // A shard (`PLUNE_SHARD`) or a shared run must not close what other processes still report into.
      if (readEnv().keepOpen) await run.leaveOpen();
      else await run.finish();
    } catch (err) {
      giveUp(err);
    }
  });

  return config;
}
