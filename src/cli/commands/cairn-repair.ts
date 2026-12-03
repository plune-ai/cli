// `plune run import <report> --repair <runs/<id>/repair.json>`: what Cairn's repair of a
// team's own Playwright suite concluded, carried into the run the report makes.
//
// Cairn re-runs the suite against the app's diff and writes `repair.json`: each red test's cause, the locator
// renames it proposes, the tests it holds in quarantine, and the model calls the repair spent. Here that becomes:
// - one `failure` question per red test with a known cause, on that test's failed result in this run;
// - one question for the whole run when Cairn found the suite down (`suiteFailure`), not one per test;
// - `meta.repair = { used, max, quarantined? }` on the run.
//
// The file is Cairn's published output, read by shape, never by importing Cairn (the same direction as `ingest`).

import * as fs from 'node:fs';
import { snapshotAt } from '../../reporter-core/code-snapshot.js';
import type { PendingResult } from '../../reporter-core/types.js';
import { RunCommandError } from './run-lifecycle.js';

/** The causes Cairn names a red test by; the same six words head Plune's list of failure categories. */
export const REPAIR_CAUSES = ['app-bug', 'selector', 'timing', 'data', 'environment', 'dependency'] as const;
type Cause = (typeof REPAIR_CAUSES)[number];

/** What a failure question may carry: its text, and the title of the bug it offers to file. */
const TEXT_MAX = 500;
const BUG_TITLE_MAX = 200;

export interface RepairReport {
  causes: { test: string; cause: string; signal?: string }[];
  verdicts: { test: string; diagnosis: string }[];
  renames: { test: string; file: string; line: number; from: string; to: string }[];
  suiteFailure?: { cause: string; reason: string };
  quarantined: string[];
  budget: { used: number; max: number };
  /** Cairn wrote the renames into the specs (`--apply-repair`): the file holds the fixed code already. */
  applied: boolean;
}

/** `meta.repair` of the run: the repair's model calls, used and allowed, and how many tests Cairn quarantined. */
export interface RepairMeta {
  used: number;
  max: number;
  quarantined?: number;
}

export type FailureAction = { kind: 'accept-fix'; code: string } | { kind: 'quarantine' } | { kind: 'file-bug'; title: string };

export interface FailureQuestion {
  template: 'failure';
  resultId: string;
  category: Cause;
  text: string;
  actions: FailureAction[];
}

const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const listOf = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)) : [];
const clip = (s: string, max: number): string => {
  const t = s.trim().replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * Read `repair.json`, or refuse it by name before anything is sent: a file that is not Cairn's repair report would
 * otherwise put wrong questions on real results. Entries of a list that lack their text are left out.
 */
export function readRepairReport(file: string): RepairReport {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new RunCommandError(`Cannot read ${file} as JSON — pass the repair.json Cairn wrote in its run folder.`);
  }
  const doc = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const budget = (doc['budget'] ?? {}) as Record<string, unknown>;
  if (!Array.isArray(doc['causes']) || !isCount(budget['used']) || !isCount(budget['max'])) {
    throw new RunCommandError(`${file} is not a Cairn repair report (no causes list or no budget { used, max }) — Cairn 0.16.0 or newer writes one.`);
  }
  const suite = doc['suiteFailure'] as Record<string, unknown> | undefined;
  return {
    causes: listOf(doc['causes']).flatMap((c) =>
      isText(c['test']) && isText(c['cause']) ? [{ test: c['test'], cause: c['cause'], ...(isText(c['signal']) ? { signal: c['signal'] } : {}) }] : [],
    ),
    verdicts: listOf(doc['verdicts']).flatMap((v) => (isText(v['test']) && isText(v['diagnosis']) ? [{ test: v['test'], diagnosis: v['diagnosis'] }] : [])),
    renames: listOf(doc['renames']).flatMap((r) =>
      isText(r['test']) && isText(r['file']) && isCount(r['line']) && isText(r['from']) && isText(r['to'])
        ? [{ test: r['test'], file: r['file'], line: r['line'], from: r['from'], to: r['to'] }]
        : [],
    ),
    ...(suite !== undefined && isText(suite['cause']) && isText(suite['reason']) ? { suiteFailure: { cause: suite['cause'], reason: suite['reason'] } } : {}),
    quarantined: Array.isArray(doc['quarantined']) ? doc['quarantined'].filter(isText) : [],
    budget: { used: budget['used'], max: budget['max'] },
    applied: doc['applied'] === true,
  };
}

export function repairMeta(report: RepairReport): RepairMeta {
  return { ...report.budget, ...(report.quarantined.length > 0 ? { quarantined: report.quarantined.length } : {}) };
}

const isCause = (c: string): c is Cause => (REPAIR_CAUSES as readonly string[]).includes(c);
/** Cairn names a test by its own title, with ` [project]` when the suite runs in several projects. */
const ownTitle = (test: string): string => test.replace(/ \[[^\]]+\]$/, '');
const FAILED = new Set(['failed', 'timedOut', 'interrupted']);

/**
 * The failed result of the test Cairn names: the last failed attempt of the one test whose own title (the last part of
 * the report's `describe › test` title) is that name. `undefined` when no such result was stored, or two tests share the
 * title — Cairn cannot tell those apart either.
 * ponytail: the ` [project]` suffix is dropped, so in a multi-project suite the last failed attempt of any project
 * stands for the test; read the project from the report if a question ever lands on the wrong one.
 */
function failedResultOf(test: string, results: readonly PendingResult[], ids: ReadonlyMap<string, string>): { id: string; result: PendingResult } | undefined {
  const title = ownTitle(test);
  const named = results.filter((r) => r.title !== undefined && (r.title === test || r.title.split(' › ').at(-1) === title));
  if (new Set(named.map((r) => r.keys.find((k) => k.kind === 'path-title')?.value ?? r.title)).size > 1) return undefined;
  const failed = named.filter((r) => FAILED.has(r.rawStatus) && ids.has(r.resultKey));
  const last = failed.at(-1);
  return last === undefined ? undefined : { id: ids.get(last.resultKey)!, result: last };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The test's code with Cairn's renames applied, as Cairn applies them: a quoted literal that is the old text (or its
 * `#id` / `.class` selector) on the line it names. `undefined` when the code cannot be read on this machine or no
 * rename lands in it. Once Cairn wrote the renames (`--apply-repair`), the file already holds the fix, and it is sent.
 */
function fixedCode(result: PendingResult, renames: RepairReport['renames'], applied: boolean, files: Map<string, string | null>): string | undefined {
  const at = result.codeAt;
  if (at === undefined) return undefined;
  const code = snapshotAt(at, files);
  if (code === undefined || applied) return code;
  const file = at.file.replace(/\\/g, '/');
  const lines = code.split('\n');
  let touched = false;
  for (const r of renames) {
    if (file !== r.file && !file.endsWith(`/${r.file}`)) continue;
    const i = r.line - at.line;
    if (i < 0 || i >= lines.length) continue;
    lines[i] = lines[i]!.replace(new RegExp(`(['"\`])([#.]?)${escapeRe(r.from)}\\1`, 'g'), (m, q: string, sigil: string) => {
      if (r.to.includes(q)) return m;
      touched = true;
      return `${q}${sigil}${r.to}${q}`;
    });
  }
  return touched ? lines.join('\n') : undefined;
}

/**
 * The questions the report asks of this run's results, and the tests it names that got none.
 *
 * Each red test with a known cause: its diagnosis (else the cause and Playwright's signal) as the text; `accept-fix` with
 * the renamed code when Cairn proposed a rename for it; `quarantine` always; `file-bug` when the cause is the app. A suite
 * Cairn found down asks once: on the first red test's result, the suite's cause and reason, and only `file-bug` — no test
 * of a suite that did not run is to be fixed or quarantined for it.
 */
export function failureQuestions(
  report: RepairReport,
  results: readonly PendingResult[],
  ids: ReadonlyMap<string, string>,
): { questions: FailureQuestion[]; notAsked: string[] } {
  const notAsked: string[] = [];
  if (report.suiteFailure !== undefined) {
    const { cause, reason } = report.suiteFailure;
    const first = report.causes.map((c) => failedResultOf(c.test, results, ids)).find((r) => r !== undefined);
    if (!isCause(cause) || first === undefined) return { questions: [], notAsked: [`the suite failure (${cause}): ${!isCause(cause) ? 'a cause Plune does not know' : 'no failed result of its tests in this run'}`] };
    return { questions: [{ template: 'failure', resultId: first.id, category: cause, text: clip(reason, TEXT_MAX), actions: [{ kind: 'file-bug', title: clip(reason, BUG_TITLE_MAX) }] }], notAsked };
  }
  const files = new Map<string, string | null>();
  const questions: FailureQuestion[] = [];
  for (const c of report.causes) {
    if (!isCause(c.cause)) {
      notAsked.push(`${c.test}: ${c.cause === 'unknown' ? 'no known cause' : `a cause Plune does not know (${c.cause})`}`);
      continue;
    }
    const found = failedResultOf(c.test, results, ids);
    if (found === undefined) {
      notAsked.push(`${c.test}: no single failed result of this test in the run`);
      continue;
    }
    const diagnosis = report.verdicts.find((v) => v.test === c.test)?.diagnosis ?? `${c.cause}${c.signal !== undefined ? ` (${c.signal})` : ''}`;
    const renames = report.renames.filter((r) => r.test === c.test);
    const code = renames.length > 0 ? fixedCode(found.result, renames, report.applied, files) : undefined;
    questions.push({
      template: 'failure',
      resultId: found.id,
      category: c.cause,
      text: clip(diagnosis, TEXT_MAX),
      actions: [
        ...(code !== undefined ? [{ kind: 'accept-fix' as const, code }] : []),
        { kind: 'quarantine' as const },
        ...(c.cause === 'app-bug' ? [{ kind: 'file-bug' as const, title: clip(`${ownTitle(c.test)}: ${diagnosis}`, BUG_TITLE_MAX) }] : []),
      ],
    });
  }
  return { questions, notAsked };
}

export interface AskOutcome {
  asked: number;
  /** The result already had a question waiting (409 `already_asked`): a second send of the same report. */
  already: number;
  /** One line per question the platform refused, with its reason. */
  refused: string[];
}

/**
 * Put the questions in the review queue as an agent (`X-Plune-Session`, one session per run, so a repeat groups with
 * the first). `already_asked` counts as there; any other refusal is a line, never a failure of the import: the run
 * and its results are stored by now.
 */
export async function askFailureQuestions(
  questions: readonly FailureQuestion[],
  platform: { apiUrl: string; token: string; runId: string; fetchImpl?: typeof fetch },
): Promise<AskOutcome> {
  const doFetch = platform.fetchImpl ?? fetch;
  const out: AskOutcome = { asked: 0, already: 0, refused: [] };
  for (const q of questions) {
    let res: Response;
    try {
      res = await doFetch(`${platform.apiUrl}/v1/review-items/questions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${platform.token}`, 'x-plune-session': `cairn-repair-${platform.runId}` },
        body: JSON.stringify(q),
      });
    } catch {
      out.refused.push(`${q.resultId}: the platform could not be reached`);
      continue;
    }
    if (res.ok) {
      out.asked += 1;
      await res.body?.cancel();
      continue;
    }
    const body = (await res.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
    if (res.status === 409 && body.code === 'already_asked') out.already += 1;
    else out.refused.push(`${q.resultId}: ${res.status}${typeof body.error === 'string' ? ` — ${body.error}` : ''}`);
  }
  return out;
}
