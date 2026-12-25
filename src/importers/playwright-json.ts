/**
 * Playwright's own JSON report → results.
 *
 * The reporter in `@plune-ai/playwright` is the better route for a Playwright suite: it reports as
 * the run happens and needs no second step. This is for the case where installing a reporter into
 * someone's config is not on the table — a report handed over by another team, a `merge-reports`
 * artefact from CI, a suite whose config nobody wants to touch.
 *
 * Which is exactly why the identity here must match the reporter's byte for byte. The same test
 * imported once and reported once has to be ONE test in Plune; deriving the keys differently on
 * this path would quietly double every case. `playwright-id` and the `#`-joined `path-title` below
 * are the same two the adapter builds, from the same fields.
 */

import { existsSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import {
  errorContextFields,
  failureOf,
  filesOf,
  isTextType,
  printable,
  repoRootOf,
  stepTitlesOf,
  webLink,
} from '../reporter-core/failure-detail.js';
import { resultKey } from '../reporter-core/result-key.js';
import type { DeclaredStep, FailedAttempt, KeyRef, PendingResult, ResultStatus } from '../reporter-core/types.js';
import { reportFolders, resolveAttachment, type MissingAttachment, type NotFoundWhy } from './attachments.js';
import { traceUrlOf } from './trace-url.js';

const SOURCE = 'playwright';

/** `@P<id>` anywhere in a title — the same token the adapter reads, and the same non-stripping. */
const TOKEN = /@P([A-Za-z0-9_-]+)/;

/** The statuses of an attempt that has no failure detail. */
const NOT_FAILED = new Set(['passed', 'skipped']);

/** As much of Playwright's report as this reads. Everything optional: it is another tool's file. */
interface JsonResult {
  status?: string;
  duration?: number;
  retry?: number;
  startTime?: string;
  workerIndex?: number;
  /**
   * `formatError` of each error: the message, the code frame and the stack's `at` lines in one text,
   * and where it was thrown. No `stack` of its own — the frames are in the message.
   */
  errors?: { message?: string; value?: string; location?: { file?: string; line?: number; column?: number } }[];
  /** The declared steps only — the report filters hooks, fixtures and actions out at every level. */
  steps?: JsonStep[];
  /** `body` is base64, as Playwright's JSON reporter writes the bytes of an attachment that has no file. */
  attachments?: { name?: string; contentType?: string; path?: string; body?: unknown }[];
  /** This attempt's annotations, those pushed while it ran among them; absent from reports older than Playwright 1.52. */
  annotations?: { type?: string; description?: unknown }[];
}
interface JsonStep {
  title?: string;
  error?: unknown;
  steps?: JsonStep[];
}
interface JsonTest {
  id?: string;
  expectedStatus?: string;
  annotations?: { type?: string; description?: string }[];
  results?: JsonResult[];
}
interface JsonSpec {
  title?: string;
  file?: string;
  line?: number;
  column?: number;
  tests?: JsonTest[];
}
interface JsonSuite {
  title?: string;
  file?: string;
  specs?: JsonSpec[];
  suites?: JsonSuite[];
}
interface JsonReport {
  config?: {
    rootDir?: string;
    metadata?: { ci?: { buildHref?: string; commitHash?: string; branch?: string } };
    /** As configured: `[name, options]` pairs. */
    reporter?: unknown;
  };
  suites: JsonSuite[];
  /** Counted over the tests the report kept, so a failures-only report never has `expected` or `skipped`. */
  stats?: { expected?: number; skipped?: number };
  errors?: unknown[];
}

/**
 * A report written with `onlyFailures` (Playwright 1.65) keeps only the tests that failed,
 * were flaky or were interrupted. It is not the list of what ran, so it can never back a full-run claim. Said by
 * the config when the option is set there, and by the stats either way (`PLAYWRIGHT_JSON_ONLY_FAILURES` leaves
 * the config as it was): none expected and none skipped. A report of one red run reads the same and loses
 * nothing by it. An empty report says so only without errors — Playwright's «No tests found» is one.
 */
function isFailuresOnly(report: JsonReport, results: number): boolean {
  const reporters = Array.isArray(report.config?.reporter) ? (report.config.reporter as unknown[]) : [];
  const declared = reporters.some(
    (r) => Array.isArray(r) && r[0] === 'json' && (r[1] as { onlyFailures?: unknown } | undefined)?.onlyFailures === true,
  );
  const stats = report.stats;
  const counted = stats !== undefined && stats.expected === 0 && stats.skipped === 0;
  return (declared || counted) && (results > 0 || (report.errors ?? []).length === 0);
}

/** What every attempt of one report shares. */
interface ReportContext {
  /** Where the runner ran — spec files are relative to it. */
  rootDir?: string;
  /** Found only when `rootDir` is on this machine: a report from elsewhere names no place. */
  repoRoot?: string;
  buildHref?: string;
  /** Where a trace link the platform would refuse is said. */
  notes: string[];
}

/** A report we could not read. Same contract as the XML side: name the file, never «invalid input». */
export class JsonReportError extends Error {
  constructor(
    readonly file: string,
    detail: string,
  ) {
    super(`${printable(file)} — ${detail}`);
    this.name = 'JsonReportError';
  }
}

/** The case this test states outright: an annotation first, then the token in its title. */
function statedIdOf(test: JsonTest, title: string): string | undefined {
  const annotation = test.annotations?.find((a) => a.type === 'PluneId')?.description;
  if (annotation !== undefined && annotation !== '') return annotation;
  return TOKEN.exec(title)?.[1];
}

/** The attempt as the core reads it — the same shape the adapter builds from its events. */
function attemptOf(result: JsonResult, file: string, ctx: ReportContext): FailedAttempt {
  const steps = (list: JsonStep[] | undefined): DeclaredStep[] =>
    (list ?? []).map((s) => ({ title: s.title ?? '', failed: s.error !== undefined, steps: steps(s.steps) }));
  return {
    status: result.status ?? 'unknown',
    errors: (result.errors ?? []).map(({ message, value, location: at }) => ({
      text: message ?? value ?? '',
      ...(typeof at?.file === 'string' && typeof at.line === 'number'
        ? { location: { file: at.file, line: at.line, ...(typeof at.column === 'number' ? { column: at.column } : {}) } }
        : {}),
    })),
    steps: steps(result.steps),
    attachments: (result.attachments ?? []).map(({ name, contentType, path, body }) => ({
      name: name ?? '',
      ...(contentType !== undefined ? { contentType } : {}),
      ...(path !== undefined ? { path } : {}),
      // Decoded only where the platform would take it: a report of screenshots kept as
      // bodies is megabytes of base64 that nothing here will read.
      ...(typeof body === 'string' && isTextType(contentType) ? { body: Buffer.from(body, 'base64') } : {}),
    })),
    ...(ctx.buildHref !== undefined ? { buildHref: ctx.buildHref } : {}),
    // Spec files are posix and relative to the root dir; the core reads either slash.
    testFile: ctx.rootDir === undefined ? file : `${ctx.rootDir.replace(/[\\/]+$/, '')}/${file}`,
    ...(ctx.repoRoot !== undefined ? { repoRoot: ctx.repoRoot } : {}),
  };
}

function pendingFrom(
  spec: JsonSpec,
  test: JsonTest,
  result: JsonResult,
  file: string,
  titles: string[],
  ctx: ReportContext,
): PendingResult {
  const pathTitle = [file, ...titles].join('#');
  // Without an id there is nothing stable to mint a result key from, so the readable path stands in
  // — it is what the platform would have matched on anyway.
  const seed = test.id ?? pathTitle;
  const stated = statedIdOf(test, spec.title ?? '');
  // `PluneTrace`, named as `PluneId` is. The attempt's own annotations first (a retry has its own trace); a report
  // older than per-attempt annotations has only the test's.
  const traced = (result.annotations ?? test.annotations)?.find((a) => a.type === 'PluneTrace')?.description;
  const traceUrl = traceUrlOf(traced, titles.join(' › '), ctx.notes);
  const expected = test.expectedStatus;
  const attempt = attemptOf(result, file, ctx);
  const errorContext = errorContextFields(attempt);
  const failure = NOT_FAILED.has(attempt.status) ? undefined : failureOf(attempt);
  const files = filesOf(attempt);
  const stepTitles = stepTitlesOf(attempt);
  const keys: KeyRef[] = [
    ...(test.id !== undefined ? [{ kind: 'playwright-id' as const, value: test.id }] : []),
    { kind: 'path-title', value: pathTitle },
  ];

  const started = result.startTime !== undefined ? new Date(result.startTime) : undefined;
  const durationMs = typeof result.duration === 'number' && result.duration >= 0 ? result.duration : 0;
  const retry = typeof result.retry === 'number' && result.retry >= 0 ? result.retry : 0;

  return {
    resultKey: resultKey(seed, retry),
    ...(stated !== undefined ? { testCaseId: stated } : {}),
    keys,
    title: titles.join(' › '),
    specRef: spec.line !== undefined ? `${file}:${spec.line}` : file,
    // The test's own text is read from here for its case's code snapshot; a report from another machine names a file that is not here, and then there is none.
    ...(spec.line !== undefined ? { codeAt: { file: attempt.testFile, line: spec.line, ...(typeof spec.column === 'number' ? { column: spec.column } : {}) } } : {}),
    source: SOURCE,
    // Untouched, as everywhere: `timedOut` means what the project's map says it means, not what
    // this file decided.
    rawStatus: result.status ?? 'unknown',
    ...(expected === 'failed' || expected === 'skipped'
      ? { expectedStatus: expected as ResultStatus }
      : {}),
    ...(started !== undefined && !Number.isNaN(started.getTime())
      ? {
          execution: {
            startedAt: started.toISOString(),
            finishedAt: new Date(started.getTime() + durationMs).toISOString(),
            durationMs,
            retry,
            ...(result.workerIndex !== undefined ? { worker: String(result.workerIndex) } : {}),
          },
        }
      : {}),
    ...errorContext,
    ...(failure !== undefined ? { failure } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(traceUrl !== undefined ? { traceUrl } : {}),
    ...(stepTitles !== undefined ? { stepTitles } : {}),
  };
}

/**
 * Walk the suite tree.
 *
 * Depth 0 is the file — Playwright titles that suite with the path — and everything below it is a
 * `describe`. That is the same split `titlesOf`/`fileOf` make on the reporter side, which is what
 * keeps the two paths producing one identity.
 */
function walk(suite: JsonSuite, describes: string[], depth: number, ctx: ReportContext, out: PendingResult[]): void {
  const here = depth === 0 ? [] : [...describes, suite.title ?? ''];
  for (const spec of suite.specs ?? []) {
    const file = spec.file ?? suite.file ?? suite.title ?? '';
    const titles = [...here, spec.title ?? ''];
    for (const test of spec.tests ?? []) {
      // One result per attempt, exactly as the reporter sends them: a flaky test's retries are
      // three results, and collapsing them here would hide the thing that makes it flaky.
      for (const result of test.results ?? []) out.push(pendingFrom(spec, test, result, file, titles, ctx));
    }
  }
  for (const child of suite.suites ?? []) walk(child, here, depth + 1, ctx, out);
}

/**
 * Read a Playwright JSON report: its results, and the CI run that wrote it (`metadata.ci.buildHref`,
 * an http(s) address or nothing) for the run to open with — from the report, never from the machine
 * that imports it. Its `metadata.ci` goes up as written, for the commit and branch the
 * run opens with: the record is Playwright's, and `ciCommit` reads what it needs.
 */
export function readPlaywrightJson(
  source: string,
  file: string,
  notes: string[] = [],
): { results: PendingResult[]; ciUrl?: string; ci?: unknown; failuresOnly?: true } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    throw new JsonReportError(file, `not JSON — ${printable(err instanceof Error ? err.message : String(err))}`);
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as JsonSuite).suites)) {
    throw new JsonReportError(file, 'no "suites" array — is this a Playwright JSON report?');
  }

  const report = parsed as JsonReport;
  const { config, suites } = report;
  // `\\\\host\\share` is not looked at: that alone makes a Windows machine talk to the host (see `resolveAttachment`).
  const rootDir = typeof config?.rootDir === 'string' && !/^[\\/]{2}/.test(config.rootDir) ? config.rootDir : undefined;
  const buildHref = config?.metadata?.ci?.buildHref;
  // Looked up once per report. A root dir this machine does not have is another machine's run.
  const repoRoot = rootDir !== undefined && existsSync(rootDir) ? repoRootOf(rootDir) : undefined;
  const ctx: ReportContext = {
    notes,
    ...(rootDir !== undefined ? { rootDir } : {}),
    ...(repoRoot !== undefined ? { repoRoot } : {}),
    ...(typeof buildHref === 'string' ? { buildHref } : {}),
  };
  const out: PendingResult[] = [];
  for (const suite of suites) walk(suite, [], 0, ctx, out);
  const ciUrl = webLink(ctx.buildHref);
  const ci: unknown = config?.metadata?.ci;
  return {
    results: out,
    ...(ciUrl !== undefined ? { ciUrl } : {}),
    ...(ci !== undefined ? { ci } : {}),
    ...(isFailuresOnly(report, out.length) ? { failuresOnly: true as const } : {}),
  };
}

type Held = { file: string; folder: string } | { why: NotFoundWhy };

/** Where a path of the report leads, read once as the upload reads it: from the folder the import runs in. */
function heldBy(folders: readonly { real: string; lexical: string }[], ref: string, cwd: string): Held {
  if (/^[\\/]{2}/.test(ref) || ref.includes('\0')) return { why: 'outside' };
  let why: NotFoundWhy = 'outside';
  for (const { real, lexical } of folders) {
    const found = resolveAttachment(real, path.resolve(cwd, ref), lexical);
    if ('file' in found) return { file: found.file, folder: real };
    if (found.why !== 'outside') why = found.why;
  }
  return { why };
}

/** What Playwright writes itself. A project may keep it in a folder like `.playwright`. */
const PLAYWRIGHTS_OWN = /\.(png|jpe?g|webp|gif|webm|mp4|zip|md)$/i;

/**
 * A hidden file (`.env`, `.npmrc`), or one in a hidden folder (`.git/config`, `.aws/credentials`), is no attachment. By the name the
 * disk has: a link and a short name of Windows (`ENV~1`) read as another.
 */
function isHidden({ file, folder }: { file: string; folder: string }): boolean {
  const parts = path.relative(realpathSync.native(folder), realpathSync.native(file)).split(path.sep).filter((part) => part !== '..');
  const name = parts.pop() ?? '';
  return name.startsWith('.') || (parts.some((part) => part.startsWith('.')) && !PLAYWRIGHTS_OWN.test(name));
}

/**
 * The files the results name, held to the report's folder and the folder the import runs in: the report may be somebody else's, and a
 * path in it is not a leave to send any file of this machine. Playwright writes absolute paths, often beside the report's folder, so
 * that folder alone would lose real files. A file that is not there stays, as before: the upload counts it.
 */
export function holdFiles(results: PendingResult[], file: string, missing: MissingAttachment[], cwd: string = process.cwd()): PendingResult[] {
  const folders = [reportFolders(file), reportFolders(path.join(cwd, 'report'))];
  const root = repoRootOf(cwd);
  // A test may lie beside the folder the import runs in, but in its repository.
  const code = root === undefined ? folders : [...folders, reportFolders(path.join(root, 'report'))];
  return results.map((read) => {
    const { codeAt, ...rest } = read;
    const r: PendingResult = codeAt === undefined || !('file' in heldBy(code, codeAt.file, cwd)) ? rest : read;
    if (r.files === undefined) return r;
    const files = r.files.flatMap((f) => {
      if (f.path === undefined) return [f];
      const ref = f.path;
      const found = heldBy(folders, ref, cwd);
      if ('file' in found && !isHidden(found)) return [{ ...f, path: found.file }];
      if ('why' in found && found.why !== 'outside' && !path.basename(ref).startsWith('.')) return [f];
      missing.push({ title: r.title ?? '', path: ref, ...(r.resultKey !== undefined ? { resultKey: r.resultKey } : {}) });
      return [];
    });
    return { ...r, files };
  });
}

/**
 * Does this text look like a Playwright JSON report? Read by the detector, never by a parser. The whole
 * text, not a head of it: Playwright writes `config` first — argv, every project, each reporter's
 * options — and a real report put "suites" past its first 7 KB.
 */
export function looksLikePlaywrightJson(source: string): boolean {
  return /^\s*\{/.test(source) && source.includes('"suites"');
}
