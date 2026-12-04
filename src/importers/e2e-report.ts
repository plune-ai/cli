/**
 * The `report-1` JSON the `e2e` runner writes (`<output>/report.json`) → results.
 *
 * It keeps what JUnit loses: a timed-out or interrupted attempt by name, every attempt of a retried test,
 * the steps of each, and the files the runner kept. One result per attempt, as the Playwright import sends
 * them, so a flaky test arrives as its failed attempts and the one that passed.
 *
 * Read here, not copied: the format's schema (`schema/report-v1.schema.json` in the `e2e` package) is what this
 * follows. The format is young and changes often, so only `report-1` is read and any other version is refused
 * by name; the fixture is a live run of a pinned version.
 */

import * as path from 'node:path';
import {
  errorContextFields,
  failureOf,
  filesOf,
  printable,
  webLink,
} from '../reporter-core/failure-detail.js';
import { resultKey } from '../reporter-core/result-key.js';
import type { Attachment, FailedAttempt, PendingResult } from '../reporter-core/types.js';
import { reportFolders, resolveAttachment, type MissingAttachment } from './attachments.js';
import { JsonReportError } from './playwright-json.js';

const SOURCE = 'e2e';
const VERSION = 'report-1';

/**
 * The runner's attempt status as one of the platform's five words. Mapped here because a source the platform
 * has no defaults for passes these five through as they are (a project can still remap them under `e2e`), and
 * `timed-out` or `interrupted` would reach it as unmapped and both read as broken.
 */
const STATUS: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  // The test gave up, the product did not answer wrongly.
  'timed-out': 'broken',
  // The run was cut short: nothing was learned about this test.
  interrupted: 'blocked',
  skipped: 'skipped',
};

interface E2eError {
  code?: string;
  message?: string;
}
interface E2eArtifact {
  kind?: string;
  mediaType?: string;
  path?: string;
  url?: string;
}
interface E2eStep {
  api?: string;
  label?: string;
  status?: string;
}
interface E2eAttempt {
  index?: number;
  status?: string;
  startedAt?: string;
  durationMs?: number;
  steps?: E2eStep[];
  artifacts?: E2eArtifact[];
  error?: E2eError;
  secondaryErrors?: E2eError[];
  skip?: { cause?: string; reason?: string };
}
interface E2eResult {
  id?: string;
  titlePath?: string[];
  file?: string;
  source?: { line?: number };
  targetId?: string;
  selected?: boolean;
  status?: string;
  skip?: { cause?: string; reason?: string };
  attempts?: E2eAttempt[];
}
interface E2eRun {
  results?: E2eResult[];
  errors?: E2eError[];
  carried?: { results?: unknown[] };
  usage?: { modelTokens?: number; estimatedCostUsd?: number };
  vcs?: { commit?: string; branch?: string };
}

/** What the run's model calls cost, as `meta.usage` takes it (plune-ai/plune#3253). */
export interface E2eUsage {
  costUsd?: number;
  tokens?: number;
}

/** Does this text look like an e2e report? Its `schemaVersion` names the family, whatever the version. */
export function looksLikeE2eReport(source: string): boolean {
  return /^\s*\{/.test(source) && /"schemaVersion"\s*:\s*"report-\d+"/.test(source);
}

const errorText = (e: E2eError): string =>
  [e.code, e.message].filter((t) => t !== undefined && t !== '').join(': ');

/** Read an e2e report-1 file. `missing` gets the files it names that are not under `<report folder>/results`. */
export function readE2eReport(
  source: string,
  file: string,
  missing: MissingAttachment[] = [],
  notes: string[] = [],
): { results: PendingResult[]; ci?: unknown; usage?: E2eUsage } {
  let parsed: { schemaVersion?: unknown; run?: E2eRun };
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    throw new JsonReportError(
      file,
      `not JSON — ${printable(err instanceof Error ? err.message : String(err))}`,
    );
  }
  if (parsed?.schemaVersion !== VERSION || typeof parsed.run !== 'object' || parsed.run === null) {
    const said =
      typeof parsed?.schemaVersion === 'string'
        ? `"${printable(parsed.schemaVersion)}"`
        : 'no schemaVersion';
    throw new JsonReportError(
      file,
      `${said} — this import reads the e2e runner's ${VERSION} report only.`,
    );
  }
  const run = parsed.run;
  // The runner writes artifact paths relative to `<output>/results`, the folder beside report.json.
  const folders = reportFolders(file);
  const real = path.join(folders.real, 'results');
  const lexical = path.join(folders.lexical, 'results');

  const out: PendingResult[] = [];
  for (const result of run.results ?? []) {
    // A test a filter left out of this run (a `--last-failed` rerun lists them) did not run here.
    if (result.selected === false) continue;
    const titles = result.titlePath ?? [];
    const title = titles.join(' › ');
    const testFile = result.file ?? '';
    const value = [SOURCE, result.targetId ?? '', testFile, ...titles].join('#');
    const base = {
      keys: [{ kind: 'path-title' as const, value }],
      source: SOURCE,
      title,
      specRef:
        typeof result.source?.line === 'number' ? `${testFile}:${result.source.line}` : testFile,
    };
    const attempts = result.attempts ?? [];
    if (attempts.length === 0) {
      // Skipped before it started, or a serial group's member (its attempts are the group's): one result.
      const skip = result.skip;
      out.push({
        ...base,
        resultKey: resultKey(result.id ?? value, 0),
        rawStatus: STATUS[result.status ?? ''] ?? result.status ?? 'unknown',
        ...(skip !== undefined
          ? { errorContext: `skipped (${skip.cause ?? 'unknown'}): ${skip.reason ?? ''}` }
          : {}),
      });
      continue;
    }
    for (const attempt of attempts) {
      const retry = typeof attempt.index === 'number' && attempt.index >= 0 ? attempt.index : 0;
      const key = resultKey(result.id ?? value, retry);
      const links: Attachment[] = [];
      const kept: FailedAttempt['attachments'] = [];
      for (const a of attempt.artifacts ?? []) {
        if (a.path !== undefined) {
          const found = resolveAttachment(real, a.path, lexical);
          if ('file' in found) {
            kept.push({
              name: path.basename(found.file),
              path: found.file,
              ...(a.mediaType ? { contentType: a.mediaType } : {}),
            });
          } else missing.push({ title, path: a.path, resultKey: key });
        } else {
          const url = webLink(a.url);
          if (url !== undefined)
            links.push({
              name: a.kind ?? 'artifact',
              url,
              ...(a.mediaType ? { contentType: a.mediaType } : {}),
            });
        }
      }
      const failed: FailedAttempt = {
        status: attempt.status ?? 'unknown',
        errors: [attempt.error, ...(attempt.secondaryErrors ?? [])]
          .filter((e): e is E2eError => e !== undefined)
          .map((e) => ({ text: errorText(e) })),
        // The report's steps are flat; one that did not pass is the chain of the failure.
        steps: (attempt.steps ?? []).map((s) => ({
          title: [s.api, s.label].filter((t) => t !== undefined && t !== '').join(' '),
          failed: s.status !== undefined && s.status !== 'passed',
          steps: [],
        })),
        attachments: kept,
        testFile,
      };
      const rawStatus = STATUS[attempt.status ?? ''] ?? attempt.status ?? 'unknown';
      const started = attempt.startedAt !== undefined ? new Date(attempt.startedAt) : undefined;
      const durationMs =
        typeof attempt.durationMs === 'number' && attempt.durationMs >= 0 ? attempt.durationMs : 0;
      const failure =
        rawStatus === 'passed' || rawStatus === 'skipped' ? undefined : failureOf(failed);
      const files = filesOf(failed);
      const context = errorContextFields(failed);
      const skipped = attempt.skip ?? result.skip;
      out.push({
        ...base,
        resultKey: key,
        rawStatus,
        ...(started !== undefined && !Number.isNaN(started.getTime())
          ? {
              execution: {
                startedAt: started.toISOString(),
                finishedAt: new Date(started.getTime() + durationMs).toISOString(),
                durationMs,
                retry,
              },
            }
          : {}),
        ...(rawStatus === 'skipped' && skipped !== undefined && context.errorContext === undefined
          ? { errorContext: `skipped (${skipped.cause ?? 'unknown'}): ${skipped.reason ?? ''}` }
          : context),
        ...(failure !== undefined ? { failure } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(links.length > 0 ? { attachments: links } : {}),
      });
    }
  }

  // What the report holds and a result has no place for is said, not dropped silently.
  for (const e of run.errors ?? []) notes.push(`plune: e2e run error ${printable(errorText(e))}`);
  const carried = run.carried?.results?.length ?? 0;
  if (carried > 0) {
    notes.push(
      `plune: ${carried} ${carried === 1 ? 'test' : 'tests'} carried from an earlier e2e run ${carried === 1 ? 'is' : 'are'} not imported: ${carried === 1 ? 'it' : 'they'} did not run in this one.`,
    );
  }
  // The run's model cost goes to `meta.usage` (plune-ai/plune#3253). A value the platform would refuse is named and left out,
  // so it cannot fail the import; a platform older than the field drops the key and keeps the run.
  const cost: unknown = run.usage?.estimatedCostUsd;
  const tokens: unknown = run.usage?.modelTokens;
  const costOk = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0;
  const tokensOk = typeof tokens === 'number' && Number.isInteger(tokens) && tokens >= 0;
  const bad = [
    ...(cost !== undefined && !costOk
      ? [`usage.estimatedCostUsd ${printable(JSON.stringify(cost) ?? '')}`]
      : []),
    ...(tokens !== undefined && !tokensOk
      ? [`usage.modelTokens ${printable(JSON.stringify(tokens) ?? '')}`]
      : []),
  ];
  if (bad.length > 0) {
    notes.push(
      `plune: the e2e run states ${bad.join(' and ')}; a cost is a number of at least 0 and tokens a whole number, so ${bad.length === 1 ? 'it is not' : 'neither is'} sent.`,
    );
  }
  // A run with no model call (0 tokens, no cost) carries no usage, as before.
  const usage: E2eUsage | undefined =
    costOk || (tokensOk && tokens > 0)
      ? { ...(costOk ? { costUsd: cost } : {}), ...(tokensOk ? { tokens } : {}) }
      : undefined;
  const vcs = run.vcs;
  return {
    results: out,
    ...(usage !== undefined ? { usage } : {}),
    ...(typeof vcs?.commit === 'string'
      ? {
          ci: {
            commitHash: vcs.commit,
            ...(vcs.branch !== undefined ? { branch: vcs.branch } : {}),
          },
        }
      : {}),
  };
}
