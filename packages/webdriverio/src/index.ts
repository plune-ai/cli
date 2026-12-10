import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as wdioReporter from '@wdio/reporter';
import type { RunnerStats, SuiteStats, TestStats } from '@wdio/reporter';
import {
  ciCommit,
  readEnv,
  repoRootOf,
  startRun,
  type PendingResult,
  type RunSession,
} from '@plune-ai/cli/reporter-core';
import { pathTitleOf, resultOf, SOURCE, type WdioTest } from './results.js';

export { pathTitleOf, screenshotsOf, specPath } from './results.js';

/**
 * The base class, read so both builds get it. The package is `"type": "module"`, so in `dist/index.cjs`
 * the bundler's interop sets `default` to the whole CommonJS module of `@wdio/reporter`, and the class
 * is one level down, on its `default`. In the ESM build `default` is the class itself.
 */
const WDIOReporter: typeof wdioReporter.default =
  (wdioReporter.default as unknown as { default?: typeof wdioReporter.default }).default ??
  wdioReporter.default;

/**
 * The WebdriverIO half of the Plune reporter: a reporter and a launcher service.
 *
 * WebdriverIO runs every spec file in a worker process of its own, and each worker gets its own reporter
 * instance (https://webdriver.io/docs/customreporter). So the reporter alone would open one run per worker.
 * The service runs once, in the launcher (https://webdriver.io/docs/customservices): `onPrepare` picks the
 * run key before any worker starts and puts it in the environment the workers inherit, every worker's
 * reporter joins that run, and `onComplete` closes it after the last worker exits
 * (https://webdriver.io/docs/configurationfile). Everything about the platform — batching, lookup,
 * uploads, what to do when it is down — is `@plune-ai/cli/reporter-core`, compiled into this package.
 *
 * Like the other adapters, it never fails the test run: every reporter failure is said once on stderr.
 */

export interface PluneWebdriverioOptions {
  /** Platform base URL. Defaults to `PLUNE_API_URL`, then production. */
  apiUrl?: string;
  /** API token. Defaults to `PLUNE_TOKEN`, then whatever `plune login` saved. */
  token?: string;
  /** The key that makes several processes land in one run. Falls back to `PLUNE_RUN`, then one made per `wdio run`. */
  externalKey?: string;
  /** Results per request. The platform's ceiling is 500. */
  batchSize?: number;
  /** Where unsent batches are written. Defaults to `.plune/pending-results.jsonl`. */
  fallbackPath?: string;
}

/**
 * Set by the service in the launcher, read by the reporter in a worker: "a launcher closes this run, so do not".
 * Internal — a person never sets it.
 */
export const LAUNCHER_VAR = 'PLUNE_WDIO_SERVICE';

/**
 * Set by the service in the launcher, read by the reporter in a worker: the folder where each worker says which
 * tests found no case (plune-ai/cli#477). The launcher closes the run, so it sends the names; the workers know them.
 * Internal - a person never sets it.
 */
export const UNMATCHED_DIR_VAR = 'PLUNE_WDIO_UNMATCHED_DIR';

/**
 * The names the launcher's close sends, from what each worker that opened a session said: `{ unmatched }` with
 * every name once, in the order of the workers' files, or `{}` when nothing true can be said. A worker that opened a
 * session and wrote nothing (it crashed, or its close failed) is not known: then names go if any worker gave some, and
 * an empty list - "every test had a case" - does not.
 */
export function workersUnmatched(said: ReadonlyArray<{ unmatched?: readonly string[] } | undefined>): { unmatched?: string[] } {
  const names = new Set<string>();
  let known = said.length > 0;
  for (const one of said) {
    if (one?.unmatched === undefined) known = false;
    else for (const name of one.unmatched) names.add(name);
  }
  if (names.size > 0) return { unmatched: [...names] };
  return known ? { unmatched: [] } : {};
}

/** What the workers wrote into the folder: one entry per worker that opened a session, `undefined` for one that did not finish. */
export function readWorkersUnmatched(dir: string): Array<{ unmatched?: string[] } | undefined> {
  let files: string[];
  try {
    files = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  return files
    .filter((f) => f.endsWith('.open'))
    .map((f) => {
      try {
        const said = JSON.parse(fs.readFileSync(path.join(dir, f.replace(/\.open$/, '.json')), 'utf8')) as unknown;
        const names = (said as { unmatched?: unknown } | null)?.unmatched;
        return Array.isArray(names) && names.every((n) => typeof n === 'string') ? { unmatched: names as string[] } : {};
      } catch {
        return undefined;
      }
    });
}

/** The line the core says when a process leaves a run open; in a worker the launcher closes it, so it is not true there. */
const STILL_OPEN = /^plune: run \S+ is still open — close it with/;

const meta = () => ({ runner: SOURCE, ...ciCommit() });

const configOf = (options: PluneWebdriverioOptions, log: (line: string) => void) => ({
  ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
  ...(options.token !== undefined ? { token: options.token } : {}),
  ...(options.externalKey !== undefined ? { externalKey: options.externalKey } : {}),
  ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
  ...(options.fallbackPath !== undefined ? { fallbackPath: options.fallbackPath } : {}),
  meta: meta(),
  log,
});

const say = (line: string): void => void process.stderr.write(`${line}\n`);

/**
 * The reporter, one instance per worker: `reporters: [[PluneReporter, options]]`.
 */
export class PluneReporter extends WDIOReporter {
  private readonly plune: PluneWebdriverioOptions;
  private session: Promise<RunSession> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private complained = false;
  /** Whether any result was handed over: flushing or closing a run nobody reported into would open it empty. */
  private reported = false;
  private rootDir = process.cwd();
  private repoRoot: string | undefined;
  /** Screenshots arrive as base64 in the command log; the core uploads files, so they are written here first. */
  private readonly shotsDir = path.join(os.tmpdir(), `plune-wdio-${process.pid}-${randomUUID().slice(0, 8)}`);
  /** Attempts sent per test, so a retried test's attempts get 0, 1, 2… whatever WebdriverIO counted. */
  private readonly attempts = new Map<string, number>();
  /** A skipped test can be reported by two events; it is one result. */
  private readonly sent = new WeakSet<object>();
  /** This worker's name in the launcher's folder of names (plune-ai/cli#477). */
  private readonly worker = `${process.pid}-${randomUUID().slice(0, 8)}`;

  constructor(options: PluneWebdriverioOptions & Record<string, unknown> = {}) {
    // As WebdriverIO's own guide does: the reporter writes to the terminal, not to a log file of its own.
    super(Object.assign(options, { stdout: true }));
    this.plune = options;
  }

  /** WebdriverIO waits for this before a worker exits (`reporterSyncTimeout`, 5 s by default). */
  override get isSynchronised(): boolean {
    return this.inFlight === 0;
  }

  private giveUp = (err: unknown): void => {
    if (this.complained) return;
    this.complained = true;
    say(`plune: reporting stopped — ${err instanceof Error ? err.message : String(err)}`);
  };

  private enqueue(work: (run: RunSession) => Promise<void>, open = true): void {
    if (!open && !this.reported) return;
    this.inFlight += 1;
    this.chain = this.chain
      .then(async () => {
        // The run opens on the first result: a worker with nothing to report opens nothing.
        const log = process.env[LAUNCHER_VAR] === '1' ? (line: string) => STILL_OPEN.test(line) || say(line) : say;
        if (this.session === null) {
          // Said before the session opens: a worker that dies after this left the launcher's list incomplete, and it must know.
          const dir = process.env[UNMATCHED_DIR_VAR];
          if (dir !== undefined) fs.writeFileSync(path.join(dir, `${this.worker}.open`), '');
          this.session = startRun(configOf(this.plune, log));
        }
        await work(await this.session);
      })
      .catch(this.giveUp)
      .finally(() => {
        this.inFlight -= 1;
      });
  }

  override onRunnerStart(runner: RunnerStats): void {
    this.rootDir = runner.config?.rootDir ?? process.cwd();
    this.repoRoot = repoRootOf(this.rootDir);
  }

  private report(test: TestStats, final: boolean): void {
    if (final) {
      if (this.sent.has(test)) return;
      this.sent.add(test);
    }
    const suites = this.currentSuites.slice(1).filter((s: SuiteStats) => s.title !== '');
    const file = suites[0]?.file ?? this.currentSuites[1]?.file ?? this.runnerStat?.specs[0] ?? '';
    const describes = suites.map((s) => s.title);
    const id = pathTitleOf(this.rootDir, file, describes, test.title);
    const retry = this.attempts.get(id) ?? 0;
    this.attempts.set(id, retry + 1);
    let result: PendingResult;
    try {
      result = resultOf(test as unknown as WdioTest, {
        file,
        describes,
        rootDir: this.rootDir,
        ...(this.repoRoot !== undefined ? { repoRoot: this.repoRoot } : {}),
        retry,
        shotsDir: this.shotsDir,
      });
    } catch (err) {
      this.giveUp(err);
      return;
    }
    this.reported = true;
    this.enqueue((run) => run.add(result));
  }

  override onTestRetry(test: TestStats): void {
    this.report(test, false);
  }

  override onTestEnd(test: TestStats): void {
    this.report(test, true);
  }

  override onTestSkip(test: TestStats): void {
    this.report(test, true);
  }

  override onTestPending(test: TestStats): void {
    this.report(test, true);
  }

  override onSuiteEnd(_suite: SuiteStats): void {
    // A spec file's outermost `describe` is done: send what it gave now, not at the end — what makes this live.
    if (this.currentSuites.length <= 1) this.enqueue((run) => run.flush(), false);
  }

  override onRunnerEnd(_runner: RunnerStats): void {
    this.enqueue(async (run) => {
      try {
        // Under the service the launcher closes the run; a shared run (`PLUNE_SHARD`, `PLUNE_SHARED_RUN`) is not this worker's to close.
        if (process.env[LAUNCHER_VAR] === '1' || readEnv().keepOpen) await run.leaveOpen();
        else await run.finish();
        const dir = process.env[UNMATCHED_DIR_VAR];
        if (dir !== undefined) fs.writeFileSync(path.join(dir, `${this.worker}.json`), JSON.stringify(run.unmatched()));
      } finally {
        fs.rmSync(this.shotsDir, { recursive: true, force: true });
      }
    }, false);
  }
}

/** What `onComplete` is handed about the workers; WebdriverIO's `Frameworks.Results`. */
interface WorkerResults {
  finished?: number;
  failed?: number;
}

/**
 * The launcher service: `services: [[PluneService, options]]`. It keeps every worker of one `wdio run` in
 * one Plune run and closes that run when the last worker has exited.
 */
export class PluneService {
  private readonly plune: PluneWebdriverioOptions;
  private key: string | undefined;
  private shard: string | undefined;
  private unmatchedDir: string | undefined;

  constructor(options: PluneWebdriverioOptions = {}) {
    this.plune = options;
  }

  onPrepare(): void {
    const env = readEnv();
    this.key = this.plune.externalKey ?? env.config.externalKey ?? `wdio-${randomUUID()}`;
    // The workers are forked after this hook with this process's environment: that is how they learn the key.
    process.env['PLUNE_RUN'] = this.key;
    process.env[LAUNCHER_VAR] = '1';
    this.unmatchedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-wdio-unmatched-'));
    process.env[UNMATCHED_DIR_VAR] = this.unmatchedDir;
    // A shard is this machine, not a worker: the launcher reports it done, once. A malformed value stays,
    // so every worker refuses it the way a Playwright or Cypress process does.
    if (env.shard !== undefined) {
      this.shard = process.env['PLUNE_SHARD'];
      delete process.env['PLUNE_SHARD'];
    }
  }

  async onComplete(_exitCode?: number, _config?: unknown, _caps?: unknown, results?: WorkerResults): Promise<void> {
    if (this.key === undefined) return;
    if (this.shard !== undefined) process.env['PLUNE_SHARD'] = this.shard;
    delete process.env[LAUNCHER_VAR];
    delete process.env[UNMATCHED_DIR_VAR];
    const dir = this.unmatchedDir;
    const said = dir === undefined ? [] : readWorkersUnmatched(dir);
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
    // No worker ran a spec: no worker opened a run, and closing one would create it empty.
    if ((results?.finished ?? 1) + (results?.failed ?? 0) === 0) return;
    try {
      // The launcher sent nothing itself, so its own tally (`0 accepted`) says nothing true; each worker said its own.
      const log = (line: string) => /^plune: 0 accepted$/.test(line) || say(line);
      const run = await startRun({ ...configOf(this.plune, log), externalKey: this.key });
      const names = workersUnmatched(said).unmatched;
      const opts = names === undefined ? {} : { unmatched: names };
      if (readEnv().keepOpen) await run.leaveOpen(opts);
      else await run.finish(undefined, opts);
    } catch (err) {
      // Never thrown: an error in `onComplete` fails the whole test run.
      say(`plune: could not close the run — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export default PluneReporter;
