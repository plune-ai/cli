import type { Runner, Suite, Test } from 'mocha';
import {
  ciCommit,
  readEnv,
  repoRootOf,
  startRun,
  type RunSession,
} from '@plune-ai/cli/reporter-core';
import { resultOf, SOURCE, type MochaTest, type Outcome, type Placed } from './results.js';

export { declarationOf, pathTitleOf, resultOf } from './results.js';
export type { MochaTest, Outcome } from './results.js';

/**
 * The Mocha reporter: `mocha --reporter @plune-ai/mocha`.
 *
 * Mocha builds the reporter with its runner and listens to nothing else
 * (https://mochajs.org/explainers/third-party-reporters/). The reporter opens the Plune run when the runner
 * starts, adds every test as Mocha says how it went — `pass`, `fail`, `pending` (an `it.skip`, a test without a
 * function, a `this.skip()`), and `retry` for an attempt that will be run again — sends what each spec file's
 * outermost `describe` gave when it ends, and closes the run in `done`, which Mocha awaits before it calls the
 * run's own callback. Everything about the platform — batching, lookup, uploads, the code snapshot and its
 * masking, what to do when it is down — is `@plune-ai/cli/reporter-core`, compiled into this package.
 *
 * Like the other adapters, it never fails the test run: every reporter failure is said once on stderr.
 */

export interface PluneMochaOptions {
  /** Platform base URL. Defaults to `PLUNE_API_URL`, then production. */
  apiUrl?: string;
  /** API token. Defaults to `PLUNE_TOKEN`, then whatever `plune login` saved. */
  token?: string;
  /** The key that makes several processes land in one run. Falls back to `PLUNE_RUN`. */
  externalKey?: string;
  /** Results per request. The platform's ceiling is 500. */
  batchSize?: number | string;
  /** Where unsent batches are written. Defaults to `.plune/pending-results.jsonl`. */
  fallbackPath?: string;
  /** The folder a key's path is relative to: where the case import ran with `--dir`. Defaults to the working directory. */
  rootDir?: string;
}

const say = (line: string): void => void process.stderr.write(`${line}\n`);

export class PluneReporter {
  private session: Promise<RunSession> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private complained = false;

  /** Mocha calls it with its runner and its own options; ours are `reporterOption` (`--reporter-option key=value`). */
  constructor(runner: Runner, mochaOptions: { reporterOption?: PluneMochaOptions; reporterOptions?: PluneMochaOptions } = {}) {
    const options = mochaOptions.reporterOption ?? mochaOptions.reporterOptions ?? {};
    const rootDir = options.rootDir ?? process.cwd();
    const at: Placed = { rootDir, sources: new Map() };
    const repoRoot = repoRootOf(rootDir);
    if (repoRoot !== undefined) at.repoRoot = repoRoot;
    // The constants come off the runner's own class (`Runner.constants`), so the bundle imports nothing from Mocha.
    const {
      EVENT_RUN_BEGIN,
      EVENT_SUITE_END,
      EVENT_TEST_PASS,
      EVENT_TEST_FAIL,
      EVENT_TEST_PENDING,
      EVENT_TEST_RETRY,
    } = (runner.constructor as typeof Runner).constants;

    const report = (test: Test, outcome: Outcome, error?: unknown): void => {
      let result;
      try {
        result = resultOf(test as unknown as MochaTest, outcome, error, at);
      } catch (err) {
        this.giveUp(err);
        return;
      }
      this.enqueue((run) => run.add(result));
    };

    runner.on(EVENT_RUN_BEGIN, () => {
      this.session ??= startRun({
        ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
        ...(options.token !== undefined ? { token: options.token } : {}),
        ...(options.externalKey !== undefined ? { externalKey: options.externalKey } : {}),
        ...(options.batchSize !== undefined ? { batchSize: Number(options.batchSize) } : {}),
        ...(options.fallbackPath !== undefined ? { fallbackPath: options.fallbackPath } : {}),
        meta: { runner: SOURCE, ...ciCommit() },
      });
      // Waits on the opening at once, so a refused start is said here, not left as an unhandled rejection.
      this.enqueue(async () => {});
    });
    runner.on(EVENT_TEST_PASS, (test: Test) => report(test, 'passed'));
    // A failing hook is reported with the hook, not a test: Mocha's own count of failures has it, a case does not.
    runner.on(EVENT_TEST_FAIL, (test: Test, err: unknown) => {
      if (test.type === 'test') report(test, 'failed', err);
    });
    runner.on(EVENT_TEST_PENDING, (test: Test) => report(test, 'skipped'));
    runner.on(EVENT_TEST_RETRY, (test: Test, err: unknown) => report(test, 'failed', err));
    // A spec file's outermost `describe` is done: send what it gave now, not at the end — what makes this live.
    runner.on(EVENT_SUITE_END, (suite: Suite) => {
      if (suite.parent?.root === true) this.enqueue((run) => run.flush());
    });
  }

  private giveUp(err: unknown): void {
    if (this.complained) return;
    this.complained = true;
    say(`plune: reporting stopped — ${err instanceof Error ? err.message : String(err)}`);
  }

  private enqueue(work: (run: RunSession) => Promise<void>): void {
    if (this.session === null) return;
    const session = this.session;
    this.chain = this.chain.then(async () => work(await session)).catch((err) => this.giveUp(err));
  }

  /** Mocha awaits this before the run's callback: the run closes here, after the last result. */
  done(failures: number, fn: (failures: number) => void): void {
    // A shared run (`PLUNE_SHARD`, `PLUNE_SHARED_RUN`) is not this process's to close.
    this.enqueue(async (run) => {
      if (readEnv().keepOpen) await run.leaveOpen();
      else await run.finish();
    });
    void this.chain.then(() => fn(failures));
  }
}

export default PluneReporter;
