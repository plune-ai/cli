/**
 * The platform's wire, mirrored in types — and only in types.
 *
 * There is deliberately no zod here. The platform owns the contract and clients
 * conform to it; a second copy of the schema on the client is a second place to drift, and it
 * would put a validation library into the dependency tree of every project that installs an
 * adapter. The platform validates and answers with a named reason (`validation failed — <field>:
 * <why>`), and that reason is what the reporter shows.
 *
 * What keeps these shapes honest is not a runtime check here but the platform's contract test
 * against the published package — the same mechanism `cli-sync-contract.test.ts` already
 * establishes for `plune sync`.
 */

/** Kinds of run the platform accepts. `mixed` is declared, never derived — "some of these were run
 * by a person" is a fact about the process, not something visible in the results. */
export type RunKind = 'automated' | 'manual' | 'mixed' | 'eval';

/** What a result finally means. The reporter never picks one of these — see `PendingResult`. */
export type ResultStatus = 'passed' | 'failed' | 'broken' | 'blocked' | 'skipped';

/**
 * The namespaces other tools already use for the same test.
 *
 * The ORDER is the platform's, and it matters there, not here: a lookup that names no kind
 * resolves in that sequence. A client that reproduced the ranking would be a second place to
 * forget it, so this list is only a vocabulary — the ranking stays server-side.
 */
export type ExternalKeyKind =
  | 'playwright-id'
  | 'path-title'
  | 'allure-history'
  | 'cairn-stable'
  | 'eval-id'
  | 'qase'
  | 'testrail';

/** One candidate identifier for a test. `kind` omitted means "resolve it however you rank them". */
export interface KeyRef {
  kind?: ExternalKeyKind;
  value: string;
}

/** Where the run came from. Every field optional because a shard genuinely may not know it. */
export interface RunMeta {
  sha?: string;
  branch?: string;
  ciUrl?: string;
  runner?: string;
}

/** How the run itself went, as the runner measured it. `retry` 0 is the first attempt. */
export interface Execution {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  retry: number;
  worker?: string;
}

/** A link, not a file: this carries what someone else already hosts. A file the runner kept is `files`. */
export interface Attachment {
  name: string;
  url: string;
  contentType?: string;
}

/**
 * A file the runner kept for an attempt: where it lies on this machine, or — for a text a test attached as
 * a `body`, which leaves no file — the bytes themselves. Playwright gives one of the two; were both here,
 * the bytes are what is sent.
 */
export interface ResultFile {
  name: string;
  contentType?: string;
  path?: string;
  /** Only a JSON or a plain text — the types the platform keeps as a text; see `filesOf`. */
  body?: Buffer;
}

/** One assertion's outcome, in the shape the platform already stores for its own runner. */
export interface AssertionRecord {
  type: string;
  passed: boolean;
  score?: number;
  reason?: string;
}

/**
 * One result, as an adapter hands it over — before it has a test case.
 *
 * `keys` rather than a `testCaseId` is the seam that keeps adapters thin AND leaves room for C2:
 * an adapter says "here is how this test identifies itself", and resolving that to a case is the
 * core's business. C2 adds rungs to the ladder by putting more candidates in this array; neither
 * this shape nor the adapters change.
 *
 * `rawStatus` rather than `status` is the other half of that discipline. The platform maps a
 * runner's word to a meaning per project (`timedOut` → `broken` by default, overridable), so a
 * team can change what a timeout means to them without waiting for a reporter release. A reporter
 * that decided the status would take that away and put two different answers on two surfaces.
 */
export interface PendingResult {
  resultKey: string;
  /**
   * The case this result IS, when the test says so outright — a `PluneId` annotation, or the
   * `@P<id>` token C2 also reads out of a title.
   *
   * Separate from `keys` because it is a different claim, and the platform draws the same line:
   * `plune-id` is deliberately absent from its external-key kinds, since it is the thing external
   * keys resolve TO. Present means no lookup is needed for this result at all.
   */
  testCaseId?: string;
  keys: KeyRef[];
  /** Which runner produced this — the key into the project's status map. */
  source: string;
  /** The runner's own word: `passed`, `failed`, `timedOut`, `interrupted`, `skipped`. */
  rawStatus: string;
  /** What the author expected — `test.fail()` and friends. Absent means a pass was expected. */
  expectedStatus?: ResultStatus;
  /**
   * What to call this test, and where it lives — read ONLY when nothing resolved it.
   *
   * A result that found its case needs neither: the case already has a title and a spec. These are
   * for the other path, where the reporter offers the test to the review queue and the queue needs a
   * name a person can judge and a spec a case can point at.
   *
   * Optional because an adapter that cannot say both simply does not participate. Deriving them from
   * a key's internal spelling was the alternative and it is worse: it makes the core parse a string
   * the adapter formatted, which is a contract nothing checks.
   */
  title?: string;
  specRef?: string;
  /**
   * Where the test is declared on this machine: its file (absolute, or from the working directory) and
   * the line of its `test()` call. Never sent as it is: the core reads the call's text from it and, for a
   * matched automated case, sends that as the case's code snapshot.
   */
  codeAt?: { file: string; line: number; column?: number };
  /**
   * Whether the code skips this test, as the runner itself knows it. Never sent with the result:
   * the core sends it beside the code snapshot `codeAt` gives. Absent means the runner cannot tell — never `none` by guess.
   */
  codeSkip?: CodeSkip;
  execution?: Execution;
  errorContext?: string;
  /** What failed and where, for a failed attempt; a pass carries none. Built by `failureOf`. */
  failure?: FailureDetail;
  params?: Record<string, unknown>;
  attachments?: Attachment[];
  assertions?: AssertionRecord[];
  /**
   * The files the runner kept for this attempt, passed or not — built by `filesOf`. Never part of a
   * batch: the paths are this machine's. Once the platform has accepted the result, the core uploads
   * the screenshots and the text files among them to it — never a body to the
   * fallback file either, which keeps a file by its path and leaves the bytes out.
   */
  files?: ResultFile[];
  /**
   * What the test is about, beside who it is (a tool of an MCP server): stored with the result, never part of its
   * identity. Absent rather than empty. A platform older than the field refuses the batch; the session then sends it
   * again without them (see `send`).
   */
  targets?: string[];
  /**
   * The link to this attempt's trace in the team's own observability (Langfuse, OTel): https, already checked by
   * `traceUrlProblem`. Absent rather than empty; a platform older than the field is handled as for `targets`.
   */
  traceUrl?: string;
  /**
   * What the browser reported during the attempt. Absent means not collected; an empty list means collected and
   * nothing found. A platform older than the field is handled as for `targets`.
   */
  findings?: ResultFindings;
  /**
   * The titles of the top-level `test.step` calls of a passed attempt, in order (`stepTitlesOf`). The platform proposes them as the text of
   * the test's case when they differ from its description. Absent rather than empty; a platform older than the field ignores it.
   */
  stepTitles?: string[];
}

/**
 * Whether the code skips a test, in the platform's shape (`TestCase.codeSkip`): the test itself, a group around it
 * (`group` is its title) or the whole file; `kind: 'none'` is known not to be skipped.
 */
export type CodeSkip =
  | { kind: 'none' }
  | { kind: 'unconditional' | 'conditional'; source: 'test' | 'file' }
  | { kind: 'unconditional' | 'conditional'; source: 'group'; group: string };

/** Where in the test a finding belongs: a declared step, by its position from 1 and its title. */
export interface FindingStep {
  index: number;
  title: string;
}

/** One thing the browser reported. The platform's objects are strict: no key beyond these. */
export type Finding =
  | { kind: 'console' | 'page_error'; text: string; step?: FindingStep }
  | {
      kind: 'request_failed' | 'request_slow';
      method: string;
      path: string;
      status?: number;
      durationMs?: number;
      step?: FindingStep;
    };

/** At most 20 findings, and how many more were seen and not sent. */
export interface ResultFindings {
  items: Finding[];
  omitted: number;
}

/**
 * What a failed attempt says about itself on the run page: every field
 * optional — a field the runner could not supply is absent, never guessed. Nothing here is cut: the
 * platform bounds the fields after its own cleaning, and a cut before that could halve a credential.
 */
export interface FailureDetail {
  /** The first non-empty line of the chosen error, without colour codes. */
  headline?: string;
  /** Declared steps (`test.step`), from the outermost to the one that failed. */
  steps?: string[];
  /** Where it failed, from the repository root, posix. */
  location?: { file: string; line: number; column?: number };
  /** The files the runner kept for the attempt, by name. The screenshots and text files among them are
   * uploaded to the result besides (`files`); the rest stay in the CI run. */
  artifacts?: { name: string; contentType?: string }[];
  /** The CI run that produced the report, http(s) only. */
  ciUrl?: string;
}

/** Where a runner says something happened: an absolute file, a line, maybe a column. */
export interface RunnerLocation {
  file: string;
  line: number;
  column?: number;
}

/** One error of an attempt, as the runner formats it for a report: the message, the code frame, the
 * stack's `    at` lines — the form Playwright's JSON report already holds for every error. */
export interface AttemptError {
  text: string;
  /** Where the runner says it was thrown. */
  location?: RunnerLocation;
}

/** A step the test declared (`test.step`), with the declared steps inside it — nothing else. */
export interface DeclaredStep {
  title: string;
  failed: boolean;
  steps: DeclaredStep[];
}

/**
 * One failed attempt, as both roads reduce their runner's data to it before anything is derived —
 * `plune run import` from the JSON report, the adapter from the reporter API. The same
 * shape in, so the same detail and the same text out.
 */
export interface FailedAttempt {
  /** The runner's word: `timedOut` picks which error the headline comes from. */
  status: string;
  /** Every error of the attempt, in order. */
  errors: AttemptError[];
  /** The declared steps, outermost first — as the JSON report keeps them. */
  steps: DeclaredStep[];
  /** What the runner kept; `path` is what makes one a file, and a `body` — the bytes of a test's own
   * attachment — is one to the platform only as a text. */
  attachments: { name: string; contentType?: string; path?: string; body?: Buffer }[];
  /** `metadata.ci.buildHref` of the run — the CI run that produced the report. */
  buildHref?: string;
  /** The test's own file, absolute. */
  testFile: string;
  /** The repository's root on this machine, when one was found above the runner's root dir. */
  repoRoot?: string;
}

/** What a run submission looks like once a key has resolved. Built by the core, never by a caller. */
export interface ResultSubmission extends Omit<
  PendingResult,
  'keys' | 'testCaseId' | 'files' | 'codeAt' | 'codeSkip'
> {
  testCaseId: string;
}

/**
 * A test this project runs and the platform has no case for.
 *
 * Deliberately NOT a proposed case. A proposal carries steps and an expected result, and a reporter
 * has neither — it sees a `TestResult`, never the test's source. This says the test exists and where
 * it lives, and stops; the platform refuses steps here by name rather than dropping them, so the
 * shape cannot quietly grow into the thing it was written to avoid.
 */
export interface DiscoveredTest {
  keys: KeyRef[];
  title: string;
  source: string;
  specRef: string;
  rawStatus?: string;
}

/**
 * What became of ONE offered test. Read per test, not off the status line: most of a repeated batch
 * is already known or already refused, and only `queued` is new work for a reviewer.
 *
 * `created` is the fifth, and the one a client must not treat as noise: the project trusts this
 * source, so the case was made without asking. Counting only `queued` would
 * report "0 offered for review" over two thousand new cases — the offer was answered, not ignored.
 */
export interface DiscoveryOutcome {
  key: KeyRef;
  outcome: 'queued' | 'duplicate' | 'refused' | 'known' | 'created';
  id?: string;
  /** The case a trusted source's discovery became. Only on `created`. */
  testCaseId?: string;
}

/** One entry of the "what this run intended to execute" list, from which the platform derives
 * `notRun`. Either side may be given; the core fills `externalKey` from the adapter's key list. */
export interface ExpectedEntry {
  testCaseId?: string;
  externalKey?: KeyRef;
}

/**
 * Why the platform would not take the tests offered to it (plune-ai/cli#71): its review queue is at its
 * ceiling, the project is at its case limit, or anything else — a throttle, an outage, a run that is not
 * there. What a person does next depends on which, and only the first two have advice of their own.
 */
export type UnofferedWhy = 'queue' | 'cases' | 'other';

/** The run as the platform answers with it. Only `id` is load-bearing for the client. */
export interface RunRecord {
  id: string;
  projectId?: string;
  schemaVersion?: number;
}

/**
 * What the platform froze into a run at `finish` and answers the event with: the verdict a
 * release gate is made on, never recomputed. `counts` is by the status each result is counted under — a
 * muted case's `failed` or `broken` is under `muted`, outside both — and an absent key is zero.
 */
export interface FrozenSummary {
  counts: Record<string, number>;
  /** The expected cases that never reported. */
  notRun: string[];
  total: number;
}

/** Per-element verdicts from a batch. `conflict` means two runners disagreed about one result —
 * the platform refuses to resolve that by overwriting, and neither do we. */
export interface SubmitCounts {
  accepted: number;
  duplicate: number;
  conflict: number;
  rejected: number;
}

/** What the session accumulated, for the one summary line a reporter prints. */
export interface RunStats extends SubmitCounts {
  /** Results whose keys matched no case — never sent, because inventing an id would write into
   * somebody else's history. Rung 6 of C2's ladder is what to do about them: see `offered`. */
  unresolved: number;
  /** Unresolved tests offered to the review queue under `PLUNE_CREATE=1`. Counted separately
   * from `unresolved` because they are the same tests seen twice, not a second population. */
  offered: number;
  /**
   * Offered tests the platform turned into cases outright, because the project trusts this source.
   *
   * Its own number rather than part of `offered`: these are the opposite of work to do. `offered`
   * means "somebody has to look at this"; `created` means "nobody has to, and here is what appeared
   * in your project". Folding them together would hide the larger of the two facts under a word
   * that asks for attention nobody owes.
   */
  created: number;
  /**
   * Unmatched tests that were NOT offered, because the queue would not take them.
   *
   * Separate from `offered` rather than a shortfall computed against `unresolved`: the reason a
   * test went unoffered is the caller's next action, and a subtraction cannot carry a reason. A
   * queue at capacity means "empty it and import again"; nothing else here means that.
   */
  unoffered: number;
  /**
   * Why they were not, said by the platform's own words and present only when `unoffered` is not zero:
   * that is what carries the reason the paragraph above says a subtraction cannot. The platform's line
   * about it is printed with the failure; this is what a command turns into the advice that fits.
   */
  unofferedWhy?: UnofferedWhy;
  /**
   * Results not delivered, written to the fallback file instead of the platform: a batch
   * refused for any reason — its size, the network, the token, a closed run — or a result whose keys
   * the platform could not be asked about. Apart from `rejected` and `unresolved`, which it did answer.
   */
  deferred: number;
  /** Of `deferred`, the results the platform refused because the run was already closed (a 409 on a batch). */
  closed?: number;
  /**
   * The screenshots of the accepted results: uploaded to their result; skipped
   * because the platform would refuse them or the file is not here; refused or unanswered on the way.
   * None of them costs a result — a result is reported whether its screenshots arrive or not.
   */
  screenshots: { uploaded: number; skipped: number; failed: number };
  /**
   * The same for the JSON and plain-text files of the accepted results: counted
   * apart from the screenshots because the two have limits of their own — 512 KiB and ten a result against
   * 2 MB and twenty — and a person reading "3 skipped" has to know which kind it was.
   */
  textFiles: { uploaded: number; skipped: number; failed: number };
  /**
   * Every other file (a trace, a video, a page): only a project's bucket takes them, so
   * without one they are counted as skipped. With one, the summary adds all three kinds up.
   */
  otherFiles: { uploaded: number; skipped: number; failed: number };
}

/** Everything the core needs to talk to a deployment. */
export interface ReporterConfig {
  /** Base URL. Falls back to `PLUNE_API_URL`, then production — the same resolution `sync` uses. */
  apiUrl?: string;
  /** Bearer token. Falls back to the store `plune login` writes. */
  token?: string;
  /** The key several shards share so they land in one run. Absent means a run of its own. */
  externalKey?: string;
  kind?: RunKind;
  meta?: RunMeta;
  /** What to call this run in a list. The first shard to declare one wins. */
  title?: string;
  /** Where it ran — staging, prod, a preview. What keeps two CI matrices from reading as one. */
  environment?: string;
  /** How the run is marked — smoke, nightly, a team. */
  labels?: string[];
  /**
   * The combination this job runs, group name → value label (`PLUNE_CONFIGURATION`):
   * sent as `configuration` on every results batch. Not the run's own `configuration` (what it expects).
   * Stated, it is all there is: the variable is not read, and `{}` sends none (what a replay passes for a line that recorded none).
   */
  configuration?: Record<string, string>;
  /** Results per request. The platform's ceiling is 500. */
  batchSize?: number;
  /** Files in flight at once (`PLUNE_UPLOAD_CONCURRENCY`, 1 to 32, default 16). */
  uploadConcurrency?: number;
  /** Retries of a request the platform or a bucket asked to wait for (`PLUNE_UPLOAD_RETRIES`, 0 to 20, default 6). */
  uploadRetries?: number;
  /** Where unsent batches go. Defaults beside the run file the CLI already writes. */
  fallbackPath?: string;
  /**
   * Offer tests that resolved to nothing to the platform's review queue (`PLUNE_CREATE=1`).
   *
   * Off by default, and that is the product decision rather than caution: a reporter that filled a
   * stranger's review queue on first run would teach the team to ignore the queue. Turning it on is
   * how somebody says "yes, tell me what we are running that you do not know about".
   */
  offerDiscovered?: boolean;
  /**
   * This run is the whole suite (`PLUNE_FULL_RUN=1`).
   *
   * Sent as `configuration.full` beside `expected`. When such a run finishes having reported
   * everything it expected, the platform moves the cases this source used to report and did not
   * this time to `detached` — a test that vanished from the code stops looking alive. Off by
   * default because nothing here can tell a suite that shrank from `-g smoke` or a single file:
   * only whoever typed the command knows, so the CI job that runs everything is the one to set it.
   */
  full?: boolean;
  /** Transport seam — the same one `sync.ts` uses so tests need no server. */
  fetchImpl?: typeof fetch;
  /** Where a line for the operator goes. Defaults to stderr. */
  log?: (line: string) => void;
}
