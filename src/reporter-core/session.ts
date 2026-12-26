import { createHash, randomUUID } from 'node:crypto';
import { promises as disk } from 'node:fs';
import { basename, extname } from 'node:path';
import { TextDecoder } from 'node:util';
import { ifTokenRefused, resolveApiUrl } from '../cli/api-url.js';
import { loadToken } from '../cli/credentials.js';
import { createClient, type ClientOutcome, type PlatformClient } from './client.js';
import { defaultRunTitle, readEnv, UPLOAD_CONCURRENCY, UPLOAD_RETRIES } from './env.js';
import { isTextType, mediaTypeOf, printable, TEXT_TYPES } from './failure-detail.js';
import { BATCH_PIPELINES, BUCKET_CODES, DIRECT_BATCH_BYTES, FILES_BATCH_MAX, sha256Bytes, sha256File, type BatchVerdict } from './files-batch.js';
import { appendBatch, DEFAULT_FALLBACK_PATH, type DeferredResult } from './fallback.js';
import { credentialsIn, snapshotAt } from './code-snapshot.js';
import { landsInside } from '../cli/inside.js';
import type {
  CodeSkip,
  DiscoveredTest,
  DiscoveryOutcome,
  ExpectedEntry,
  FrozenSummary,
  KeyRef,
  PendingResult,
  ReporterConfig,
  ResultFile,
  ResultSubmission,
  RunStats,
  UnofferedWhy,
} from './types.js';

/** The platform's ceiling on one resolve request. */
const RESOLVE_CHUNK = 500;
/** The platform's ceiling on one results batch. */
const BATCH_MAX = 500;
/** The platform's ceiling on one batch of offered tests — the same number, stated separately
 * because it is a different endpoint's promise and they are free to diverge. */
const DISCOVER_MAX = 500;
const BATCH_DEFAULT = 500;
/** Lines on what looks like a secret in one text; the rest are a count. */
const SECRETS_NAMED_MAX = 20;
/** Code snapshots one run updates at most; the rest wait for the next run. */
const SNAPSHOT_UPDATES_MAX = 100;

/** A test's code snapshot, and its skip state when the runner knows it. */
interface Snapshot {
  text: string;
  skip?: CodeSkip;
}

/** The same skip state, field by field: the platform keeps it as jsonb, which gives its keys back in an order of its own. */
function sameSkip(a: CodeSkip, b: CodeSkip | undefined): boolean {
  const field = (skip: CodeSkip | undefined, key: string): unknown => (skip as Record<string, unknown> | undefined)?.[key];
  return ['kind', 'source', 'group'].every((key) => field(a, key) === field(b, key));
}
/** Result batches of one run in flight at once. */
const SEND_CONCURRENCY = 4;
/** What `configuration.expected` may hold before the contract refuses the whole start. */
const EXPECTED_MAX = 10_000;
/** The platform's ceiling on one external key's value, and on the title of a queue entry. */
const KEY_MAX = 1024;
const TITLE_MAX = 300;
/** The most names of tests with no case a close carries: the platform keeps this many of a run. */
const UNMATCHED_MAX = 500;
/** What a batch's answer counts — the part of `RunStats` a submission adds to. */
const COUNTED = ['accepted', 'duplicate', 'conflict', 'rejected'] as const;

/** One verdict of a batch, as the platform answers it. Only an `accepted` one carries the result's `id`. */
interface BatchItem {
  resultKey?: string;
  status?: string;
  id?: string;
  /** A `duplicate`'s: the result already stored under the key. */
  existingId?: string;
}

/** What a result's file is to the platform: a picture, a text — each with limits of its own — or any other file (a trace, a video), which only a bucket takes. */
export type Kind = 'screenshot' | 'text' | 'file';

/**
 * A file on its way: the result it goes to, its kind, the name and type it goes by, and where the bytes
 * are — on this machine at `path`, or in `body` where a test attached them from memory.
 */
export interface Upload {
  /** The result's id — or the review item's, with `owner: 'review-items'` (one file a request: the bulk routes take results only). */
  id: string;
  owner?: 'review-items';
  kind: Kind;
  name: string;
  type: string;
  path?: string;
  body?: Buffer;
  /** The `key` an ingest declared this file by on its review item; sent with the file's step 1 so the platform matches it. */
  key?: string;
}

/**
 * What the platform takes as a result's file, and how many. Checked before sending rather
 * than left to the platform's refusal: a refused file has already crossed the wire — up to 2 MB, twenty
 * times a result — to learn what was known here. Drift costs no result: at worst a screenshot the
 * platform would now take is skipped, or one it no longer takes is refused and counted.
 */
const SCREENSHOT_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const SCREENSHOT_BYTES = 2 * 1024 * 1024;
const SCREENSHOTS_PER_RESULT = 20;
/**
 * And a text: JSON or plain text, in UTF-8, without a NUL, up to 512 KiB and ten to a result — apart from
 * the twenty pictures (its 2026-09-29 review). The types are `TEXT_TYPES`, one list for both roads.
 */
const TEXT_BYTES = 512 * 1024;
const TEXTS_PER_RESULT = 10;
/** Throws on what UTF-8 does not spell: a lone byte, an overlong form, half a surrogate pair. */
const UTF8 = new TextDecoder('utf-8', { fatal: true });
/**
 * The type of a picture whose attachment names none — only the ones the platform takes. A text's is never
 * guessed: a `.json` whose attachment names no type is not sent.
 */
const TYPE_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
/** The attachments the reporter reads — which test case a test is, what its browser reported — and not files of the test. */
const READ_NOT_KEPT = new Set(['application/plune.metadata+json', 'application/plune.findings+json']);
/** The longest name the platform takes for a result's file — in UTF-16 units, as it measures. */
const NAME_MAX = 200;

/**
 * The name a person reads on the run page: the attachment's, not its file's. Playwright reports a file
 * attached by path as the copy it saved, `<name>-<sha1>.png`, and the hash tells nobody anything. Read
 * as the platform reads a name — the last segment, trimmed: a name can be a path of this machine,
 * `attach(file, { path: file })` — with the file's extension when the name has no image extension of its
 * own, and within the 200 characters the platform takes, the extension kept.
 */
function nameOf(file: ResultFile): string {
  const own = file.name.split(/[\\/]/).pop()?.trim() || (file.path === undefined ? '' : basename(file.path));
  const fileExt = file.path === undefined ? '' : extname(file.path);
  const ownExt = extname(own);
  // `Step 1. Checkout` has an "extension" by `extname`; only an image's, or the file's own, counts.
  const typed =
    ownExt !== '' &&
    (ownExt.toLowerCase() === fileExt.toLowerCase() || TYPE_BY_EXTENSION[ownExt.toLowerCase()] !== undefined);
  const ext = typed ? ownExt : fileExt;
  let stem = typed ? own.slice(0, -ownExt.length) : own;
  if (stem.length + ext.length > NAME_MAX) {
    stem = stem.slice(0, Math.max(0, NAME_MAX - ext.length));
    if (/[\uD800-\uDBFF]$/.test(stem)) stem = stem.slice(0, -1); // half a pair would throw in the URL
  }
  return `${stem}${ext}`;
}

/** Why a file stayed behind — said once per reason and kind, every one counted. */
const SKIPPED = {
  hidden: "its name starts with an underscore, which hides an attachment in Playwright's own reports too",
  type: 'Plune takes PNG, JPEG and WebP',
  limit: `a result holds at most ${SCREENSHOTS_PER_RESULT}`,
  missing: 'the file cannot be read on this machine',
  size: 'Plune takes a file of at most 2 MB',
  textLimit: `a result holds at most ${TEXTS_PER_RESULT} text files`,
  textSize: 'Plune takes a text file of at most 512 KiB',
  empty: 'the file is empty',
  binary: 'the file holds a NUL byte, and Plune takes UTF-8 text without one',
  encoding: 'Plune takes UTF-8 text only',
  noStorage: 'no storage bucket is connected to this project',
} as const;

/** Said once per run, when the first link comes back: the project has a bucket, and the files go straight to it. */
const BUCKET_FOUND =
  'plune: storage bucket found for this project — screenshots, text, trace and video go straight to it over short-lived links.';

/** What differs between the two kinds: how they are called, and their limits and the reasons for them. */
const KINDS = {
  screenshot: { label: 'screenshot', bytes: SCREENSHOT_BYTES, room: SCREENSHOTS_PER_RESULT, limit: 'limit', size: 'size' },
  text: { label: 'text file', bytes: TEXT_BYTES, room: TEXTS_PER_RESULT, limit: 'textLimit', size: 'textSize' },
  // Only the label is used: a file of this kind has no home in the database, so no ceiling of its own is known here.
  file: { label: 'file', bytes: 0, room: 0, limit: 'limit', size: 'size' },
} as const;

/** Which kind of upload an attachment is by its type. */
function kindOf(type: string): Kind {
  if (type.startsWith('image/')) return 'screenshot';
  return TEXT_TYPES.has(type) ? 'text' : 'file';
}

/** What a failed call says about itself, without a word of its text: the platform's code, or the status. */
const codeOf = (out: { status: number | null; code?: string }): string =>
  out.code ?? (out.status === null ? 'network' : `http_${out.status}`);

/** A link as `uploads` hands it out — or nothing, when the answer is not one. */
function linkOf(item: unknown): { id: string; url: string; headers: Record<string, string> } | undefined {
  const link = item as { id?: unknown; url?: unknown; headers?: unknown } | null | undefined;
  if (typeof link?.id !== 'string' || typeof link.url !== 'string') return undefined;
  const headers = typeof link.headers === 'object' && link.headers !== null ? (link.headers as Record<string, string>) : {};
  return { id: link.id, url: link.url, headers };
}

/**
 * The type a text goes under: what the attachment names, without its parameters, and a charset only when it
 * is UTF-8. The platform refuses any other charset — and the bytes are checked as UTF-8 before they go, so
 * a wrong label on right bytes costs nothing.
 */
function textTypeOf(contentType: string, type: string): string {
  const charset = /;\s*charset\s*=\s*"?([^\s";]+)"?/i.exec(contentType)?.[1];
  return charset?.toLowerCase() === 'utf-8' ? `${type}; charset=utf-8` : type;
}

/** Why the platform would refuse these bytes as a text — known here, so they need not cross the wire to learn it. */
function textRefusal(bytes: Buffer): keyof typeof SKIPPED | undefined {
  if (bytes.length > TEXT_BYTES) return 'textSize';
  if (bytes.length === 0) return 'empty';
  if (bytes.includes(0)) return 'binary';
  try {
    UTF8.decode(bytes);
  } catch {
    return 'encoding';
  }
  return undefined;
}

/** A result as a platform older than `targets` and `traceUrl` takes it. */
function withoutTargets<T extends DeferredResult>(result: T): T {
  if (result.targets === undefined && result.traceUrl === undefined) return result;
  const { targets: _targets, traceUrl: _traceUrl, ...rest } = result;
  return rest as T;
}

/** A result as a platform older than `findings` takes it. */
function withoutFindings<T extends DeferredResult>(result: T): T {
  if (result.findings === undefined) return result;
  const { findings: _findings, ...rest } = result;
  return rest as T;
}

/**
 * A result as the fallback file keeps it: its files by their paths, as it always has, and no body. JSON
 * writes a Buffer as one number for every byte, which a replay could not tell from the text it was — and
 * a text attached from memory is uploaded once its result is stored or not at all, like every file.
 */
function onDisk(deferred: DeferredResult): DeferredResult {
  // ponytail: a replayed line has no way to learn what the platform takes, so it carries no targets and no findings;
  // keep them once every platform a fallback file can reach accepts the fields.
  const result = withoutFindings(withoutTargets(deferred));
  if (!('files' in result) || result.files === undefined) return result;
  const { files, ...rest } = result;
  const kept = files.filter((f) => f.path !== undefined).map(({ body: _body, ...file }) => file);
  return kept.length === 0 ? rest : { ...rest, files: kept };
}

/** `3 screenshot(s) uploaded, 1 skipped, 1 failed to upload` — or nothing for a kind the run had none of. */
function tally(counts: RunStats['screenshots'], noun: string): string | undefined {
  if (counts.uploaded + counts.skipped + counts.failed === 0) return undefined;
  return (
    `${counts.uploaded} ${noun}(s) uploaded` +
    (counts.skipped > 0 ? `, ${counts.skipped} skipped` : '') +
    (counts.failed > 0 ? `, ${counts.failed} failed to upload` : '')
  );
}

/**
 * A foreign test name is not a key until it fits one.
 *
 * Names come from files this CLI did not write — a JUnit `classname#name`, a runner's title path —
 * and a runner will happily print a 16 384-character parameter into a title. C4 AC-12 leaves lengths
 * to the platform for the run's DESCRIPTION, where a refusal costs the description and nothing
 * else. A key is identity: refused, it takes the whole start with it, and in CI the fallback file
 * that "costs no results" is deleted with the job (1 861 results a run, every run, 12–14.09).
 *
 * So the key is bounded here, once, for every adapter: the head of the name plus a digest of the
 * whole — two long names still get two keys, and the same name gets the same key on every run.
 */
function boundKey(key: KeyRef): KeyRef {
  if (key.value.length <= KEY_MAX) return key;
  const digest = createHash('sha256').update(key.value).digest('hex').slice(0, 16);
  let head = key.value.slice(0, KEY_MAX - digest.length - 1);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1); // never half a surrogate pair
  return { ...key, value: `${head}#${digest}` };
}

/**
 * A key as the platform keeps it: its kind and its value together, because two kinds can hold one string — a Qase `7` and a
 * TestRail `7` are two cases (cli#156). Branded, so a bare `value` does not type-check as a key of a map that remembers keys.
 */
type KeyId = string & { readonly __keyId: true };
const keyId = (key: KeyRef): KeyId => `${key.kind ?? ''}\u0000${key.value}` as KeyId;

/**
 * Why the platform would not take an offer (cli#71). It names the ceiling it met in its own words and in
 * nothing else — both are a 429 from its quota check — so the words are what tells a full queue
 * from a project at its case limit. An answer that says neither, or says it with another status, is
 * something else: the line printed with the failure carries the platform's reason, whatever it was.
 */
function whyUnoffered(out: ClientOutcome<unknown>): UnofferedWhy {
  if (out.ok || out.status !== 429) return 'other';
  if (/review queue quota reached/i.test(out.detail)) return 'queue';
  if (/test case quota reached/i.test(out.detail)) return 'cases';
  return 'other';
}

/** A title is a label, not an identity — the head is enough for a reviewer to judge the entry. */
function boundTitle(title: string): string {
  return title.length <= TITLE_MAX ? title : `${title.slice(0, TITLE_MAX - 1)}…`;
}

/**
 * A run in progress.
 *
 * `runId: null` is not an error state to check for — it is a run that never reached the platform,
 * and everything below keeps working: results go to the fallback file, `finish` does nothing, and
 * the test run itself is untouched. A reporter that failed a build because a dashboard was down
 * would be worse than no reporter.
 */
export interface RunSession {
  readonly runId: string | null;
  readonly joined: boolean;
  readonly stats: Readonly<RunStats>;
  /** The platform's id of each result it stored or already held, by `resultKey` (`id` of an accepted one, `existingId` of a duplicate). */
  readonly resultIds: ReadonlyMap<string, string>;
  /** Hand over one result. Sends a batch as soon as enough have accumulated. */
  add(result: PendingResult): Promise<void>;
  /** Send whatever is buffered. Safe to call when nothing is. */
  flush(): Promise<void>;
  /**
   * Send what is left and close the run. Resolves to the summary the platform froze at `finish`, or
   * `undefined` when it answered with none: no run, a refused finish, a deployment older than the summary.
   */
  finish(reason?: string, opts?: { unmatched?: readonly string[] }): Promise<FrozenSummary | undefined>;
  /**
   * Send what is left and deliberately leave the run open - the shard case (AC-03). With `PLUNE_SHARD=k/N`
   * it reports "shard k of N is done" instead (cli#110) and resolves to the summary when that was the Nth.
   */
  leaveOpen(opts?: { holdShardLines?: boolean; unmatched?: readonly string[] }): Promise<FrozenSummary | undefined>;
  /**
   * What this process knows about the tests with no case, as the close would send it: `{ unmatched }`, or `{}` when it
   * does not know (plune-ai/cli#477). A process that closes a run for others (a WebdriverIO launcher) passes their
   * names to `finish` or `leaveOpen` as `unmatched`, and those are sent instead.
   */
  unmatched(): { unmatched?: string[] };
  /** The closing lines of a `PLUNE_SHARD` report (`run closed`, `shard k of N done`). Printed by `leaveOpen` unless it was told to hold them for a caller that has more to say first. */
  readonly shardLines: readonly string[];
}

/**
 * What one results call may weigh, as serialized JSON — under the 10 MiB the route admits,
 * with room for the envelope. The CLI's own transport limit, not a copy of
 * the platform's cap: the two can differ and nothing breaks.
 */
const BATCH_BYTES = 8 * 1024 * 1024;
const ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ results: [] }));

/** Consecutive batches of at most `BATCH_BYTES`; a result that weighs more on its own goes alone. */
function packed(results: readonly ResultSubmission[]): ResultSubmission[][] {
  const out: ResultSubmission[][] = [];
  let part: ResultSubmission[] = [];
  let bytes = ENVELOPE_BYTES;
  for (const result of results) {
    const size = Buffer.byteLength(JSON.stringify(result));
    if (part.length > 0 && bytes + 1 + size > BATCH_BYTES) {
      out.push(part);
      part = [];
      bytes = ENVELOPE_BYTES;
    }
    bytes += (part.length > 0 ? 1 : 0) + size; // the comma between two results
    part.push(result);
  }
  if (part.length > 0) out.push(part);
  return out;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** What the file machinery needs from whoever owns the files: a run's session, or an ingest's proposals and results. */
export interface FileSenderOptions {
  client: PlatformClient;
  log: (line: string) => void;
  /** Counted into, by kind. */
  stats: Pick<RunStats, 'screenshots' | 'textFiles' | 'otherFiles'>;
  uploadsAtOnce: number;
  uploadRetries: number;
  /** How a line about a file that did not go ends: what stands without it. */
  without?: string;
}

/**
 * The files of results (or of an ingest's proposals): asked about, PUT to a bucket and completed, or sent to the platform's own
 * route — in bulk where the platform has the bulk routes, a request or three per file where it does not. One machine for
 * every caller, so the rules about which file goes where are written once.
 */
export function fileSender(options: FileSenderOptions) {
  const { client, log, stats, uploadsAtOnce, uploadRetries } = options;
  const without = options.without ?? 'its result is reported without it';
  /** For the closing line about files: the retries the platform and the buckets asked for, and the time the uploads took. */
  let retried = 0;
  let uploadMs = 0;
  /** Requests made to the platform's file routes (not to buckets), retries not counted; and files it already had (`exists`). */
  let requests = 0;
  let existed = 0;
  /** A platform older than the bulk routes has none (404, no JSON): the files go one request each, as before. Decided by the answer, not by a version. */
  let batchMissing = false;
  /** Why files stayed behind, as far as it has been said — once per reason and kind; the summary counts them all. */
  const skipsSaid = new Set<string>();
  const countsOf = (kind: Kind) => (kind === 'text' ? stats.textFiles : kind === 'file' ? stats.otherFiles : stats.screenshots);
  /** Whether a link has come back: the project has a bucket. Set before the line is said, so two files say it once. */
  let bucketSeen = false;
  /** Files the platform said have nowhere to go; the rest of the skipped have reasons of their own. */
  let noStorage = 0;
  /** An older platform has no `uploads` route (404 and no JSON): a picture or a text goes the way 0.17 sent it. */
  let uploadsMissing = false;
  /** The kinds whose first refusal of the platform's own routes has been said. */
  const failedSaid = new Set<Kind>();
  /** The codes of a bucket's trouble that have been said. */
  const codesSaid = new Set<string>();
  /** How many more files of a kind the route of the database takes for a result — by result and kind. */
  const rooms = new Map<string, number>();

  function skip(kind: Kind, name: string, why: keyof typeof SKIPPED): void {
    countsOf(kind).skipped += 1;
    if (why === 'noStorage') noStorage += 1;
    // A project without a bucket is told once for the run, whichever file it was: the reason is the same.
    const said = why === 'noStorage' ? why : `${kind}/${why}`;
    if (skipsSaid.has(said)) return;
    skipsSaid.add(said);
    if (why === 'noStorage') log(`plune: "${name}" not stored — ${SKIPPED[why]}.`);
    else log(`plune: ${KINDS[kind].label} "${name}" not uploaded — ${SKIPPED[why]}.`);
  }

  /** The files of the file's owner: a result's, or a review item's. */
  const filesOf = (job: Upload): string => `/v1/${job.owner ?? 'results'}/${encodeURIComponent(job.id)}/files`;

  /**
   * Ask where one file goes: into the customer's bucket by a link, to the route that has
   * always taken a picture or a text, or nowhere. One file to a call: a refusal of one (a file over the
   * bucket's ceiling refuses the whole call) costs no other, and a renewed link is the same call again.
   */
  function ask(job: Upload, size: number) {
    requests += 1;
    return client.post<{ files?: unknown[] }>(`${filesOf(job)}/uploads`, {
      files: [{ name: job.name, contentType: job.type, size, ...(job.key !== undefined ? { key: job.key } : {}) }],
    }, uploadRetries);
  }

  /** The old warning, said once per kind, for a refusal of the platform's own routes. */
  function failed(job: Upload, why: string): void {
    countsOf(job.kind).failed += 1;
    if (!failedSaid.has(job.kind)) {
      failedSaid.add(job.kind);
      log(`plune: could not upload a ${KINDS[job.kind].label} (${why}) — ${without}.`);
    }
  }

  /** A bucket's trouble: counted for every file, said once for each code — the name and the code, nothing else. */
  function failedToBucket(job: Upload, code: string): void {
    countsOf(job.kind).failed += 1;
    if (codesSaid.has(code)) return;
    codesSaid.add(code);
    log(`plune: "${job.name}" not uploaded to your bucket (${code}) — ${without}.`);
  }

  /** Why the platform's own routes would not have this file, when it is known here — better than "no bucket". */
  function refusedHere(job: Upload, size: number): keyof typeof SKIPPED | undefined {
    if (job.kind === 'screenshot') {
      if (!SCREENSHOT_TYPES.has(job.type)) return 'type';
      if (size > SCREENSHOT_BYTES) return 'size';
    }
    if (job.kind === 'text' && size > TEXT_BYTES) return 'textSize';
    return undefined;
  }

  /** The way it always was: the bytes as the body of the route of the result, after the checks only that route needs. */
  async function uploadDirect(job: Upload, size: number): Promise<void> {
    const { kind } = job;
    if (kind === 'file') return skip(kind, job.name, 'noStorage');
    const { bytes: ceiling, size: tooBig } = KINDS[kind];
    if (size > ceiling) return skip(kind, job.name, tooBig);
    let bytes: Buffer;
    if (job.body !== undefined) bytes = job.body;
    else {
      try {
        bytes = await disk.readFile(job.path as string);
      } catch {
        return skip(kind, job.name, 'missing');
      }
    }
    const refusal = kind === 'text' ? textRefusal(bytes) : undefined;
    if (refusal !== undefined) return skip(kind, job.name, refusal);
    requests += 1;
    const out = await client.upload(
      `${filesOf(job)}?name=${encodeURIComponent(job.name)}`,
      bytes,
      job.type,
    );
    if (out.ok) countsOf(kind).uploaded += 1;
    // Said once: a closed run or a lost network refuses every file after the first the same way.
    else failed(job, out.detail || out.kind);
  }

  /** The three steps of the bucket upload: the link is the platform's, the PUT the bucket's, and `complete` is the platform asking the bucket. */
  async function uploadToBucket(job: Upload, size: number, first: { id: string; url: string; headers: Record<string, string> }): Promise<void> {
    const source = job.body !== undefined ? { body: job.body } : { path: job.path as string, size };
    let link = first;
    for (let renewed = false; ; ) {
      const put = await client.put(link.url, link.headers, source);
      if (put.ok) break;
      // The link has expired: one new one for this file, then it is a warning (a file that is refused twice is not slow).
      if (put.status !== 403 || renewed) return failedToBucket(job, put.code);
      renewed = true;
      const again = await ask(job, size);
      if (!again.ok) return failedToBucket(job, codeOf(again));
      const fresh = linkOf(again.body?.files?.[0]);
      if (fresh === undefined) return failedToBucket(job, 'bad_answer');
      link = fresh;
    }
    requests += 1;
    const done = await client.post(`/v1/files/${encodeURIComponent(link.id)}/complete`, {}, uploadRetries);
    if (!done.ok) return failedToBucket(job, codeOf(done));
    countsOf(job.kind).uploaded += 1;
  }

  /** At most `uploadsAtOnce` calls of the platform or of a bucket in flight, whoever's they are. */
  let free = uploadsAtOnce;
  const waiting: (() => void)[] = [];
  async function gated<T>(work: () => Promise<T>): Promise<T> {
    if (free === 0) await new Promise<void>((resolve) => waiting.push(resolve));
    else free -= 1;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next !== undefined) next();
      else free += 1;
    }
  }

  /**
   * Decide what one file does, under the name `nameOf` gave it — never the path, which names this machine, and
   * never a link. The decision takes the place the file holds in its result, so the files of one result are
   * decided in the order of their attachments; the work itself (a PUT, a direct upload) is handed back.
   */
  async function plan(job: Upload): Promise<(() => Promise<void>) | undefined> {
    const { kind } = job;
    let size: number;
    if (job.body !== undefined) size = job.body.length;
    else if (job.path === undefined) return void skip(kind, job.name, 'missing');
    else {
      try {
        size = (await disk.stat(job.path)).size;
      } catch {
        return void skip(kind, job.name, 'missing');
      }
    }
    if (size === 0) return void skip(kind, job.name, 'empty');
    // A place in the result goes to a picture or a text the database will take, in the order of the attachments.
    const direct = (): (() => Promise<void>) | undefined => {
      if (kind === 'file') return void skip(kind, job.name, 'noStorage');
      const roomKey = `${job.id}/${kind}`;
      const left = rooms.get(roomKey) ?? KINDS[kind].room;
      if (left === 0) return void skip(kind, job.name, KINDS[kind].limit);
      rooms.set(roomKey, left - 1);
      return () => uploadDirect(job, size);
    };
    if (uploadsMissing) return direct();
    const out = await gated(() => ask(job, size));
    if (!out.ok) {
      if (out.status === 404 && out.detail === '' && out.code === undefined) {
        uploadsMissing = true;
        return direct();
      }
      if (out.code !== undefined) failedToBucket(job, out.code);
      else failed(job, out.detail || out.kind);
      return undefined;
    }
    const item = out.body?.files?.[0] as { skipped?: unknown; direct?: unknown } | undefined;
    if (item?.skipped === 'no_storage') return void skip(kind, job.name, refusedHere(job, size) ?? 'noStorage');
    if (item?.direct === true) return direct();
    const link = linkOf(item);
    if (link === undefined) return void failed(job, 'bad_answer');
    if (!bucketSeen) {
      bucketSeen = true;
      log(BUCKET_FOUND);
    }
    return () => uploadToBucket(job, size, link);
  }

  /** The way it was before the bulk routes: a request or three per file. Used against a platform that has no bulk routes. */
  async function uploadEach(jobs: Upload[]): Promise<void> {
    // The files of one result are asked about one after the other, in the order of the attachments; the results
    // run side by side, and the calls they make share the places of `gated`.
    const byResult = new Map<string, Upload[]>();
    for (const job of jobs) byResult.set(job.id, [...(byResult.get(job.id) ?? []), job]);
    await Promise.all(
      [...byResult.values()].map(async (group) => {
        const work: Promise<void>[] = [];
        for (const job of group) {
          const act = await plan(job);
          if (act !== undefined) work.push(gated(act));
        }
        await Promise.all(work);
      }),
    );
  }

  /** The size of a file, or nothing (and a count) when there is nothing to send. */
  async function measure(job: Upload): Promise<number | undefined> {
    let size: number;
    if (job.body !== undefined) size = job.body.length;
    else if (job.path === undefined) return void skip(job.kind, job.name, 'missing');
    else {
      try {
        size = (await disk.stat(job.path)).size;
      } catch {
        return void skip(job.kind, job.name, 'missing');
      }
    }
    if (size === 0) return void skip(job.kind, job.name, 'empty');
    return size;
  }

  /** A platform that answers a bulk route with a bare 404 does not have it (a new one never does, even for a result that is not yours). */
  const routeMissing = (out: { ok: boolean; status?: number | null; detail?: string; code?: string }): boolean =>
    !out.ok && out.status === 404 && out.detail === '' && out.code === undefined;

  /** A place for a picture or a text in the result of the database, in the order of the attachments. */
  function takeRoom(job: Upload): boolean {
    if (job.kind === 'file') {
      skip(job.kind, job.name, 'noStorage');
      return false;
    }
    const roomKey = `${job.id}/${job.kind}`;
    const left = rooms.get(roomKey) ?? KINDS[job.kind].room;
    if (left === 0) {
      skip(job.kind, job.name, KINDS[job.kind].limit);
      return false;
    }
    rooms.set(roomKey, left - 1);
    return true;
  }

  /** What one refused item of a bulk answer means for its file. Nothing else in the batch is touched. */
  function refusedItem(job: Upload, size: number, item: BatchVerdict): void {
    const code = item.code ?? 'refused';
    if (code === 'duplicate') existed += 1; // the same file twice in one report: one copy is there
    else if (code === 'no_storage') skip(job.kind, job.name, refusedHere(job, size) ?? 'noStorage');
    else if (code === 'too_many_files') skip(job.kind, job.name, KINDS[job.kind].limit);
    else if (BUCKET_CODES.has(code)) failedToBucket(job, code);
    else failed(job, code);
  }

  /** Pause before retrying only the items a batch said may succeed if sent again; the platform's own `Retry-After` is honoured by the client. */
  const itemPause = (round: number): Promise<void> => new Promise((r) => setTimeout(r, Math.min(250 * 2 ** round, 4000)));

  /**
   * Up to 100 files per request: announce all with their SHA-256 (a file the platform has
   * already is `exists` and sends nothing), PUT the ones that got a link, complete them in one request, and send
   * the ones that have no bucket by `direct-batch`. Every item has its own verdict; one that fails costs the others nothing.
   */
  async function batchOf(jobs: Upload[]): Promise<void> {
    if (batchMissing) return uploadEach(jobs);
    const sized: { job: Upload; size: number; sha256: string }[] = [];
    for (const job of jobs) {
      const size = await measure(job);
      if (size === undefined) continue;
      try {
        sized.push({ job, size, sha256: job.body !== undefined ? sha256Bytes(job.body) : await sha256File(job.path as string) });
      } catch {
        skip(job.kind, job.name, 'missing');
      }
    }
    if (sized.length === 0) return;
    const announced = await gated(() => {
      requests += 1;
      return client.post<{ items?: BatchVerdict[] }>(
        '/v1/files/uploads-batch',
        { items: sized.map((s) => ({ resultId: s.job.id, name: s.job.name, contentType: s.job.type, size: s.size, sha256: s.sha256 })) },
        uploadRetries,
      );
    });
    if (routeMissing(announced)) {
      batchMissing = true;
      return uploadEach(sized.map((s) => s.job)); // the missing and the empty are counted already
    }
    const verdicts = announced.ok ? announced.body?.items : undefined;
    if (!announced.ok || !Array.isArray(verdicts) || verdicts.length !== sized.length) {
      for (const s of sized) {
        if (announced.ok) failed(s.job, 'bad_answer');
        else if (announced.code !== undefined) failedToBucket(s.job, announced.code);
        else failed(s.job, announced.detail || announced.kind);
      }
      return;
    }
    const puts: { s: (typeof sized)[number]; link: { id: string; url: string; headers: Record<string, string> } }[] = [];
    const directs: (typeof sized)[number][] = [];
    sized.forEach((s, i) => {
      const v = verdicts[i] ?? {};
      if (v.status === 'exists') existed += 1;
      else if (v.status === 'direct') {
        if (takeRoom(s.job)) directs.push(s);
      } else if (v.status === 'upload') {
        const link = linkOf(v);
        if (link === undefined) return failed(s.job, 'bad_answer');
        if (!bucketSeen) {
          bucketSeen = true;
          log(BUCKET_FOUND);
        }
        puts.push({ s, link });
      } else if (v.status === 'refused') refusedItem(s.job, s.size, v);
      else failed(s.job, 'bad_answer');
    });

    const toComplete: { job: Upload; id: string }[] = [];
    await Promise.all(
      puts.map(({ s, link: first }) =>
        gated(async () => {
          const source = s.job.body !== undefined ? { body: s.job.body } : { path: s.job.path as string, size: s.size };
          let link = first;
          for (let renewed = false; ; ) {
            const put = await client.put(link.url, link.headers, source);
            if (put.ok) break;
            // The link has expired: one new one for this file (the same hash gets the same row back), then it is a warning.
            if (put.status !== 403 || renewed) return failedToBucket(s.job, put.code);
            renewed = true;
            requests += 1;
            const again = await client.post<{ items?: BatchVerdict[] }>(
              '/v1/files/uploads-batch',
              { items: [{ resultId: s.job.id, name: s.job.name, contentType: s.job.type, size: s.size, sha256: s.sha256 }] },
              uploadRetries,
            );
            const fresh = again.ok ? linkOf(again.body?.items?.[0]) : undefined;
            if (fresh === undefined) return failedToBucket(s.job, again.ok ? 'bad_answer' : codeOf(again));
            link = fresh;
          }
          toComplete.push({ job: s.job, id: link.id });
        }),
      ),
    );
    await complete(toComplete);
    await sendDirect(directs);
  }

  /** `complete-batch`; the items it calls retryable (the bucket did not answer) go again, alone, a few times. */
  async function complete(items: { job: Upload; id: string }[]): Promise<void> {
    for (let round = 0; items.length > 0; round += 1) {
      const out = await gated(() => {
        requests += 1;
        return client.post<{ items?: BatchVerdict[] }>('/v1/files/complete-batch', { ids: items.map((i) => i.id) }, uploadRetries);
      });
      if (routeMissing(out)) {
        // Announced by a bulk route and completed by a single one: a platform in the middle of a deploy. `complete` is the same check.
        await Promise.all(
          items.map((i) =>
            gated(async () => {
              requests += 1;
              const one = await client.post(`/v1/files/${encodeURIComponent(i.id)}/complete`, {}, uploadRetries);
              if (one.ok) countsOf(i.job.kind).uploaded += 1;
              else failedToBucket(i.job, codeOf(one));
            }),
          ),
        );
        return;
      }
      const verdicts = out.ok ? out.body?.items : undefined;
      if (!out.ok || !Array.isArray(verdicts) || verdicts.length !== items.length) {
        for (const i of items) failedToBucket(i.job, out.ok ? 'bad_answer' : codeOf(out));
        return;
      }
      const again: typeof items = [];
      items.forEach((i, at) => {
        const v = verdicts[at] ?? {};
        if (v.status === 'ready') countsOf(i.job.kind).uploaded += 1;
        else if (v.retryable === true && round < Math.min(uploadRetries, 3)) again.push(i);
        else refusedItem(i.job, 0, v.status === 'refused' ? v : { code: 'bad_answer' });
      });
      items = again;
      if (items.length > 0) {
        retried += items.length;
        await itemPause(round);
      }
    }
  }

  /** The files of a project without a bucket: `direct-batch`, a request per 100 files or 6 MiB, whichever comes first. */
  async function sendDirect(items: { job: Upload; size: number }[]): Promise<void> {
    const groups: (typeof items)[] = [];
    let bytes = 0;
    for (const item of items) {
      const group = groups[groups.length - 1];
      if (group === undefined || group.length >= FILES_BATCH_MAX || bytes + item.size > DIRECT_BATCH_BYTES) {
        groups.push([item]);
        bytes = item.size;
      } else {
        group.push(item);
        bytes += item.size;
      }
    }
    for (const group of groups) {
      // The bytes are read for this request only, and let go of with it.
      const body: { resultId: string; name: string; contentType: string; data: string }[] = [];
      const sent: { job: Upload; size: number }[] = [];
      for (const { job, size } of group) {
        const { kind } = job;
        if (size > KINDS[kind].bytes) {
          skip(kind, job.name, KINDS[kind].size);
          continue;
        }
        let data: Buffer;
        try {
          data = job.body ?? (await disk.readFile(job.path as string));
        } catch {
          skip(kind, job.name, 'missing');
          continue;
        }
        const refusal = kind === 'text' ? textRefusal(data) : undefined;
        if (refusal !== undefined) {
          skip(kind, job.name, refusal);
          continue;
        }
        body.push({ resultId: job.id, name: job.name, contentType: job.type, data: data.toString('base64') });
        sent.push({ job, size });
      }
      if (body.length === 0) continue;
      const out = await gated(() => {
        requests += 1;
        return client.post<{ items?: BatchVerdict[] }>('/v1/files/direct-batch', { items: body }, uploadRetries);
      });
      if (routeMissing(out)) {
        batchMissing = true;
        for (const { job, size } of sent) await gated(() => uploadDirect(job, size));
        continue;
      }
      const verdicts = out.ok ? out.body?.items : undefined;
      if (!out.ok || !Array.isArray(verdicts) || verdicts.length !== sent.length) {
        for (const { job } of sent) failed(job, out.ok ? 'bad_answer' : out.detail || out.kind);
        continue;
      }
      sent.forEach(({ job }, i) => {
        const v = verdicts[i] ?? {};
        if (v.status === 'stored') countsOf(job.kind).uploaded += 1;
        else if (v.status === 'exists') existed += 1;
        else refusedItem(job, 0, v.status === 'refused' ? v : { code: 'bad_answer' });
      });
    }
  }

  /** Files in batches of up to 100, `BATCH_PIPELINES` of them at a time; the places of `gated` bound the requests and the PUTs together. */
  async function uploadBatched(jobs: Upload[]): Promise<void> {
    const batches = chunk(jobs, FILES_BATCH_MAX);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(BATCH_PIPELINES, batches.length) }, async () => {
        for (let at = next++; at < batches.length; at = next++) await batchOf(batches[at]!);
      }),
    );
  }

  /**
   * The screenshots and the text files of the results a batch just stored, each to its own result.
   *
   * Only `accepted`: a `duplicate` was stored by an earlier report, files and all, and sending them
   * again would fill its places with copies. Awaited before the next batch, and so before anything
   * closes the run — the platform takes no file on a closed run. Never deferred: the fallback file
   * replays results, and a result that arrived without its files has still arrived.
   */
  async function upload(items: BatchItem[] | undefined, filesByKey: ReadonlyMap<string, ResultFile[]>): Promise<void> {
    if (filesByKey.size === 0 || !Array.isArray(items)) return;
    const jobs: Upload[] = [];
    for (const item of items) {
      if (item?.status !== 'accepted' || typeof item.id !== 'string' || typeof item.resultKey !== 'string') continue;
      for (const file of filesByKey.get(item.resultKey) ?? []) {
        const type =
          mediaTypeOf(file.contentType) ??
          (file.path === undefined ? undefined : TYPE_BY_EXTENSION[extname(file.path).toLowerCase()]);
        // A type nobody named, what the reporter itself reads (the test-case id, the findings: not the test's files),
        // an image or a trace kept as a body: not a file to send, so neither sent nor counted.
        if (type === undefined || READ_NOT_KEPT.has(type)) continue;
        const kind = kindOf(type);
        if (kind !== 'text' && file.path === undefined) continue;
        const name = nameOf(file);
        if (file.name.startsWith('_')) skip(kind, name, 'hidden');
        else {
          jobs.push({
            id: item.id,
            kind,
            name,
            type: kind === 'text' ? textTypeOf(file.contentType ?? '', type) : type,
            ...(file.body !== undefined ? { body: file.body } : {}),
            ...(file.path !== undefined ? { path: file.path } : {}),
          });
        }
      }
    }
    const started = Date.now();
    if (batchMissing) await uploadEach(jobs);
    else await uploadBatched(jobs);
    uploadMs += Date.now() - started;
  }

  return {
    upload,
    uploadEach,
    onRetry: (): void => void (retried += 1),
    get bucketSeen() {
      return bucketSeen;
    },
    get noStorage() {
      return noStorage;
    },
    get existed() {
      return existed;
    },
    get retried() {
      return retried;
    },
    get uploadMs() {
      return uploadMs;
    },
    get requests() {
      return requests;
    },
  };
}

/**
 * Start a run, or join the one that already carries this key.
 *
 * `expected` — one list of candidate identifiers per test the runner knows about — is used twice
 * on purpose. It becomes `configuration.expected`, from which the platform derives what never ran
 * (AC-09); and it is the input to the single up-front resolve, so the per-test path afterwards is
 * a map lookup rather than a request (AC-10). A runner that cannot enumerate its tests passes
 * nothing and resolves lazily on the first flush — same function, later moment.
 */
/** As much of the run as the reporter reads back — enough to tell a stored field from a dropped one. */
interface RunEcho {
  id: string;
  title?: string | null;
  environment?: string | null;
  labels?: string[] | null;
}

/**
 * Say so when a deployment took the run's description and kept none of it.
 *
 * This is the failure the run's title, environment and label fields exist to end, and it is the
 * one the client can see and the server cannot:
 * a deployment older than those columns validates the body, stores what it knows, and answers 201.
 * Nothing about that is distinguishable from success — which is exactly why the reporter refused
 * these variables out loud before there was anywhere to put them.
 *
 * Only when EVERY field we sent came back empty. A joiner is told a title it did not set, and the
 * platform keeps the first shard's — so one field disagreeing is the rule working, not a gap.
 */
function warnIfDropped(
  sent: { title?: string; environment?: string; labels?: string[] },
  run: RunEcho,
  log: (line: string) => void,
): void {
  const names = Object.keys(sent) as (keyof typeof sent)[];
  if (names.length === 0) return;
  if (names.some((name) => run[name] != null)) return;


  log(
    `plune: this deployment stored none of ${names.join(', ')} — it is older than the fields. ` +
      'The run is otherwise reported in full.',
  );
}

export async function startRun(
  passed: ReporterConfig,
  declared?: readonly (readonly KeyRef[])[],
): Promise<RunSession> {
  // A committed config cannot know the run key of a job that does not exist yet, so the environment
  // fills what the caller left open. Explicitly PASSED wins — but an explicit `undefined` does not:
  // that is a caller spreading an optional field, not a decision to unset one.
  const env = readEnv();
  // A typo here must not turn into a run that never closes: refuse before anything is sent.
  if (env.shardError !== undefined) throw new Error(env.shardError);
  // A caller that states the combination (a replay, from its line) never reads the variable, so a typo in it is not theirs.
  if (env.configurationError !== undefined && passed.configuration === undefined) throw new Error(env.configurationError);
  const stated = Object.fromEntries(Object.entries(passed).filter(([, v]) => v !== undefined));
  const cfg: ReporterConfig = { ...env.config, ...stated };
  /** The combination every batch names; `{}` names none, and the platform takes a batch with at least one group. */
  const configuration = cfg.configuration !== undefined && Object.keys(cfg.configuration).length > 0 ? cfg.configuration : undefined;

  const log = cfg.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const fallbackPath = cfg.fallbackPath ?? DEFAULT_FALLBACK_PATH;
  // The folder may be somebody else's, and a link in it would have the results of its tests written to any file of this machine.
  if (cfg.fallbackPath === undefined && !landsInside(process.cwd(), fallbackPath))
    throw new Error(`${fallbackPath} is a link that leads out of this folder, so unsent results are not written there - nothing was sent. Set PLUNE_FALLBACK to the file you want.`);
  const externalKey = cfg.externalKey ?? null;
  /** Made once, and written on every line this session defers: what tells `plune run report` that they are one run's (cli#45). */
  const sessionMarker = randomUUID();
  const batchSize = Math.min(cfg.batchSize ?? BATCH_DEFAULT, BATCH_MAX);
  const offerDiscovered = cfg.offerDiscovered ?? false;

  const token = cfg.token ?? loadToken() ?? '';
  /** Files in flight at once: with a round trip per file, this is what a suite of screenshots waits on. */
  const uploadsAtOnce = Math.min(Math.max(Math.floor(cfg.uploadConcurrency ?? UPLOAD_CONCURRENCY.default), UPLOAD_CONCURRENCY.min), UPLOAD_CONCURRENCY.max);
  const uploadRetries = Math.min(Math.max(Math.floor(cfg.uploadRetries ?? UPLOAD_RETRIES.default), UPLOAD_RETRIES.min), UPLOAD_RETRIES.max);
  const apiUrl = resolveApiUrl(cfg.apiUrl);
  const client: PlatformClient = createClient({
    apiUrl,
    token,
    uploadRetries,
    onRetry: () => files.onRetry(),
    ...(cfg.fetchImpl !== undefined ? { fetchImpl: cfg.fetchImpl } : {}),
  });

  const resultIds = new Map<string, string>();
  /** The names of the tests the platform found no case for, each once, in the order first seen. */
  const unmatchedNames = new Set<string>();
  /** Tests with no case and no title: they cannot be named, so the list is not the whole answer. */
  let unmatchedUnnamed = 0;
  const stats: RunStats = {
    accepted: 0,
    duplicate: 0,
    conflict: 0,
    rejected: 0,
    unresolved: 0,
    offered: 0,
    created: 0,
    unoffered: 0,
    deferred: 0,
    screenshots: { uploaded: 0, skipped: 0, failed: 0 },
    textFiles: { uploaded: 0, skipped: 0, failed: 0 },
    otherFiles: { uploaded: 0, skipped: 0, failed: 0 },
  };
  const files = fileSender({ client, log, stats, uploadsAtOnce, uploadRetries });
  /** `null` records a key we already asked about and the platform did not know — asking twice
   * would cost a request to learn the same thing. */
  const resolved = new Map<KeyId, string | null>();
  let buffer: PendingResult[] = [];
  /**
   * Tests that resolved to nothing, held until the run ends.
   *
   * Accumulated rather than offered per batch for one reason: a retried test appears several times,
   * and a queue that grew a row per attempt would be unusable by the second flaky suite. Keyed by
   * the first key as sent - a retry carries the same keys - so a repeat replaces rather than adds.
   * The platform names the test by its highest-ranked key instead; `held` below answers to that.
   */
  const discoveries = new Map<KeyId, DiscoveredTest>();
  /**
   * The results behind `discoveries`, by each of their keys: a case the platform creates from an offer gets its result recorded,
   * and the platform names that test by its highest-ranked key, which need not be the first one sent (cli#156).
   */
  const held = new Map<KeyId, PendingResult>();
  /** Cases created from an offer, and how many of them have a result delivered; the summary says "recorded" only when they match. */
  let createdWithResult = 0;
  let createdUndelivered = 0;
  let runId: string | null = null;
  let joined = false;
  /** Set once the platform has told us it will not accept anything more from this process. */
  let offline = token === '';
  /** The platform refused a batch that carried `targets` or `traceUrl`: neither is sent again by this process. */
  let targetsRefused = false;
  /** The same for `findings`, the newer field. */
  let findingsRefused = false;
  let done = false;
  /** Names shortened to fit a key or a title, by original value — said once, counted once. */
  const shortened = new Set<string>();
  /** The spec files read for code snapshots, each once; `null` is one that could not be read. */
  const specFiles = new Map<string, string | null>();
  /** The code snapshot each added result's test has, by result key; then by the case it matched. */
  const snapshotByKey = new Map<string, Snapshot>();
  const snapshots = new Map<string, Snapshot>();

  function bound(keys: readonly KeyRef[]): KeyRef[] {
    return keys.map((key) => {
      const fit = boundKey(key);
      if (fit !== key && !shortened.has(key.value)) {
        shortened.add(key.value);
        if (shortened.size === 1) {
          log(
            `plune: a test name longer than ${KEY_MAX} characters was shortened to fit its key — ` +
              `${JSON.stringify(printable(key.value.slice(0, 80)))}… Give the test a shorter name; until then this is its identity.`,
          );
        }
      }
      return fit;
    });
  }
  const expected = declared?.map(bound);

  if (offline) {
    log('plune: no API token — run "plune login" first. Results will be written to the fallback file.');
  }
  for (const warning of env.warnings) log(`plune: ${warning}`);
  if (env.ignored.length > 0) {
    // Said out loud rather than dropped: a run has nowhere to store these yet, and a caller who
    // set them would otherwise have every reason to believe they arrived.
    log(`plune: ignoring ${env.ignored.join(', ')} — a run has nowhere to store them yet.`);
  }

  function defer(results: DeferredResult[]): void {
    appendBatch(fallbackPath, {
      runId,
      externalKey,
      session: sessionMarker,
      ...(cfg.meta !== undefined ? { meta: cfg.meta } : {}),
      ...(configuration !== undefined ? { configuration } : {}),
      results: results.map(onDisk),
    });
    stats.deferred += results.length;
  }

  /** Ask the platform about every key we have not asked about yet. */
  async function resolveKeys(values: readonly KeyRef[]): Promise<void> {
    const unknown = values.filter((k) => !resolved.has(keyId(k)));
    // Deliberately not gated on a run: `/v1/test-cases/resolve` is about cases, not runs, and
    // needing the run first is what made the run's own configuration unusable (see below).
    if (unknown.length === 0 || offline) return;

    for (const part of chunk(unknown, RESOLVE_CHUNK)) {
      const out = await client.post<{ results: { key: KeyRef; testCaseId: string | null }[] }>(
        '/v1/test-cases/resolve',
        { keys: part },
      );
      // A 2xx without its list is no answer either.
      if (!out.ok || !Array.isArray(out.body?.results)) {
        // Not fatal: an unresolved key defers its result rather than losing it.
        log(`plune: could not look up test cases (${out.ok ? 'the answer had no results' : out.detail || out.kind}).`);
        return;
      }
      for (const row of out.body.results) {
        // A row with no key names no test: its result stays unanswered, and so deferred.
        if (typeof row?.key?.value === 'string') resolved.set(keyId(row.key), row.testCaseId);
      }
    }
  }

  /**
   * Look every test up FIRST, then start the run — and that order is the whole point.
   *
   * `configuration.expected` is what the platform derives `notRun` from, and it can only match an
   * entry it can identify. Built before the lookup, it could carry nothing but a raw external key,
   * and a project whose cases are keyed some other way got an empty `notRun` while its results
   * landed perfectly — a crashed shard would have looked exactly like a green run. Resolving first
   * costs nothing (the lookup is about cases, not runs) and lets each entry name its actual case.
   */
  if (!offline) {
    if (expected !== undefined) await resolveKeys(expected.flat());

    const stated = expected?.slice(0, EXPECTED_MAX) ?? [];
    const configuration =
      stated.length === 0
        ? undefined
        : {
            expected: stated.flatMap<ExpectedEntry>((keys) => {
              const hit = keys.map((k) => resolved.get(keyId(k))).find((v) => typeof v === 'string');
              if (typeof hit === 'string') return [{ testCaseId: hit }];
              // Unresolved: say what we know rather than dropping the entry. The platform cannot
              // count it, but the run still declares how many tests it meant to run.
              return keys[0] === undefined ? [] : [{ externalKey: keys[0] }];
            }),
            // The claim travels with the list it is about. A runner that could not enumerate
            // its tests has no list, and a claim without one is nothing the platform can check —
            // so it is not sent, rather than sent and silently meaningless.
            ...(cfg.full === true ? { full: true } : {}),
          };
    if (expected !== undefined && expected.length > EXPECTED_MAX) {
      log(`plune: ${expected.length} tests is more than the run configuration holds — reporting the first ${EXPECTED_MAX}.`);
    }

    // Sent as they are — the platform states the limits and refuses what exceeds them by
    // name, and its refusal costs no results: the run fails to start, this says why, and every
    // result goes to the fallback file. A second copy of the caps here would only drift.
    const described = {
      ...(cfg.title !== undefined ? { title: cfg.title } : {}),
      ...(cfg.environment !== undefined ? { environment: cfg.environment } : {}),
      ...(cfg.labels !== undefined ? { labels: cfg.labels } : {}),
    };

    const request = {
      schemaVersion: 2,
      kind: cfg.kind ?? 'automated',
      ...(externalKey !== null ? { externalKey } : {}),
      ...(cfg.meta !== undefined ? { meta: cfg.meta } : {}),
      ...(configuration !== undefined ? { configuration } : {}),
      // Named even when nobody named it — the list has to read without opening a row. Only what
      // the caller DESCRIBED goes to `warnIfDropped` below: a title this side invented is not one
      // a person will miss, and a deployment older than the field must not be nagged on every run.
      title: defaultRunTitle(),
      ...described,
    };
    let start = await client.post<{ run: RunEcho; joined: boolean }>('/v1/runs', request);

    // The one refusal that is worth a second start. A 413 is the run being too large to keep, and the
    // list of expected tests is nearly all of a start's bytes: over the 1 MiB a run keeps, 9 512 results of the
    // platform's own CI went to a fallback file the job then deleted. Without the list the run still takes every
    // result; what it loses is said here — no not-run count, and no full-run claim, which travels with the list.
    // The limit stays the platform's to state: this reacts to its refusal rather than copying the number.
    if (!start.ok && start.status === 413 && configuration !== undefined) {
      log(
        `plune: the platform refused the run's list of expected tests as too large (${start.detail || start.kind}) — ` +
          'starting without it: the results still land, but this run counts no tests that did not run, and claims no full run.',
      );
      start = await client.post<{ run: RunEcho; joined: boolean }>('/v1/runs', { ...request, configuration: undefined });
    }

    if (start.ok && typeof start.body?.run?.id === 'string') {
      runId = start.body.run.id;
      joined = start.status === 200;
      warnIfDropped(described, start.body.run, log);
    } else {
      const why = start.ok ? 'the answer had no run' : start.detail || start.kind;
      // The start is a run's first request, so this is where a token of another deployment is refused.
      log(`plune: could not start the run (${why}). Results will be written to ${fallbackPath}.${start.ok ? '' : ifTokenRefused(start.status, apiUrl)}`);
    }
  }

  /**
   * The tests with no case, as the close says them (plune-ai/cli#472). The names go when there are any. An empty list
   * says «every test had a case», so it goes only when that is known: no result was left unanswered (deferred) and
   * every test with no case had a name. Otherwise the field stays out and the platform keeps «nothing said».
   */
  function unmatchedField(given?: readonly string[]): { unmatched?: string[] } {
    if (given !== undefined) return { unmatched: [...new Set(given)].slice(0, UNMATCHED_MAX) };
    if (unmatchedNames.size > 0) return { unmatched: [...unmatchedNames].slice(0, UNMATCHED_MAX) };
    const answered = COUNTED.reduce((n, k) => n + stats[k], 0) + stats.unresolved;
    return answered > 0 && stats.deferred === 0 && unmatchedUnnamed === 0 ? { unmatched: [] } : {};
  }

  /**
   * What the platform has told us about this result's identity.
   *
   * `unmatched` and `unanswered` look the same from a distance and must not be treated the same.
   * `unmatched` means the platform looked and there is no case — the result cannot be sent, and
   * C2's ladder decides what to do about it. `unanswered` means the lookup itself failed, so we
   * know nothing; reporting that as unmatched would drop a result the run really produced, on
   * the strength of a question nobody answered.
   */
  type Match =
    | { kind: 'found'; testCaseId: string }
    | { kind: 'unmatched' }
    | { kind: 'unanswered' };

  function matchFor(result: PendingResult): Match {
    // The test named its case outright. Nothing to look up, and nothing to rank against.
    if (result.testCaseId !== undefined) return { kind: 'found', testCaseId: result.testCaseId };
    let unanswered = false;
    for (const key of result.keys) {
      const hit = resolved.get(keyId(key));
      if (typeof hit === 'string') return { kind: 'found', testCaseId: hit };
      if (hit === undefined) unanswered = true;
    }
    return unanswered ? { kind: 'unanswered' } : { kind: 'unmatched' };
  }

  /**
   * Hold on to a test nothing resolved, if it said enough to be judged.
   *
   * A result missing either half is skipped in silence rather than sent with a guess: the platform
   * requires both and would refuse the whole batch, so one thin adapter would cost every other
   * test's offer. `unresolved` still counts it, which is the honest report — the test had no case,
   * and this reporter had nothing to offer about it.
   */
  function remember(result: PendingResult): void {
    if (!offerDiscovered) return;
    if (result.title === undefined || result.specRef === undefined) return;
    if (result.keys.length === 0) return;
    const title = boundTitle(result.title);
    if (title !== result.title) shortened.add(result.title);
    discoveries.set(keyId(result.keys[0]!), {
      keys: result.keys,
      title,
      source: result.source,
      specRef: result.specRef,
      rawStatus: result.rawStatus,
    });
    for (const key of result.keys) held.set(keyId(key), result);
  }

  /**
   * Offer everything this run found no case for, once, as the run closes.
   *
   * Failure here is reported and dropped, never deferred: the fallback file replays RESULTS, and an
   * offer is not a result — it is a question about a test the next run will ask again anyway. Writing
   * it there would mean a replay silently posts to a different endpoint than the file promises.
   */
  async function offer(): Promise<void> {
    if (discoveries.size === 0 || offline || runId === null) return;
    const batches = chunk([...discoveries.values()], DISCOVER_MAX);
    for (const [index, batch] of batches.entries()) {
      const out = await client.post<{ results: DiscoveryOutcome[] }>('/v1/review-items/discovered', {
        discovered: batch,
        runId,
      });
      // A 2xx without its list is no answer either.
      if (!out.ok || !Array.isArray(out.body?.results)) {
        // The number that matters is not the batch that was refused — it is everything still
        // unoffered, which is that batch plus every one behind it, because this loop stops here.
        // Naming only the batch understates the work left by however many batches remain, and the
        // reader has no way to see the difference: the rest were never mentioned at all.
        stats.unoffered = batches.slice(index).reduce((n, rest) => n + rest.length, 0);
        stats.unofferedWhy = whyUnoffered(out);
        log(
          `plune: could not offer ${stats.unoffered} unknown test(s) for review ` +
            `(${out.ok ? 'the answer had no results' : out.detail || out.kind}).`,
        );
        return;
      }
      // Only what a person now has to look at. `duplicate`, `refused` and `known` are the platform
      // saying "already handled" — reporting them as offers would make a repeat run look like new
      // work every time, which is how a queue stops being read.
      stats.offered += out.body.results.filter((r) => r?.outcome === 'queued').length;
      // `created` is the opposite of work to do, and it is counted for exactly that reason: the
      // project trusts this source, so the case exists already. Left out, a run that filled a
      // project with two thousand cases would print "0 offered for review" and read as a run where
      // nothing happened.
      const made = out.body.results.filter((r) => r?.outcome === 'created');
      stats.created += made.length;
      // The case exists but its own result was not recorded: send it to the same run now, the way a
      // matched result goes. Only `created` with an `id` (the new case); an older server sends none,
      // and then nothing is sent, as before. `queued`, `duplicate`, `refused` and `known` never get here.
      const submissions: ResultSubmission[] = [];
      const filesByKey = new Map<string, ResultFile[]>();
      for (const r of made) {
        const pending = typeof r.id === 'string' && r.id !== '' && typeof r.key?.value === 'string' ? held.get(keyId(r.key)) : undefined;
        if (pending === undefined) continue;
        for (const key of pending.keys) held.delete(keyId(key)); // never twice in one process
        const { keys: _keys, files, ...rest } = pending;
        submissions.push({ ...rest, testCaseId: r.id! });
        if (files !== undefined) filesByKey.set(pending.resultKey, files);
        const text = snapshotByKey.get(pending.resultKey);
        if (text !== undefined) snapshots.set(r.id!, text);
      }
      if (submissions.length > 0) {
        const before = stats.deferred;
        await send(submissions, filesByKey);
        createdWithResult += submissions.length;
        createdUndelivered += stats.deferred - before;
      }
    }
  }


  /**
   * Give each matched automated case the text of the test that just ran, where it has none or another
   *: what «Draft from code» reads. The case list says which cases are automated and
   * the hash of the snapshot each holds, so a case whose text is the same gets no write. A refusal (a
   * reader's token, an older platform) is said once and costs the run nothing.
   */
  // ponytail: reads the automated cases page by page until every matched one is seen — a project of many thousands
  // pays a few more GETs per run; and the PATCHes go one by one under the platform's write limit, which the client waits out.
  type CaseRow = { id?: string; codeSnapshotHash?: string; codeSkip?: CodeSkip };
  type CaseList = { testCases?: CaseRow[]; nextCursor?: string | null };
  async function syncSnapshots(): Promise<void> {
    if (snapshots.size === 0 || offline) return;
    const stored = new Map<string, CaseRow>();
    let cursor: string | null = null;
    do {
      const query: string = `type=automated&stability=0&limit=200${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
      const out: ClientOutcome<CaseList> = await client.get<CaseList>(`/v1/test-cases?${query}`);
      if (!out.ok || !Array.isArray(out.body?.testCases)) {
        log(`plune: could not update the code snapshots (${out.ok ? 'the case list had no cases' : out.detail || out.kind}).`);
        return;
      }
      for (const row of out.body.testCases) {
        if (typeof row?.id === 'string' && snapshots.has(row.id)) stored.set(row.id, row);
      }
      cursor = typeof out.body.nextCursor === 'string' ? out.body.nextCursor : null;
    } while (cursor !== null && stored.size < snapshots.size);

    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    // In an order of this run's own, so that a project with more stale cases than one run updates reaches
    // different ones on the next run rather than the same first hundred every time.
    // The text differs, or the skip state the runner knows differs from the stored one: the
    // platform takes a skip state that changed under the same text as a change, so it is sent then too.
    const textDue = ([id, { text }]: [string, Snapshot]): boolean => stored.get(id)?.codeSnapshotHash !== sha(text);
    const due = [...snapshots]
      .filter((entry) => {
        const row = stored.get(entry[0]);
        return row !== undefined && (textDue(entry) || (entry[1].skip !== undefined && !sameSkip(entry[1].skip, row.codeSkip)));
      })
      .sort(([a], [b]) => sha(`${runId}:${a}`).localeCompare(sha(`${runId}:${b}`)));
    let updated = 0;
    let refused = 0;
    let tried = 0;
    // A platform older than the field drops it and answers without one: after that, only a changed text is worth a PATCH.
    let skipKnown = true;
    for (const entry of due.slice(0, SNAPSHOT_UPDATES_MAX)) {
      const [id, { text, skip }] = entry;
      if (!skipKnown && !textDue(entry)) continue;
      tried += 1;
      const out = await client.patch<{ codeSkip?: unknown }>(`/v1/test-cases/${encodeURIComponent(id)}`, {
        codeSnapshot: text,
        ...(skip !== undefined ? { codeSkip: skip } : {}),
      });
      if (out.ok) {
        updated += 1;
        if (skip !== undefined && out.body?.codeSkip === undefined) skipKnown = false;
        continue;
      }
      // A refused token, a limit the retries could not wait out, or no platform: every next one would meet the same.
      if (out.kind === 'auth' || out.kind === 'unavailable' || out.status === 429) {
        log(`plune: could not update the code snapshot of test case ${id} (${out.detail || out.kind}); the rest are left as they are.`);
        break;
      }
      // This one case's answer (gone, changed meanwhile, refused): the others are not affected.
      refused += 1;
    }
    const left = due.length - tried;
    const parts = [`${updated} code snapshot(s) updated`];
    if (refused > 0) parts.push(`${refused} not updated`);
    if (left > 0 && tried === Math.min(due.length, SNAPSHOT_UPDATES_MAX)) parts.push(`${left} left for the next run`);
    if (updated + refused > 0) log(`plune: ${parts.join(', ')}`);
  }

  /**
   * The result batches being sent. Up to `SEND_CONCURRENCY` at once, but only ONE until a batch has been
   * answered with counts and its files are up: a refused token, a closed run or an old platform is then met
   * by a single request, not by four. `settle` is what the steps that must come after every result (offer,
   * finish) wait for.
   */
  const sending = new Set<Promise<void>>();
  let sendError: unknown;
  let answered = false;
  async function dispatch(work: () => Promise<void>): Promise<void> {
    while (sending.size >= (answered ? SEND_CONCURRENCY : 1)) await Promise.race(sending);
    const task: Promise<void> = work()
      .catch((err: unknown) => {
        sendError ??= err;
      })
      .finally(() => sending.delete(task));
    sending.add(task);
  }
  async function settle(): Promise<void> {
    while (sending.size > 0) await Promise.all([...sending]);
    if (sendError !== undefined) {
      const err = sendError;
      sendError = undefined;
      throw err;
    }
  }

  /** Everything buffered is sent and has been answered, or deferred. */
  async function flush(): Promise<void> {
    await flushBuffer();
    await settle();
  }

  /** Hands the buffer to `dispatch` as one batch; it does not wait for the batch's answer. */
  async function flushBuffer(): Promise<void> {
    if (buffer.length === 0) return;
    const pending = buffer;
    buffer = [];

    if (offline || runId === null) {
      defer(pending);
      return;
    }
    await dispatch(() => deliver(pending));
  }

  /** One batch: its keys looked up, then the results posted. Several of these run at once. */
  async function deliver(pending: PendingResult[]): Promise<void> {

    await resolveKeys(pending.flatMap((p) => p.keys));

    const submissions: ResultSubmission[] = [];
    const unanswered: PendingResult[] = [];
    /** The files of what is sent, by result key — kept on this side: their paths name this machine. */
    const filesByKey = new Map<string, ResultFile[]>();
    for (const result of pending) {
      const match = matchFor(result);
      if (match.kind === 'found') {
        const { keys: _keys, files, ...rest } = result;
        submissions.push({ ...rest, testCaseId: match.testCaseId });
        const text = snapshotByKey.get(result.resultKey);
        if (text !== undefined) snapshots.set(match.testCaseId, text);
        if (files !== undefined) filesByKey.set(result.resultKey, files);
      } else if (match.kind === 'unmatched') {
        stats.unresolved += 1;
        if (result.title !== undefined && result.title.trim() !== '') unmatchedNames.add(boundTitle(result.title));
        else unmatchedUnnamed += 1;
        remember(result);
      } else {
        unanswered.push(result);
      }
    }
    if (unanswered.length > 0) defer(unanswered);
    if (submissions.length === 0) {
      // Still a batch of the report handled, and on a FIRST import it is the only kind there is:
      // nothing resolves, so nothing is posted, and progress reported only on posts would go
      // silent for exactly the import that takes longest.
      progress();
      return;
    }

    await send(submissions, filesByKey);
  }

  /** Post results to the run, a batch per request; what is not delivered goes to the fallback file. */
  async function send(submissions: ResultSubmission[], filesByKey: ReadonlyMap<string, ResultFile[]>): Promise<void> {
    // One fallback line per batch, never the rest of the flush on one line: `plune run report` sends
    // a line as one request, and a line of every batch left would be the request the route refuses.
    for (const packedPart of packed(submissions)) {
      let part = targetsRefused ? packedPart.map(withoutTargets) : packedPart;
      if (findingsRefused) part = part.map(withoutFindings);
      if (offline) {
        defer(part);
        continue;
      }
      const post = (results: ResultSubmission[]) =>
        client.post<{ counts: Record<keyof RunStats, number>; items?: BatchItem[] }>(
          `/v1/runs/${runId}/results`,
          // The job's combination on every batch; a refusal of it is a 422 said below as it came.
          { results, ...(configuration !== undefined ? { configuration } : {}) },
        );
      let out = await post(part);
      // `findings` is the newest field, so it goes first: a 400 on a batch that carries it is answered by one resend
      // without it. The 400 is not read for which key it names, so the resend is what tells: only when the batch is
      // then taken (as it is, or after the lines below took `targets` off as well, for a platform older than both)
      // was the field the reason, and only then is it said and no later batch carries it. A batch refused again was
      // refused for something else: it is kept for a replay, and the next one still carries its findings.
      let withoutItsFindings = false;
      if (!out.ok && out.kind === 'invalid' && out.status === 400 && part.some((r) => r.findings !== undefined)) {
        withoutItsFindings = true;
        part = part.map(withoutFindings);
        out = await post(part);
      }
      // `targets` and `traceUrl` are newer than some platforms, and their schema refuses a key it does not know (400). The batch goes
      // again without them, once, and no later one carries them: the results land, only what they are about is lost.
      // Only a 400: `invalid` also covers a quota's 429, which says nothing about the field. Any other 400 is refused
      // again and said below as before.
      if (!out.ok && out.kind === 'invalid' && out.status === 400 && part.some((r) => r.targets !== undefined || r.traceUrl !== undefined)) {
        if (!targetsRefused) log('plune: the platform does not take targets or a trace link on a result yet — the results are sent without them.');
        targetsRefused = true;
        part = part.map(withoutTargets);
        out = await post(part);
      }
      // A batch taken only on the third post, without findings and without targets, switches findings off as well,
      // though removing targets alone might have cured it: the two are not told apart. The run goes on without
      // findings; no result is lost.
      if (withoutItsFindings && out.ok) {
        if (!findingsRefused) log('plune: the platform does not take findings on a result yet — the results are sent without them.');
        findingsRefused = true;
      }
      // A success with no counts says nothing about what was stored: kept for a replay, not guessed —
      // and counts with no number in them say no more.
      const counts = out.ok ? out.body?.counts : undefined;
      const told = COUNTED.filter((k) => typeof counts?.[k] === 'number');
      if (told.length > 0) {
        for (const k of told) stats[k] += counts![k];
        for (const item of (out.ok ? out.body?.items : undefined) ?? []) {
          const id = item?.status === 'accepted' ? item.id : item?.status === 'duplicate' ? item.existingId : undefined;
          if (typeof id === 'string' && typeof item.resultKey === 'string') resultIds.set(item.resultKey, id);
        }
        progress();
        await files.upload(out.ok ? out.body?.items : undefined, filesByKey);
        answered = true;
        continue;
      }

      if (out.ok) {
        log('plune: could not send results (the answer carried no counts).');
      } else if (out.kind === 'auth') {
        log(`plune: the API token was refused — run "plune login" with a fresh one.${ifTokenRefused(out.status, apiUrl)}`);
        offline = true;
      } else if (out.kind === 'conflict') {
        // Two processes closed one run. Retrying would not help and hiding it would leave someone
        // wondering why a third of a sharded run is missing.
        log(`plune: this run is closed — ${out.detail}`);
        stats.closed = (stats.closed ?? 0) + part.length;
      } else {
        log(`plune: could not send results (${out.detail || out.kind}).`);
      }
      defer(part);
    }
  }

  /**
   * Movement, but only where its absence would be ambiguous.
   *
   * A suite that fits in one batch reports once and is done; a line about it would be noise. A
   * mature suite is a dozen or more silent round trips, and a person watching a first import has
   * nothing to tell a slow one from a hung one — the summary only arrives after everything.
   *
   * Counted against `expected`, the list of what the runner said ran, so the denominator is the
   * whole report rather than the part reached so far. Deliberately the unsliced list: a report
   * larger than the run configuration holds is exactly the one whose progress is worth watching.
   */
  function progress(): void {
    const total = expected?.length ?? 0;
    if (total <= batchSize) return;
    const done = stats.accepted + stats.duplicate + stats.conflict + stats.rejected + stats.unresolved;
    log(`plune: ${Math.min(done, total)} of ${total} results sent`);
  }

  function summarise(): void {
    const parts = [`${stats.accepted} accepted`];
    if (stats.duplicate > 0) parts.push(`${stats.duplicate} already reported`);
    if (stats.conflict > 0) parts.push(`${stats.conflict} conflicting`);
    if (stats.rejected > 0) parts.push(`${stats.rejected} rejected`);
    if (stats.unresolved > 0) parts.push(`${stats.unresolved} with no matching test case`);
    if (stats.offered > 0) parts.push(`${stats.offered} offered for review`);
    if (stats.created > 0) {
      const recorded = createdWithResult === stats.created && createdUndelivered === 0;
      parts.push(`${stats.created} added as cases (trusted source)${recorded ? ' and their results recorded' : ''}`);
    }
    const kinds = [stats.screenshots, stats.textFiles, stats.otherFiles];
    const sum = (what: 'uploaded' | 'skipped' | 'failed') => kinds.reduce((n, counts) => n + counts[what], 0);
    if (files.bucketSeen) {
      // One count for the files of a project with a bucket: every kind goes the same way there. Only what the
      // platform said has no bucket is labelled so; the other skips have their reasons, said above once each.
      const other = sum('skipped') - files.noStorage;
      parts.push(
        `${sum('uploaded')} file(s) uploaded to your bucket` +
          (files.noStorage > 0 ? `, ${files.noStorage} skipped (no bucket connected)` : '') +
          (other > 0 ? `, ${other} skipped` : '') +
          (sum('failed') > 0 ? `, ${sum('failed')} failed to upload` : ''),
      );
    } else {
      for (const said of [tally(stats.screenshots, 'screenshot'), tally(stats.textFiles, 'text file')]) {
        if (said !== undefined) parts.push(said);
      }
      // A trace or a video has nowhere to go without a bucket: counted, so that nobody finds them missing by surprise.
      const other = stats.otherFiles;
      if (other.skipped > 0) parts.push(`${other.skipped} file(s) not stored (no bucket connected)`);
      if (other.failed > 0) parts.push(`${other.failed} file(s) failed to upload`);
    }
    if (stats.deferred > 0) parts.push(`${stats.deferred} not delivered — written to ${fallbackPath}`);
    if (shortened.size > 0) parts.push(`${shortened.size} test name(s) shortened to fit a key`);
    // What the files cost, in one line before the summary: a dropped file never fails the import, so this is where it is counted.
    const total = (what: 'uploaded' | 'skipped' | 'failed') => kinds.reduce((n, counts) => n + counts[what], 0);
    if (total('uploaded') + total('skipped') + total('failed') + files.existed > 0) {
      log(
        `plune: files — ${total('uploaded')} uploaded, ${total('skipped')} skipped, ${files.existed} already there (skipped), ${files.retried} retried, ` +
          `${total('failed')} dropped, in ${(files.uploadMs / 1000).toFixed(1)} s (${uploadsAtOnce} at once, ${files.requests} request(s) to Plune)`,
      );
    }
    log(`plune: ${parts.join(' · ')}`);
    // Where a GitHub run shows it without anyone opening the log — for every road, from here.
    // Said and nothing more: a reporting failure is not the build's failure.
    if (stats.deferred > 0 && process.env['GITHUB_ACTIONS'] === 'true') {
      log(`::warning::${stats.deferred} result(s) were not delivered to Plune — see the reporting step's log.`);
    }
  }

  /**
   * A line for each value in the result's error text or text attachments that looks like a secret: the test, the
   * text, the line and the value's length — never the value. A warning only; the result is sent as it is.
   */
  async function warnOfSecrets(result: PendingResult): Promise<void> {
    const of = printable(result.title ?? result.resultKey);
    const say = (what: string, text: string): void => {
      const found = credentialsIn(text);
      for (const { line, length } of found.slice(0, SECRETS_NAMED_MAX)) {
        log(
          `plune: ${what} of "${of}" holds what looks like a secret on line ${line} (${length} characters) — sent as it is; ` +
            'mask it in the test, or set PLUNE_SECRET_CHECK=0 to turn this check off.',
        );
      }
      if (found.length > SECRETS_NAMED_MAX) log(`plune: ${what} of "${of}" holds ${found.length - SECRETS_NAMED_MAX} more like it.`);
    };
    const error = result.errorContext ?? result.failure?.headline;
    if (error !== undefined) say('the error text', error);
    for (const file of result.files ?? []) {
      if (!isTextType(file.contentType)) continue;
      let bytes = file.body;
      if (bytes === undefined && file.path !== undefined) {
        const size = await disk.stat(file.path).then((s) => s.size, () => Infinity);
        // A text over the platform's ceiling is not sent at all, so there is nothing to warn about.
        if (size <= TEXT_BYTES) bytes = await disk.readFile(file.path).catch(() => undefined);
      }
      if (bytes !== undefined && bytes.length <= TEXT_BYTES) say(`the attachment "${printable(file.name)}"`, bytes.toString('utf8'));
    }
  }

  const shardLines: string[] = [];
  return {
    get runId() {
      return runId;
    },
    get joined() {
      return joined;
    },
    get stats() {
      return stats;
    },
    resultIds,
    async add(result) {
      // The location names this machine: read here, and never sent or kept.
      const { codeAt, codeSkip, ...rest } = result;
      if (env.secretCheck) await warnOfSecrets(result);
      const text = codeAt === undefined ? undefined : snapshotAt(codeAt, specFiles);
      if (text !== undefined) snapshotByKey.set(result.resultKey, { text, ...(codeSkip !== undefined ? { skip: codeSkip } : {}) });
      buffer.push({ ...rest, keys: bound(result.keys) });
      if (buffer.length >= batchSize) await flushBuffer();
    },
    flush,
    async finish(reason?: string, opts?: { unmatched?: readonly string[] }) {
      if (done) return undefined;
      done = true;
      await flush();
      // Before the close, not after: the entries name the run that found them, and a closed run is
      // still the right answer to "where did this come from".
      await offer();
      await syncSnapshots();
      let frozen: FrozenSummary | undefined;
      if (runId !== null && !offline) {
        const out = await client.post<{ detached?: number; summary?: FrozenSummary }>(`/v1/runs/${runId}/events`, {
          event: 'finish',
          ...(reason !== undefined ? { reason } : {}),
          ...unmatchedField(opts?.unmatched),
        });
        // A refusal here leaves the run open, which is a truthful state — see `leaveOpen`.
        if (!out.ok) log(`plune: could not close run ${runId} (${out.detail || out.kind}).`);
        else {
          // Handed back as it came: what it means for an exit code is the gate's to say.
          frozen = out.body?.summary ?? undefined;
          // The one thing a full run does outside itself. Said when it happened and only then:
          // a `0 detached` on every ordinary run would teach people to stop reading the line.
          if (typeof out.body?.detached === 'number' && out.body.detached > 0) {
            log(`plune: ${out.body.detached} test case(s) marked detached — this full run no longer reports them.`);
          }
        }
      }
      summarise();
      return frozen;
    },
    shardLines,
    unmatched: () => unmatchedField(),
    async leaveOpen(opts) {
      if (done) return undefined;
      done = true;
      await flush();
      // A shard offers what IT found. The platform deduplicates by key, so the other shards'
      // repeats come back `duplicate` — whereas offering only from the closing process would mean
      // a sharded run never offers anything, since no process closes it.
      await offer();
      await syncSnapshots();
      let frozen: FrozenSummary | undefined;
      const after: string[] = [];
      const shard = env.shard;
      let counted = false;
      let mismatch: Error | undefined;
      if (runId !== null && shard !== undefined && !offline) {
        const out = await client.post<{
          run?: { statusEvent?: string };
          summary?: FrozenSummary;
          detached?: number;
          shardsReported?: number;
          shardsExpected?: number;
        }>(`/v1/runs/${runId}/events`, {
          event: 'finish',
          shardIndex: shard.index,
          shardsExpected: shard.total,
          ...unmatchedField(opts?.unmatched),
        });
        if (out.ok && typeof out.body?.shardsReported === 'number') {
          counted = true;
          frozen = out.body.summary ?? undefined;
          const n = out.body.shardsExpected ?? shard.total;
          if (out.body.run?.statusEvent === 'finished') after.push('plune: run closed');
          after.push(`plune: shard ${shard.index} of ${shard.total} done — ${out.body.shardsReported} of ${n} shards reported`);
        } else if (out.ok || out.kind === 'invalid') {
          // An older platform: it rejects the unknown fields (400), or ignores them and answers a plain finish
          // without counts. Either way the shard did not count, and the run stays as it was.
          log('plune: the platform does not support shard auto-close yet — the run is left open for "plune run finish".');
        } else if (out.code === 'shards_mismatch') {
          mismatch = new Error(
            `PLUNE_SHARD=${shard.index}/${shard.total} says ${shard.total} shards, but run ${runId} already expects ${out.shardsExpected ?? 'a different number of'} — every shard of one run must use the same N. The results are uploaded; the run is left open.`,
          );
        } else {
          log(`plune: could not report shard ${shard.index} of ${shard.total} to run ${runId} (${out.detail || out.kind}) — the results are uploaded; close the run with "plune run finish ${runId}".`);
        }
      }
      if (runId !== null && !counted) {
        // Deliberately open: this process is one shard and cannot know the others are done.
        // Whoever does know closes it, and until then the run reads as still running — which is
        // the truth, and the whole point of AC-08.
        log(`plune: run ${runId} is still open — close it with "plune run finish ${runId}".`);
      }
      summarise();
      shardLines.push(...after);
      if (opts?.holdShardLines !== true) for (const line of after) log(line);
      if (mismatch !== undefined) throw mismatch;
      return frozen;
    },
  };
}
