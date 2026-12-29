// `plune run import <file>` — take a report another runner wrote and make it a run in Plune.
//
// This is the keyless route into the product. Generating checks is what needs an LLM provider key;
// accounting for checks that already ran needs nothing but the results, and until now the only way
// to hand them over was the Playwright reporter — which made a Playwright-shaped suite the price of
// entry for a tool whose whole subject is somebody else's tests (`plune-ai/cli#29`).
//
// Everything after parsing is the reporter core's, unchanged: the same run lifecycle, the same
// lookup, the same fallback file when the platform is down, the same review-queue offer for a test
// nobody has a case for. What this file adds is a parser and a summary.

import { startRun, type RunSession } from '../../reporter-core/session.js';
import { printable } from '../../reporter-core/failure-detail.js';
import { isFolder, readFolder, readReport, readReportFile, type ImportFormat, type MissingAttachment } from '../../importers/index.js';
import type { E2eUsage } from '../../importers/e2e-report.js';
import { NoTokenError, RunCommandError, handleRunFinish, type RunCommandDeps } from './run-lifecycle.js';
import { resolveApiUrl, dashboardUrl } from '../api-url.js';
import { loadToken } from '../credentials.js';
import { gateExit } from '../gate.js';
import { ciCommit, readEnv, IMPORT_TIMEOUT } from '../../reporter-core/env.js';
import type { FrozenSummary, PendingResult, UnofferedWhy } from '../../reporter-core/types.js';
import { healsOf, readReceipt } from './cairn-receipt.js';
import { askFailureQuestions, failureQuestions, readRepairReport, repairMeta, type AskOutcome } from './cairn-repair.js';

export interface ImportOptions extends RunCommandDeps {
  file: string;
  /** Omitted means: work it out from the file's contents. */
  format?: ImportFormat;
  /** The key several jobs share so their reports land in one run. */
  key?: string;
  /** `--min-score category=n`: the score a Lighthouse category needs to pass; 90 for one not named. */
  minScores?: Record<string, number>;
  /** `--name`: the run's title in the list, over `PLUNE_RUN_TITLE` and the default made from the folder. */
  name?: string;
  /** Offer tests that resolved to nothing to the review queue (the `PLUNE_CREATE=1` switch). */
  create?: boolean;
  /** `--upload-concurrency`: files in flight at once, over `PLUNE_UPLOAD_CONCURRENCY`. */
  uploadConcurrency?: number;
  /** `--fail-on-failures`: judge the run by the summary the platform froze when this import finished it. */
  failOnFailures?: boolean;
  /** `--timeout`: seconds for the whole import, over `PLUNE_IMPORT_TIMEOUT`; 0 is no limit. */
  timeoutSec?: number;
  /** Test seam: how long the `terminate` sent after a timeout is waited for (ms, default 15 000). */
  terminateWaitMs?: number;
  /** `--repair`: Cairn's `repair.json` of this suite: its budget goes to `meta.repair`, its causes become questions. */
  repair?: string;
  /** `--receipt`: Cairn's `receipt.json` or `report.json`: its counts go to `meta.receipt`, a report's model cost to `meta.usage`. */
  receipt?: string;
}

/** The import ran out of time. Exit 1 like any platform that did not answer. */
export class ImportTimeoutError extends RunCommandError {}

export interface ImportResult {
  runId: string | null;
  format: ImportFormat;
  /** Results read out of the file — not results accepted, which is the platform's count. */
  parsed: number;
  accepted: number;
  duplicate: number;
  conflict: number;
  rejected: number;
  unresolved: number;
  offered: number;
  /** Offered tests the platform made cases of outright, because the project trusts this source. */
  created: number;
  /** Unmatched tests the platform would not take — the work a second import still has to do. */
  unoffered: number;
  /** Why, when there are any: the review queue is full, the project is at its case limit, or another reason. */
  unofferedWhy?: UnofferedWhy;
  deferred: number;
  /** The screenshots the report's files hold, as they went to the accepted results. */
  screenshots: { uploaded: number; skipped: number; failed: number };
  /** Its JSON and plain-text files, kept by path or as a body, counted the same way and apart. */
  textFiles: { uploaded: number; skipped: number; failed: number };
  /** Tests the report gives no location for, so the queue could never show a reviewer where to look. */
  unlocatable: number;
  /**
   * The files the report announced and this machine could not give: absent, not a file,
   * or outside the report's folder. The one place the list is kept — a «not there at import» state on the
   * platform, once it has one, is sent from here.
   */
  missingAttachments: MissingAttachment[];
  /** Files that went to the project, of every kind — a screenshot, a text, a trace. */
  filesUploaded: number;
  /** Files found whose result the platform did not store (a duplicate, an unmatched test, a refused batch): never offered to it. */
  filesNotSent: number;
  /** Whether the report announced any file at all, found or not: what decides if the summary has a line for them. */
  announced: boolean;
  /** Whether offering was asked for at all — the difference between «nothing was offered» and
   * «nothing was NEW to offer», which read the same in the summary until a real run said so. */
  offering: boolean;
  /** The exit code `--fail-on-failures` asks for; absent without the flag. */
  gate?: number;
  /** What `--repair` put in the review queue; absent without the flag. */
  repair?: AskOutcome;
}

/**
 * What a person reads when the deadline passed, after one try at closing the run this import opened.
 * One line, because it ends up as the annotation of a CI step. The run is only terminated by the process
 * that would have finished it: with PLUNE_SHARD / PLUNE_PROCEED / PLUNE_SHARED_RUN other jobs report into it.
 */
async function timeoutMessage(limit: number, runId: string | null, ours: boolean, options: ImportOptions): Promise<string> {
  const head = `plune: run import did not finish in ${limit} s (--timeout / PLUNE_IMPORT_TIMEOUT; 0 turns the limit off); the platform may have received part of the results`;
  if (runId === null) return `${head}; the run id is not known, so nothing was terminated - look for an open run with this key in Plune and terminate it there, then import again.`;
  if (!ours) return `${head}; run ${runId} is shared with other jobs and was left open - close it with "plune run finish ${runId}" once they are done, then import this report again.`;
  const wait = options.terminateWaitMs ?? 15_000;
  let timer: NodeJS.Timeout | undefined;
  const gaveUp = new Promise<'gaveup'>((resolve) => (timer = setTimeout(() => resolve('gaveup'), wait)));
  const quiet = (): void => undefined;
  const closed = handleRunFinish(runId, { ...options, write: quiet, terminate: true, reason: `import timed out after ${limit} s` }).then(
    () => true,
    () => false,
  );
  const done = (await Promise.race([closed, gaveUp]).finally(() => clearTimeout(timer))) === true;
  return done
    ? `${head}; run ${runId} was terminated - import the report again.`
    : `${head}; run ${runId} could not be terminated from here - run "plune run finish ${runId} --terminate" (the platform also closes a silent run after 30 minutes), then import again.`;
}

/** The answer for a report with nothing to send: no run, nothing counted. */
function emptyImport(format: ImportFormat): ImportResult {
  const none = { uploaded: 0, skipped: 0, failed: 0 };
  return {
    runId: null, format, parsed: 0, accepted: 0, duplicate: 0, conflict: 0, rejected: 0, unresolved: 0, offered: 0, created: 0,
    unoffered: 0, deferred: 0, screenshots: none, textFiles: { ...none }, unlocatable: 0, missingAttachments: [], filesUploaded: 0,
    filesNotSent: 0, announced: false, offering: false,
  };
}

/**
 * Read the file, drive a run, report what happened.
 *
 * The token is checked here rather than left to the session on purpose. A session with no token
 * writes everything to the fallback file and calls that a success — correct for a reporter, whose
 * job is to never break a test run, and wrong for a command a person just typed: they would get a
 * cheerful summary and nothing in Plune.
 */
/**
 * The report as the import reads it: a folder is an allure-results report or JUnit files; anything else is a file.
 * The one reader `run import`, `run import --check` and `cases link` share, so a test's key is built in one place.
 */
export function readImportReport(
  file: string,
  format?: ImportFormat,
  minScores?: Record<string, number>,
): { format: ImportFormat; results: PendingResult[]; missing: MissingAttachment[]; notes: string[]; ciUrl?: string; ci?: unknown; usage?: E2eUsage; failuresOnly?: true } {
  const options = minScores !== undefined ? { minScores } : {};
  if (isFolder(file)) return readFolder(file, format, options);
  let source: string;
  try {
    source = readReportFile(file);
  } catch {
    throw new RunCommandError(`Cannot read ${printable(file)}.`);
  }
  return readReport(source, file, format, options);
}

export async function handleRunImport(options: ImportOptions): Promise<ImportResult> {
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));

  const { format, results, missing, notes, ciUrl, ci, usage, failuresOnly } = readImportReport(options.file, options.format, options.minScores);
  // Read before anything is sent: a file that is not Cairn's repair report refuses the import, rather than asking wrong questions.
  const repair = options.repair === undefined ? undefined : readRepairReport(options.repair);
  const receipt = options.receipt === undefined ? undefined : readReceipt(options.receipt);
  const heals = repair === undefined || receipt === undefined ? undefined : healsOf(repair, receipt.statuses);
  // What the report itself says of its cost stands.
  const spent = usage ?? receipt?.usage;
  if (results.length === 0) {
    // A failures-only report of a green run is empty, and that is its answer, not a broken file.
    if (failuresOnly === true) {
      write(`plune: ${printable(options.file)} is a failures-only report and nothing failed — nothing to import.`);
      return emptyImport(format);
    }
    throw new RunCommandError(`No test cases in ${options.file} — it parsed, but there is nothing in it.`);
  }

  // Said now and whatever else happens: a file that is not here is the answer to «where is my screenshot?»,
  // and it is not for --verbose to give.
  // The title and the path are the report's words: the title as a JSON string and the path without control
  // characters, so a name with a new line in it cannot start a line of ours (a `::warning::` is a command to
  // GitHub Actions) and an escape code cannot reach a terminal.
  for (const m of missing) write(`plune: attachment not found — ${JSON.stringify(printable(m.title))}: ${printable(m.path)}`);
  for (const note of notes) write(note);

  // JUnit, Allure and e2e announce files that can be absent: a Playwright report's files have their counts in the session's own line.
  const announced = (format === 'junit' || format === 'allure' || format === 'e2e') && (missing.length > 0 || results.some((r) => (r.files?.length ?? 0) > 0));

  const env = readEnv();
  // The passing tests are not in a failures-only report, and a full run would detach them all.
  if (failuresOnly === true && env.config.full === true) {
    write('plune: a failures-only report is not the list of what ran — PLUNE_FULL_RUN is ignored for it, so no case is detached.');
  }
  const apiUrl = resolveApiUrl(options.apiUrl ?? env.config.apiUrl);
  const token = options.token ?? env.config.token ?? loadToken() ?? '';
  if (token === '') throw new NoTokenError();
  // `--key` reads as «every report with this key is one run», and the first import without the variable closes it.
  if (options.key !== undefined && !env.keepOpen) {
    write(
      `plune: this import closes the run with key ${JSON.stringify(printable(options.key))} when it is done. To add more reports to it, ` +
        'set PLUNE_SHARED_RUN=1 on every import but the last, or import a folder with all the XML files in one command.',
    );
  }

  let session: RunSession | undefined;
  const send = async (): Promise<FrozenSummary | undefined> => {
  session = await startRun(
    {
      apiUrl,
      token,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.key !== undefined ? { externalKey: options.key } : {}),
      ...(options.name !== undefined ? { title: options.name } : {}),
      ...(options.create === true ? { offerDiscovered: true } : {}),
      ...(failuresOnly === true ? { full: false } : {}),
      ...(options.uploadConcurrency !== undefined ? { uploadConcurrency: options.uploadConcurrency } : {}),
      kind: 'automated',
      // The CI run the report names, never this machine's: whoever imports may be another job.
      // The commit and branch likewise, where the report names a commit; a report that names none —
      // JUnit's never does — takes this job's own, which is where the tests ran when import follows
      // them in one job.
      meta: { runner: format, ...(ciUrl !== undefined ? { ciUrl } : {}), ...ciCommit(ci), ...(repair !== undefined ? { repair: repairMeta(repair) } : {}), ...(spent !== undefined ? { usage: spent } : {}),
        ...(receipt !== undefined ? { receipt: { ...receipt.meta, ...(heals !== undefined ? { heals } : {}) } } : {}),
      },
      log: write,
    },
    // The file is the complete list of what ran, so the platform can resolve every test in one
    // request and derive what never ran from the same list (AC-09/AC-10) — the lazy path would be
    // a lookup per result.
    results.map((r) => r.keys),
  );

  for (const result of results) await session.add(result);
  // Whether THIS process is the one that ends the run. `--key` says several reports belong to one
  // run; it does not say this is the last of them, and only the caller knows that — so the choice
  // stays with the same two variables the Playwright reporter honours, and the answer is the same
  // here as there. Closing regardless is what made `--key` a promise the import could not keep: the
  // first job finished the run and the second was answered 409, its results going to a fallback
  // file while the step stayed green.
  return env.keepOpen ? session.leaveOpen({ holdShardLines: true }) : session.finish();
  };

  // The whole exchange with the platform has one deadline. Each request already gives up after 300 s of
  // silence, but with retries and a hundred batches that adds up to hours, and CI is what ended it.
  const limit = options.timeoutSec ?? env.importTimeout ?? IMPORT_TIMEOUT.default;
  const sent = send();
  let frozen: FrozenSummary | undefined;
  if (limit === 0) frozen = await sent;
  else {
    sent.catch(() => undefined); // if the deadline wins, a late failure of the abandoned work has no one to tell
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), limit * 1000)));
    const first = await Promise.race([sent, late]).finally(() => clearTimeout(timer));
    if (first === 'late') {
      throw new ImportTimeoutError(await timeoutMessage(limit, session?.runId ?? null, !env.keepOpen, { ...options, apiUrl, token }));
    }
    frozen = first;
  }
  if (session === undefined) throw new RunCommandError('The import did not start.');

  const stats = session.stats;
  const result: ImportResult = {
    runId: session.runId,
    format,
    parsed: results.length,
    accepted: stats.accepted,
    duplicate: stats.duplicate,
    conflict: stats.conflict,
    rejected: stats.rejected,
    unresolved: stats.unresolved,
    offered: stats.offered,
    created: stats.created,
    unoffered: stats.unoffered,
    ...(stats.unofferedWhy !== undefined ? { unofferedWhy: stats.unofferedWhy } : {}),
    deferred: stats.deferred,
    screenshots: { ...stats.screenshots },
    textFiles: { ...stats.textFiles },
    missingAttachments: missing,
    filesUploaded: stats.screenshots.uploaded + stats.textFiles.uploaded + stats.otherFiles.uploaded,
    announced,
    filesNotSent: Math.max(
      0,
      results.reduce((n, r) => n + (r.files?.length ?? 0), 0) -
        [stats.screenshots, stats.textFiles, stats.otherFiles].reduce((n, c) => n + c.uploaded + c.skipped + c.failed, 0),
    ),
    unlocatable: results.filter((r) => r.specRef === undefined).length,
    offering: options.create === true,
  };
  if (repair !== undefined && session.runId !== null) {
    const { questions, notAsked } = failureQuestions(repair, results, session.resultIds, [token]);
    const asked = await askFailureQuestions(questions, { apiUrl, token, runId: session.runId, ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}) });
    result.repair = { ...asked, notAsked: [...notAsked, ...asked.notAsked] };
  }
  for (const line of describe(result, apiUrl)) write(line);
  // A closed run takes nothing more, and "plune run report" would be refused the same way: a green step here
  // is a report that silently never arrived.
  if ((stats.closed ?? 0) > 0) {
    throw new RunCommandError(
      `plune: run ${session.runId ?? '(unknown)'} is already closed, so ${stats.closed} result(s) of this report were not added to it ` +
        '(they are in the fallback file). An import closes its run unless PLUNE_SHARED_RUN=1 is set: import all reports in one ' +
        'command from a folder (plune run import <folder> --key <key>), or set PLUNE_SHARED_RUN=1 on every import but the last.',
    );
  }
  if (options.failOnFailures === true) {
    // A shard's run has nothing frozen yet: the verdict is the step's that finishes it.
    if (env.keepOpen && frozen === undefined) {
      write('plune: the run is left open for the jobs still reporting, so there is no verdict yet — gate on the step that finishes it.');
    }
    const gate = gateExit(frozen);
    write(gate.line);
    result.gate = gate.code;
  }
  // After everything else, so it is the last line of the job's log (cli#110).
  for (const line of session.shardLines) write(line);
  return result;
}

/**
 * What to do about the tests that could not be offered, by what refused them (cli#71).
 *
 * A case limit is not a queue: approving an entry makes a case, and the platform refuses that the same
 * way, so emptying the queue helps nothing — the way out is fewer cases or a higher limit, which is
 * what the platform's own answer says too. For anything else the platform's reason is the line the
 * session printed with the failure, and there is nothing to add to it that would not be a guess.
 */
const NEXT: Record<UnofferedWhy, string> = {
  queue:
    'the review queue is full. Approve or reject what is waiting, then import this report again to offer the rest.',
  cases:
    'the project is at its test case limit. Delete cases you no longer need, or ask an operator to raise the limit, then import this report again to offer the rest.',
  other: 'the reason is in the "could not offer" line above.',
};

/** Where a person goes to look at what just landed. */
function runUrl(apiUrl: string, id: string): string {
  const web = dashboardUrl(apiUrl);
  return web === undefined ? `${apiUrl}/v1/runs/${id}` : `${web}/runs/${id}`;
}

/**
 * The lines a person reads after the command returns.
 *
 * `unresolved` is named as a number to act on rather than as an error: a first import against a
 * fresh project resolves nothing at all, and that is the normal shape of the first day.
 */
function describe(result: ImportResult, apiUrl: string): string[] {
  const lines = [
    // `Read`, not `Imported`: the verb describes the FILE, which was read whatever happened next.
    // «Imported 555 result(s): 0 accepted, 0 already there, 0 unmatched» was a sentence whose two
    // halves disagreed, and readers stop at the verb — a run that reached nobody read as one that
    // worked.
    // `not delivered` always, zero included: a number that only appears when it is bad is one
    // nobody learns to look for. The `[0-9]+ unmatched` the workflows read stays whole.
    `Read ${result.parsed} result(s) from ${result.format === 'allure' || result.format === 'e2e' ? 'an' : 'a'} ${result.format} report: ` +
      `${result.accepted} accepted, ${result.duplicate} already there, ${result.unresolved} unmatched, ` +
      `${result.deferred} not delivered.`,
  ];
  // The `::warning::` for what was not delivered is the session's, said with its own summary above.
  if (result.conflict > 0 || result.rejected > 0) {
    lines.push(`${result.conflict} conflicted and ${result.rejected} were refused.`);
  }
  // The files have one line, the session's own summary above (screenshots, text, and with a bucket every
  // file): a second count here would say "to their results" of files that went to a bucket.
  if (result.deferred > 0) {
    lines.push(
      `${result.deferred} could not be sent and are in the fallback file — "plune run report" retries them.`,
    );
  }
  // Before the queue lines, and on its own: a trusted source answers the offer instead of queueing
  // it, so a run where everything was created would otherwise fall through to «nothing new to
  // offer — they are already in the review queue», which names a queue these tests never entered.
  if (result.created > 0) {
    lines.push(
      `${result.created} unknown test(s) became cases without review — this project trusts the ` +
        `source. Change that under Settings → Trusted sources.`,
    );
  }
  if (result.offered > 0) {
    // Said with the cause and the way out: "offered" alone read as a fact with no reason,
    // and a first import of an untrusted source shows its run at zero until somebody decides.
    const source = result.format === 'playwright-json' ? 'playwright' : result.format;
    lines.push(
      `${result.offered} unknown test(s) offered to the review queue. They wait there for a decision ` +
        `and do not count on the run until approved. To skip review for this source, add \`${source}\` ` +
        `under Settings → Trusted sources.`,
    );
    // Both queue lines below carry `created === 0`: with a trusted source the unmatched tests were
    // dealt with, and advice about a queue they never entered sends a reader to an empty screen.
  } else if (result.unresolved > 0 && result.created === 0 && !result.offering) {
    lines.push('Nothing was offered to the review queue — pass --create to propose the unmatched tests.');
  } else if (result.unresolved > 0 && result.created === 0 && result.unoffered === 0) {
    // Offering WAS asked for and nothing was queued, which means these tests are already in the
    // queue or were refused there. Telling someone to pass the flag they just passed reads as the
    // command not having heard them.
    lines.push('Nothing new to offer — the unmatched tests are already in the review queue.');
  }
  // Said last, and said whatever else happened above: this is the only line that describes work
  // still to do. A first import of a mature suite is bigger than the queue holds, so it stops
  // partway — and the number alone is not the message. Without the second sentence a person reads
  // "some did not fit", empties the queue, and never learns that the rest are waiting on a second
  // import they were never asked for. What that sentence says is what refused them: advice
  // about a queue, said over a project at its case limit, sent people to empty a queue that was not
  // the problem (cli#71).
  if (result.unoffered > 0) {
    lines.push(
      `${result.unoffered} more could not be offered — ${NEXT[result.unofferedWhy ?? 'other']}`,
    );
  }
  if (result.unlocatable > 0) {
    lines.push(
      `${result.unlocatable} test(s) carry no file or class in the report, so they cannot be offered ` +
        'for review — a reviewer would have nowhere to look.',
    );
  }
  // «Imported» here is about the files: the line says what became of what the report announced, found or not.
  if (result.announced) {
    lines.push(
      `Imported ${result.accepted} results · ${result.filesUploaded} files uploaded · ` +
        `${result.missingAttachments.length} files not found` +
        (result.filesNotSent > 0 ? ` · ${result.filesNotSent} files not sent (their result was not stored)` : ''),
    );
  }
  if (result.repair !== undefined) {
    const r = result.repair;
    lines.push(`Cairn repair: ${r.asked} failure question(s) asked, ${r.already} already waiting, ${r.refused.length} refused, ${r.notAsked.length} test(s) not asked about.`);
    for (const line of [...r.refused.map((x) => `refused ${x}`), ...r.notAsked.map((x) => `not asked: ${x}`)]) lines.push(`  ${printable(line)}`);
    if (result.runId !== null && r.asked + r.already > 0) {
      lines.push(`A person answers in Plune. To wait for the answers here: plune questions wait --run ${result.runId}`);
    }
  }
  if (result.runId !== null) lines.push(runUrl(apiUrl, result.runId));
  return lines;
}
