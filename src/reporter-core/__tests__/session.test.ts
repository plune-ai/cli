import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { handleRunReport } from '../../cli/commands/run-lifecycle.js';
import { errorContextOf, failureOf } from '../failure-detail.js';
import { startRun } from '../session.js';
import type { ExternalKeyKind, FailedAttempt, KeyRef, PendingResult, ReporterConfig, ResultFile } from '../types.js';

const TOKEN = 'plune_tok_never_print_me';
/** The platform's order of kinds (its contract's list): a discovered test is named by the first of them it carries. */
const RANK: readonly ExternalKeyKind[] = ['playwright-id', 'path-title', 'allure-history', 'cairn-stable', 'eval-id', 'qase', 'testrail'];

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-session-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Seen {
  starts: { body: Record<string, unknown> }[];
  resolves: { keys: KeyRef[] }[];
  results: { runId: string; results: Record<string, unknown>[] }[];
  /** The size of every body sent to `…/results`, the refused ones included. */
  resultCalls: number[];
  events: { runId: string; body: Record<string, unknown> }[];
  discovered: { body: Record<string, unknown> }[];
  /** Every upload to `/v1/results/:id/files`, the refused ones included. */
  files: { url: string; headers: Record<string, string>; bytes: Buffer }[];
  /** `results`, `file` (once answered) and `event:<name>`, in the order they happened. */
  order: string[];
  /** Every `POST /v1/results/:id/files/uploads`: the files asked about. */
  asked: { url: string; files: { name: string; contentType: string; size: number }[] }[];
  /** Every PUT to the bucket, the refused ones included: the link it went to, its headers, its bytes. */
  puts: { url: string; headers: Record<string, string>; bytes: Buffer }[];
  /** Every `POST /v1/files/:id/complete`. */
  completes: string[];
  /** The most PUTs that were ever waiting for an answer at once. */
  maxPuts: number;
}

interface PlatformOptions {
  /** A platform older than `targets`: its strict schema answers 400 to a batch where any result carries them. */
  refuseTargets?: boolean;
  /** A platform older than `findings`, refusing it the same way. */
  refuseFindings?: boolean;
  /** A platform older than `traceUrl`, refusing it the same way. */
  refuseTraceUrl?: boolean;
  /**
   * Which keys the platform knows: by `value` in any kind, or by `kind:value` in that kind only — as the platform keeps a key,
   * where two kinds can hold one string (cli#156). Anything else resolves to null.
   */
  known?: Record<string, string>;
  /** Status to answer `POST /v1/runs` with (201 created, 200 joined). */
  startStatus?: number;
  /** The platform's CHECK on a run's configuration: a start that carries one is answered 413. */
  refuseConfiguration?: boolean;
  /** Force a reply on `…/results`: a status + error message, or a thrown network failure. */
  resultsFailure?: { status: number; error: string; quota?: Record<string, unknown> } | 'network';
  /** Only this call to `…/results` (from 0) meets `resultsFailure`; absent means every call does. */
  failCall?: number;
  /** Fail every results call up to and including this one, instead of one call or all of them. */
  failThrough?: number;
  /**
   * Whether this deployment has the run's title, environment and label columns. `false` models
   * one older than them: it validates
   * the body, keeps what it knows, answers 201 — and nothing about that reads as a loss.
   */
  storesDescription?: boolean;
  /** Force a reply on `/v1/review-items/discovered`. */
  discoverFailure?: { status: number; error: string };
  /** What the platform answers per offered test. Defaults to `queued` for each. */
  discoverOutcomes?: string[];
  /** How many cases the platform says a `finish` detached. Absent models a platform older than that. */
  detached?: number;
  /** The summary a `finish` answers with, frozen. Absent models a platform older than that. */
  summary?: unknown;
  /** Force a reply on `…/events`. */
  eventsFailure?: { status: number; error: string };
  /** Result keys the platform already has: answered `duplicate`, with no id. */
  duplicates?: string[];
  /** Force a reply on every upload to `/v1/results/:id/files`. */
  filesFailure?: { status: number; error: string };
  /** How long each upload takes to be answered. */
  fileMs?: number;
  /**
   * The project has a bucket: `uploads` answers a link for every file. Absent models one without —
   * the route of the database for a picture or a text within its ceilings, `skipped` for the rest.
   */
  bucket?: boolean;
  /** Force a reply on `…/files/uploads`. */
  uploadsFailure?: { status: number; error: string; code?: string; /** Only for the file of this name. */ only?: string };
  /** A platform older than the bucket routes: there is no `uploads` route, and the 404 is not JSON. */
  uploadsMissing?: boolean;
  /** `Retry-After` of every PUT that is not answered 2xx. */
  putRetryAfter?: string;
  /** The status each PUT to the bucket is answered with, in order; the last one repeats. Absent: 200. */
  putStatuses?: (number | 'network')[];
  /** Every PUT waits for this before it is answered — to count how many are waiting at once. */
  putHold?: Promise<void>;
  /** Force a reply on `…/complete`. */
  completeFailure?: { status: number; error: string; code?: string };
}

/** What a link of the platform's looks like: the address of a bucket, and a signature in it that must never be printed. */
const SIGNED = 'X-Amz-Signature=SIGNATURE_NEVER_PRINT_ME';

function platform(opts: PlatformOptions = {}) {
  const seen: Seen = {
    starts: [],
    resolves: [],
    results: [],
    resultCalls: [],
    events: [],
    discovered: [],
    files: [],
    order: [],
    asked: [],
    puts: [],
    completes: [],
    maxPuts: 0,
  };
  const known = opts.known ?? {};
  let linkCount = 0;
  let putsInFlight = 0;

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    // The bucket's, not the platform's: a file's body is its bytes, and the token is not for it.
    if (target.startsWith('https://bucket.test/')) {
      const sent = init?.body;
      const bytes = Buffer.isBuffer(sent) ? sent : Buffer.from(await (sent as Blob).arrayBuffer());
      seen.puts.push({ url: target, headers: init?.headers as Record<string, string>, bytes });
      putsInFlight += 1;
      seen.maxPuts = Math.max(seen.maxPuts, putsInFlight);
      await opts.putHold;
      putsInFlight -= 1;
      const planned = opts.putStatuses ?? [200];
      const status = planned[Math.min(seen.puts.length - 1, planned.length - 1)] as number | 'network';
      if (status === 'network') throw new TypeError(`fetch failed: getaddrinfo ENOTFOUND bucket.test ${target}`);
      return new Response(null, {
        status,
        ...(status >= 400 && opts.putRetryAfter !== undefined ? { headers: { 'retry-after': opts.putRetryAfter } } : {}),
      });
    }
    // A platform older than the bulk routes: the CLI falls back to one request per file.
    if (/\/v1\/files\/(uploads|complete|direct)-batch$/.test(target)) return new Response('404 Not Found', { status: 404 });
    const uploadsAt = /\/v1\/results\/([^/]+)\/files\/uploads$/.exec(target);
    if (uploadsAt) {
      const asked = JSON.parse(String(init?.body)) as { files: { name: string; contentType: string; size: number }[] };
      seen.asked.push({ url: target, files: asked.files });
      if (opts.uploadsMissing === true) return new Response('404 Not Found', { status: 404 });
      if (opts.uploadsFailure !== undefined && (opts.uploadsFailure.only === undefined || opts.uploadsFailure.only === asked.files[0]?.name)) {
        const { status, error, code } = opts.uploadsFailure;
        return json({ error, ...(code !== undefined ? { code } : {}) }, status);
      }
      const files = asked.files.map((f) => {
        if (opts.bucket === true) {
          linkCount += 1;
          return {
            id: `file-${linkCount}`,
            name: f.name,
            url: `https://bucket.test/results/${uploadsAt[1]}/file-${linkCount}?${SIGNED}`,
            method: 'PUT',
            headers: { 'content-type': f.contentType },
            expiresAt: '2026-10-10T12:00:00.000Z',
          };
        }
        // As the route answers without a bucket: what the database takes within its ceilings goes the old way.
        const type = f.contentType.split(';')[0]!.trim().toLowerCase();
        const takes = ['image/png', 'image/jpeg', 'image/webp', 'application/json', 'text/plain'].includes(type);
        const room = type.startsWith('image/') ? 2 * 1024 * 1024 : 512 * 1024;
        return takes && f.size <= room ? { name: f.name, direct: true } : { name: f.name, skipped: 'no_storage' };
      });
      return json({ files });
    }
    const completeAt = /\/v1\/files\/([^/]+)\/complete$/.exec(target);
    if (completeAt) {
      seen.completes.push(completeAt[1] as string);
      if (opts.completeFailure !== undefined) {
        const { status, error, code } = opts.completeFailure;
        return json({ error, ...(code !== undefined ? { code } : {}) }, status);
      }
      return json({ id: completeAt[1], storage: 'bucket' });
    }
    // Before the JSON below: a file's body is its bytes.
    if (/\/v1\/results\/[^/]+\/files\?name=/.test(target)) {
      const bytes = Buffer.from(init?.body as Uint8Array);
      seen.files.push({ url: target, headers: init?.headers as Record<string, string>, bytes });
      if (opts.fileMs !== undefined) await new Promise((resolve) => setTimeout(resolve, opts.fileMs));
      seen.order.push('file');
      if (opts.filesFailure !== undefined) return json({ error: opts.filesFailure.error }, opts.filesFailure.status);
      return json({ id: `f-${seen.files.length}`, size: bytes.length }, 201);
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    if (target.endsWith('/v1/test-cases/resolve')) {
      const keys = body['keys'] as KeyRef[];
      seen.resolves.push({ keys });
      return json({
        results: keys.map((k) => ({ key: k, testCaseId: known[`${k.kind}:${k.value}`] ?? known[k.value] ?? null, matchedKind: null })),
      });
    }
    if (target.endsWith('/v1/runs')) {
      seen.starts.push({ body });
      if (opts.refuseConfiguration === true && body['configuration'] !== undefined) {
        return json({ error: 'the run configuration is over the 1 MiB a run keeps: name the expected cases by testCaseId, or send fewer of them per run' }, 413);
      }
      const status = opts.startStatus ?? 201;
      const described =
        opts.storesDescription === false
          ? {}
          : {
              title: body['title'] ?? null,
              environment: body['environment'] ?? null,
              labels: body['labels'] ?? null,
            };
      return json({ run: { id: 'r-1', ...described }, joined: status === 200 }, status);
    }
    const results = /\/v1\/runs\/([^/]+)\/results$/.exec(target);
    if (results) {
      const call = seen.resultCalls.push(Buffer.byteLength(String(init?.body ?? ''))) - 1;
      const fails =
        opts.failThrough !== undefined ? call <= opts.failThrough : opts.failCall === undefined || opts.failCall === call;
      if (fails && opts.resultsFailure === 'network') throw new TypeError('fetch failed');
      if (fails && opts.resultsFailure !== undefined) {
        const { error, quota, status } = opts.resultsFailure;
        return json({ error, ...(quota !== undefined ? { quota } : {}) }, status);
      }
      const list = body['results'] as Record<string, unknown>[];
      if (opts.refuseTargets === true && list.some((r) => 'targets' in r)) {
        return json({ error: "Unrecognized key(s) in object: 'targets'" }, 400);
      }
      if (opts.refuseFindings === true && list.some((r) => 'findings' in r)) {
        return json({ error: "Unrecognized key(s) in object: 'findings'" }, 400);
      }
      if (opts.refuseTraceUrl === true && list.some((r) => 'traceUrl' in r)) {
        return json({ error: "Unrecognized key(s) in object: 'traceUrl'" }, 400);
      }
      seen.results.push({ runId: results[1] as string, results: list });
      seen.order.push('results');
      // As the platform answers: a verdict per result, and an id for each one it stored.
      const items = list.map((r, index) => {
        const resultKey = String(r['resultKey']);
        return opts.duplicates?.includes(resultKey) === true
          ? { index, resultKey, status: 'duplicate' }
          : { index, resultKey, status: 'accepted', id: `id-${resultKey.split('#')[0]}` };
      });
      const accepted = items.filter((i) => i.status === 'accepted').length;
      return json({
        items,
        counts: { accepted, duplicate: list.length - accepted, conflict: 0, rejected: 0 },
      });
    }
    if (target.endsWith('/v1/review-items/discovered')) {
      if (opts.discoverFailure !== undefined) {
        return json({ error: opts.discoverFailure.error }, opts.discoverFailure.status);
      }
      seen.discovered.push({ body });
      const offered = body['discovered'] as { keys: KeyRef[] }[];
      return json({
        results: offered.map((d, i) => {
          // As the platform answers: a test is named by its highest-ranked key, not by the first one sent (cli#156).
          const key = [...d.keys].sort((a, b) => RANK.indexOf(a.kind!) - RANK.indexOf(b.kind!))[0]!;
          const outcome = opts.discoverOutcomes?.[i] ?? 'queued';
          // A `created` answer names the new case.
          return { key, outcome, ...(outcome === 'created' ? { id: `tc-new-${key.value}` } : {}) };
        }),
      });
    }
    const events = /\/v1\/runs\/([^/]+)\/events$/.exec(target);
    if (events) {
      seen.events.push({ runId: events[1] as string, body });
      seen.order.push(`event:${String(body['event'])}`);
      if (opts.eventsFailure !== undefined) return json({ error: opts.eventsFailure.error }, opts.eventsFailure.status);
      return json({
        run: { id: events[1] },
        changed: true,
        ...(opts.detached !== undefined ? { detached: opts.detached } : {}),
        ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
      });
    }
    return json({ error: `unexpected ${target}` }, 500);
  }) as unknown as typeof fetch;

  return { seen, fetchImpl };
}

const result = (id: string, over: Partial<PendingResult> = {}): PendingResult => ({
  resultKey: `${id}#0`,
  keys: [{ kind: 'playwright-id', value: id }],
  source: 'playwright',
  rawStatus: 'passed',
  ...over,
});

function config(fetchImpl: typeof fetch, over: Partial<ReporterConfig> = {}): ReporterConfig {
  const log: string[] = [];
  const cfg: ReporterConfig = {
    apiUrl: 'https://api.test',
    token: TOKEN,
    fallbackPath: path.join(dir, 'pending.jsonl'),
    fetchImpl,
    log: (line) => log.push(line),
    ...over,
  };
  return Object.assign(cfg, { __log: log }) as ReporterConfig;
}
const logOf = (cfg: ReporterConfig): string[] => (cfg as unknown as { __log: string[] }).__log;

describe('startRun — joining one run (AC-02)', () => {
  it('declares schema 2 and the shared key', async () => {
    const { seen, fetchImpl } = platform();
    await startRun(config(fetchImpl, { externalKey: 'ci-42' }));

    expect(seen.starts[0]?.body['schemaVersion']).toBe(2);
    expect(seen.starts[0]?.body['externalKey']).toBe('ci-42');
  });

  it('knows it created the run when the platform says 201', async () => {
    const { fetchImpl } = platform({ startStatus: 201 });
    const run = await startRun(config(fetchImpl));

    expect(run.runId).toBe('r-1');
    expect(run.joined).toBe(false);
  });

  it('knows it joined an existing run when the platform says 200', async () => {
    const { fetchImpl } = platform({ startStatus: 200 });
    const run = await startRun(config(fetchImpl));

    expect(run.runId).toBe('r-1');
    expect(run.joined).toBe(true);
  });

  it('sends every shard results to the one run id', async () => {
    const { seen, fetchImpl } = platform({ startStatus: 200, known: { a: 'tc-a' } });
    for (let i = 0; i < 4; i += 1) {
      const run = await startRun(config(fetchImpl, { externalKey: 'ci-42' }), [
        [{ kind: 'playwright-id', value: 'a' }],
      ]);
      await run.add(result('a'));
      await run.flush();
    }

    expect(seen.results.map((r) => r.runId)).toEqual(['r-1', 'r-1', 'r-1', 'r-1']);
  });
});

describe('startRun — what the run intended to run (AC-09)', () => {
  // Found on beta, not in a unit test: the platform can only count an entry it can identify, so an
  // expected list of raw keys produced an empty `notRun` while every result landed correctly — a
  // crashed shard would have read exactly like a green run.
  it('names the case each test resolved to, so the platform can count what never ran', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b' } });
    await startRun(config(fetchImpl), [
      [{ kind: 'playwright-id', value: 'a' }],
      [{ kind: 'playwright-id', value: 'b' }],
    ]);

    const configuration = seen.starts[0]?.body['configuration'] as {
      expected: { testCaseId?: string }[];
    };
    expect(configuration.expected.map((e) => e.testCaseId)).toEqual(['tc-a', 'tc-b']);
  });

  it('looks the tests up before it starts the run, not after', async () => {
    const order: string[] = [];
    const { fetchImpl } = platform({ known: { a: 'tc-a' } });
    const spy = (async (url: string | URL | Request, init?: RequestInit) => {
      order.push(String(url).replace('https://api.test', ''));
      return fetchImpl(url as string, init);
    }) as unknown as typeof fetch;
    await startRun(config(spy), [[{ kind: 'playwright-id', value: 'a' }]]);

    expect(order).toEqual(['/v1/test-cases/resolve', '/v1/runs']);
  });

  it('still declares a test it could not identify, rather than dropping it', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' } });
    await startRun(config(fetchImpl), [
      [{ kind: 'playwright-id', value: 'a' }],
      [{ kind: 'playwright-id', value: 'orphan' }],
    ]);

    const configuration = seen.starts[0]?.body['configuration'] as {
      expected: { testCaseId?: string; externalKey?: KeyRef }[];
    };
    expect(configuration.expected).toHaveLength(2);
    expect(configuration.expected[1]?.externalKey?.value).toBe('orphan');
  });

  it('omits the configuration entirely when the runner does not know its tests', async () => {
    const { seen, fetchImpl } = platform();
    await startRun(config(fetchImpl));

    expect(seen.starts[0]?.body['configuration']).toBeUndefined();
  });
});

describe('findings on a result', () => {
  const sent = (seen: Seen) => seen.results.flatMap((r) => r.results);
  const FOUND = { items: [{ kind: 'console' as const, text: 'bad' }], omitted: 0 };
  const said = (cfg: ReporterConfig) => logOf(cfg).filter((l) => /does not take findings/.test(l));

  it('are sent to a platform that takes them, beside targets, in one request', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b' } });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a', { findings: FOUND, targets: ['notes_get'] }));
    await run.add(result('b'));
    await run.flush();

    expect(seen.resultCalls).toHaveLength(1);
    expect(sent(seen).map((r) => [r['findings'], r['targets']])).toEqual([[FOUND, ['notes_get']], [undefined, undefined]]);
    expect(sent(seen)[1]).not.toHaveProperty('findings');
    expect(said(cfg)).toHaveLength(0);
  });

  it('a platform without the field refuses the batch: it is sent again without them, every result lands with its targets, and no later batch carries them', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b', c: 'tc-c' }, refuseFindings: true });
    const cfg = config(fetchImpl, { batchSize: 2 });
    const run = await startRun(cfg);
    await run.add(result('a', { findings: FOUND, targets: ['notes_get'] }));
    await run.add(result('b'));
    await run.add(result('c', { findings: FOUND }));
    await run.flush();

    // The refused first try, its resend, then the second batch sent without them from the start.
    expect(seen.resultCalls).toHaveLength(3);
    expect(sent(seen).map((r) => r['resultKey'])).toEqual(['a#0', 'b#0', 'c#0']);
    for (const r of sent(seen)) expect(r).not.toHaveProperty('findings');
    expect(sent(seen)[0]?.['targets']).toEqual(['notes_get']);
    expect(fs.existsSync(cfg.fallbackPath as string)).toBe(false);
    expect(said(cfg)).toEqual(['plune: the platform does not take findings on a result yet — the results are sent without them.']);
  });

  it('a platform older than both fields: findings go first, then targets, and the result lands on the third try', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' }, refuseFindings: true, refuseTargets: true });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a', { findings: FOUND, targets: ['notes_get'] }));
    await run.flush();

    expect(seen.resultCalls).toHaveLength(3);
    expect(sent(seen)).toHaveLength(1);
    expect(sent(seen)[0]).not.toHaveProperty('findings');
    expect(sent(seen)[0]).not.toHaveProperty('targets');
    expect(fs.existsSync(cfg.fallbackPath as string)).toBe(false);
    expect(said(cfg)).toHaveLength(1);
    expect(logOf(cfg).filter((l) => /does not take targets/.test(l))).toHaveLength(1);
  });

  it('a 400 about something else: one resend without them, then the batch is kept in the fallback file, without them', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' }, resultsFailure: { status: 400, error: 'bad' } });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a', { findings: FOUND }));
    await run.flush();

    expect(seen.resultCalls).toHaveLength(2);
    const line = fs.readFileSync(cfg.fallbackPath as string, 'utf8');
    expect(line).toContain('a#0');
    expect(line).not.toContain('findings');
    // The resend was refused as well, so nothing says the field was the reason.
    expect(said(cfg)).toHaveLength(0);
  });

  it('a 400 that the resend does not cure says nothing about findings, and the next batch still carries them', async () => {
    const { seen, fetchImpl } = platform({
      known: { a: 'tc-a', b: 'tc-b' },
      resultsFailure: { status: 400, error: 'bad' },
      failThrough: 1,
    });
    const cfg = config(fetchImpl, { batchSize: 1 });
    const run = await startRun(cfg);
    await run.add(result('a', { findings: FOUND }));
    await run.add(result('b', { findings: FOUND }));
    await run.flush();

    // The first batch with and without its findings, both refused; then the second, as it is.
    expect(seen.resultCalls).toHaveLength(3);
    expect(sent(seen).map((r) => [r['resultKey'], r['findings']])).toEqual([['b#0', FOUND]]);
    expect(said(cfg)).toHaveLength(0);
    expect(fs.readFileSync(cfg.fallbackPath as string, 'utf8')).toContain('a#0');
  });

  it('a quota refusal (429) is not a refusal of the field: no resend, and the next batch keeps them', async () => {
    const { seen, fetchImpl } = platform({
      known: { a: 'tc-a', b: 'tc-b' },
      resultsFailure: { status: 429, error: 'results quota reached', quota: { kind: 'results', used: 10, limit: 10 } },
      failCall: 0,
    });
    const cfg = config(fetchImpl, { batchSize: 1 });
    const run = await startRun(cfg);
    await run.add(result('a', { findings: FOUND }));
    await run.add(result('b', { findings: FOUND }));
    await run.flush();

    expect(seen.resultCalls).toHaveLength(2);
    expect(sent(seen).map((r) => [r['resultKey'], r['findings']])).toEqual([['b#0', FOUND]]);
    expect(said(cfg)).toHaveLength(0);
  });

  it('a result kept in the fallback file carries none: a replay does not know what the platform takes', async () => {
    const { fetchImpl } = platform({ known: { a: 'tc-a' }, resultsFailure: { status: 422, error: 'refused' } });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a', { findings: FOUND }));
    await run.flush();

    const line = fs.readFileSync(cfg.fallbackPath as string, 'utf8');
    expect(line).toContain('a#0');
    expect(line).not.toContain('findings');
  });
});

// A list of expected tests over what a run keeps (1 MiB) refused the start, and every result of the run
// went to the fallback file, which CI deletes with the job: 9 512 results of the platform's own CI were lost that way.
describe('startRun — a list too large for the run does not cost the results', () => {
  const declared = [[{ kind: 'playwright-id' as const, value: 'a' }]];

  it('starts again without the list when the platform refuses the start as too large, and the results land', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' }, refuseConfiguration: true });
    const cfg = config(fetchImpl, { full: true });
    const run = await startRun(cfg, declared);
    await run.add(result('a'));
    await run.flush();

    expect(seen.starts).toHaveLength(2);
    expect(seen.starts[0]?.body['configuration']).toMatchObject({ full: true });
    // Without the list, and so without the full-run claim that travels with it.
    expect(seen.starts[1]?.body).not.toHaveProperty('configuration');
    expect(run.runId).toBe('r-1');
    expect(seen.results.map((r) => r.runId)).toEqual(['r-1']);
    expect(logOf(cfg).join('\n')).toMatch(/expected tests .*too large.* starting without it/);
  });

  it('does not start again for a refusal that is not about size', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' }, startStatus: 400 });
    const cfg = config(fetchImpl);
    await startRun(cfg, declared);

    expect(seen.starts).toHaveLength(1);
    expect(logOf(cfg).join('\n')).toMatch(/could not start the run/);
  });
});

describe('targets on a result', () => {
  const sent = (seen: Seen) => seen.results.flatMap((r) => r.results);

  it('are sent to a platform that takes them', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { targets: ['notes_get'] }));
    await run.add(result('b'));
    await run.flush();

    expect(sent(seen).map((r) => r['targets'])).toEqual([['notes_get'], undefined]);
    expect(sent(seen)[1]).not.toHaveProperty('targets');
  });

  it('a platform without the field refuses the batch: it is sent again without them, every result lands, and no later batch carries them', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b', c: 'tc-c' }, refuseTargets: true });
    const cfg = config(fetchImpl, { batchSize: 2 });
    const run = await startRun(cfg);
    await run.add(result('a', { targets: ['notes_get'] }));
    await run.add(result('b'));
    await run.add(result('c', { targets: ['read_ok'] }));
    await run.flush();

    // The refused first try, its resend, then the second batch sent without them from the start.
    expect(seen.resultCalls).toHaveLength(3);
    expect(sent(seen).map((r) => r['resultKey'])).toEqual(['a#0', 'b#0', 'c#0']);
    for (const r of sent(seen)) expect(r).not.toHaveProperty('targets');
    expect(fs.existsSync(cfg.fallbackPath as string)).toBe(false);
    expect(logOf(cfg).filter((l) => /does not take targets/.test(l))).toHaveLength(1);
  });

  it('a 400 about something else is not sent again when no result carries targets', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' }, resultsFailure: { status: 400, error: 'bad' } });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.flush();

    expect(seen.resultCalls).toHaveLength(1);
    expect(logOf(cfg).join('\n')).not.toMatch(/targets/);
  });

  it('a quota refusal (429) of a batch with targets is not a refusal of the field: no resend, and the next batch keeps them', async () => {
    const { seen, fetchImpl } = platform({
      known: { a: 'tc-a', b: 'tc-b' },
      resultsFailure: { status: 429, error: 'results quota reached', quota: { kind: 'results', used: 10, limit: 10 } },
      failCall: 0,
    });
    const cfg = config(fetchImpl, { batchSize: 1 });
    const run = await startRun(cfg);
    await run.add(result('a', { targets: ['notes_get'] }));
    await run.add(result('b', { targets: ['read_ok'] }));
    await run.flush();

    // The refused batch once, then the next one, still with its targets.
    expect(seen.resultCalls).toHaveLength(2);
    expect(sent(seen).map((r) => [r['resultKey'], r['targets']])).toEqual([['b#0', ['read_ok']]]);
    expect(logOf(cfg).join('\n')).not.toMatch(/does not take targets/);
  });

  it('a result kept in the fallback file carries none: a replay does not know what the platform takes', async () => {
    const { fetchImpl } = platform({ known: { a: 'tc-a' }, resultsFailure: { status: 422, error: 'refused' } });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a', { targets: ['notes_get'] }));
    await run.flush();

    const line = fs.readFileSync(cfg.fallbackPath as string, 'utf8');
    expect(line).toContain('a#0');
    expect(line).not.toContain('targets');
  });
});

describe('a trace link on a result', () => {
  const sent = (seen: Seen) => seen.results.flatMap((r) => r.results);
  const TRACE = 'https://langfuse.example.com/traces/1';

  it('is sent to a platform that takes it', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { traceUrl: TRACE }));
    await run.add(result('b'));
    await run.flush();

    expect(sent(seen).map((r) => r['traceUrl'])).toEqual([TRACE, undefined]);
    expect(sent(seen)[1]).not.toHaveProperty('traceUrl');
  });

  it('a platform without the field refuses the batch: it is sent again without the link, every result lands, and no later batch carries one', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b' }, refuseTraceUrl: true });
    const cfg = config(fetchImpl, { batchSize: 1 });
    const run = await startRun(cfg);
    await run.add(result('a', { traceUrl: TRACE }));
    await run.add(result('b', { traceUrl: TRACE }));
    await run.flush();

    expect(seen.resultCalls).toHaveLength(3);
    expect(sent(seen).map((r) => r['resultKey'])).toEqual(['a#0', 'b#0']);
    for (const r of sent(seen)) expect(r).not.toHaveProperty('traceUrl');
    expect(logOf(cfg).filter((l) => /does not take/.test(l))).toHaveLength(1);
  });
});

describe('a full run says so beside what it expects', () => {
  const declared = [[{ kind: 'playwright-id' as const, value: 'a' }]];

  it('sends `configuration.full` when the config claims it, and not otherwise', async () => {
    const claimed = platform({ known: { a: 'tc-a' } });
    await startRun(config(claimed.fetchImpl, { full: true }), declared);
    expect(claimed.seen.starts[0]?.body['configuration']).toMatchObject({ full: true });

    const plain = platform({ known: { a: 'tc-a' } });
    await startRun(config(plain.fetchImpl), declared);
    expect(plain.seen.starts[0]?.body['configuration']).not.toHaveProperty('full');
  });

  it('drops the claim when there is no list for it to be about', async () => {
    // A claim the platform cannot check against `expected` would be accepted and mean nothing —
    // not sending it is the honest shape, and the README says which commands the flag reaches.
    const { seen, fetchImpl } = platform();
    await startRun(config(fetchImpl, { full: true }));

    expect(seen.starts[0]?.body['configuration']).toBeUndefined();
  });

  it('tells the operator how many cases the finish detached, and stays quiet at zero', async () => {
    const some = platform({ known: { a: 'tc-a' }, detached: 3 });
    const loud = config(some.fetchImpl, { full: true });
    const session = await startRun(loud, declared);
    await session.add(result('a'));
    await session.finish();
    expect(logOf(loud)).toContain('plune: 3 test case(s) marked detached — this full run no longer reports them.');

    const none = platform({ known: { a: 'tc-a' }, detached: 0 });
    const quiet = config(none.fetchImpl, { full: true });
    const other = await startRun(quiet, declared);
    await other.add(result('a'));
    await other.finish();
    expect(logOf(quiet).some((line) => line.includes('detached'))).toBe(false);
  });
});

describe('resolution happens once per run, never per test (AC-10)', () => {
  const keys = (n: number): KeyRef[][] =>
    Array.from({ length: n }, (_, i) => [{ kind: 'playwright-id' as const, value: `t${i}` }]);

  it('asks once for a hundred and twenty tests', async () => {
    const { seen, fetchImpl } = platform({ known: Object.fromEntries(keys(120).map((k) => [k[0]?.value, 'tc'])) });
    const run = await startRun(config(fetchImpl), keys(120));
    for (const k of keys(120)) await run.add(result(k[0]?.value as string));
    await run.flush();

    expect(seen.resolves).toHaveLength(1);
  });

  it('splits into chunks the platform will accept, and no more', async () => {
    const { seen, fetchImpl } = platform();
    await startRun(config(fetchImpl), keys(700));

    expect(seen.resolves).toHaveLength(2);
    expect(seen.resolves[0]?.keys).toHaveLength(500);
    expect(seen.resolves[1]?.keys).toHaveLength(200);
  });
});

describe('a result with no case is not invented (AC-11)', () => {
  it('does not send it', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' } });
    const run = await startRun(config(fetchImpl), [
      [{ kind: 'playwright-id', value: 'a' }],
      [{ kind: 'playwright-id', value: 'orphan' }],
    ]);
    await run.add(result('a'));
    await run.add(result('orphan'));
    await run.flush();

    expect(seen.results[0]?.results.map((r) => r['testCaseId'])).toEqual(['tc-a']);
  });

  it('counts it and says so once', async () => {
    const { fetchImpl } = platform({ known: { a: 'tc-a' } });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg, [
      [{ kind: 'playwright-id', value: 'a' }],
      [{ kind: 'playwright-id', value: 'orphan' }],
    ]);
    await run.add(result('a'));
    await run.add(result('orphan'));
    await run.finish();

    expect(run.stats.unresolved).toBe(1);
    expect(logOf(cfg).filter((l) => l.includes('1')).length).toBeGreaterThan(0);
  });

  // The top rung of C2's ladder, and the one C1 already needs: a test that names its case outright
  // is not asking to be looked up. The platform makes the same distinction — `plune-id` is not one
  // of its external-key kinds, because it is what those kinds resolve to.
  it('asks nothing about a test that named its case', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { testCaseId: 'tc-named', keys: [] }));
    await run.flush();

    expect(seen.resolves).toHaveLength(0);
    expect(seen.results[0]?.results[0]?.['testCaseId']).toBe('tc-named');
  });

  it('takes the first candidate that resolves, not the first candidate', async () => {
    const { seen, fetchImpl } = platform({ known: { 'tests/a.spec.ts#adds': 'tc-a' } });
    const run = await startRun(config(fetchImpl));
    await run.add(
      result('a', {
        keys: [
          { kind: 'playwright-id', value: 'unknown-id' },
          { kind: 'path-title', value: 'tests/a.spec.ts#adds' },
        ],
      }),
    );
    await run.flush();

    expect(seen.results[0]?.results[0]?.['testCaseId']).toBe('tc-a');
  });
});

describe('batching', () => {
  it('flushes as soon as the buffer reaches the batch size', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc', b: 'tc', c: 'tc' } });
    const run = await startRun(config(fetchImpl, { batchSize: 2 }));
    await run.add(result('a'));
    await run.add(result('b'));
    await run.add(result('c'));
    await run.flush();

    expect(seen.results.map((r) => r.results.length)).toEqual([2, 1]);
  });

  it('sends 500 results to a call when nothing is said, the platform’s ceiling', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `t${i}`);
    const { seen, fetchImpl } = platform({ known: Object.fromEntries(ids.map((id) => [id, 'tc'])) });
    const run = await startRun(config(fetchImpl));
    for (const id of ids) await run.add(result(id));
    await run.flush();

    expect(seen.results.map((r) => r.results.length)).toEqual([500, 1]);
    expect(run.stats).toMatchObject({ accepted: 501, deferred: 0 });
  });

  it('takes PLUNE_BATCH_SIZE over the default, and never more than 500', async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `t${i}`);
    const known = Object.fromEntries(ids.map((id) => [id, 'tc']));
    vi.stubEnv('PLUNE_BATCH_SIZE', '2');
    try {
      const { seen, fetchImpl } = platform({ known });
      const run = await startRun(config(fetchImpl));
      for (const id of ids) await run.add(result(id));
      await run.flush();
      expect(seen.results.map((r) => r.results.length)).toEqual([2, 2, 1]);
    } finally {
      vi.unstubAllEnvs();
    }
    const big = Array.from({ length: 501 }, (_, i) => `u${i}`);
    const capped = platform({ known: Object.fromEntries(big.map((id) => [id, 'tc'])) });
    const run = await startRun(config(capped.fetchImpl, { batchSize: 9999 }));
    for (const id of big) await run.add(result(id));
    await run.flush();
    expect(capped.seen.results.map((r) => r.results.length)).toEqual([500, 1]);
  });

  it('sends nothing at all for a run with no tests', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.flush();

    expect(seen.results).toHaveLength(0);
  });
});

describe('a batch is packed by bytes as well as by count', () => {
  const BATCH_BYTES = 8 * 1024 * 1024;
  const failed = (id: string, bytes: number): PendingResult => result(id, { rawStatus: 'failed', errorContext: 'x'.repeat(bytes) });
  const known = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, `tc-${i}`]));
  const many = (bytes: number): PendingResult[] => Array.from({ length: 100 }, (_, i) => failed(`t${i}`, bytes));

  async function report(results: PendingResult[], opts: PlatformOptions = {}) {
    const p = platform({ known: known(results.length), ...opts });
    const cfg = config(p.fetchImpl);
    const run = await startRun(cfg);
    for (const r of results) await run.add(r);
    await run.finish();
    return { ...p, run, cfg };
  }
  const fallbackLines = (cfg: ReporterConfig): { results: unknown[] }[] =>
    fs
      .readFileSync(cfg.fallbackPath as string, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { results: unknown[] });

  it('sends 100 results of 256 KB in 4 calls, none over 8 MiB', async () => {
    const { seen, run } = await report(many(256 * 1024));
    expect(seen.resultCalls).toHaveLength(4);
    expect(Math.max(...seen.resultCalls)).toBeLessThanOrEqual(BATCH_BYTES);
    expect(run.stats).toMatchObject({ accepted: 100, deferred: 0 });
  });

  it('sends 100 results of 512 KB in no more than 7 calls', async () => {
    const { seen, run } = await report(many(512 * 1024));
    expect(seen.resultCalls.length).toBeLessThanOrEqual(7);
    expect(Math.max(...seen.resultCalls)).toBeLessThanOrEqual(BATCH_BYTES);
    expect(run.stats).toMatchObject({ accepted: 100, deferred: 0 });
  });

  it('sends an ordinary run in the one call it took before', async () => {
    const { seen } = await report(Array.from({ length: 100 }, (_, i) => (i < 10 ? failed(`t${i}`, 2_000) : result(`t${i}`))));
    expect(seen.resultCalls).toHaveLength(1);
  });

  it('sends a result bigger than a batch on its own, and never an empty call before it', async () => {
    const { seen, run } = await report([failed('t0', 9 * 1024 * 1024), failed('t1', 1_000), failed('t2', 9 * 1024 * 1024)]);
    expect(seen.results.map((r) => r.results.length)).toEqual([1, 1, 1]);
    expect(run.stats.accepted).toBe(3);
  });

  it('holds a body of exactly 8 MiB to one call, and one byte more to two', async () => {
    // Three results, so the commas between them count as well as the envelope around them.
    const probe = await report([failed('t0', 1), failed('t1', 1), failed('t2', 1)]);
    const fixed = probe.seen.resultCalls[0]! - 3; // everything in that body but the three texts
    const split = async (extra: number) => {
      const third = Math.floor((BATCH_BYTES - fixed) / 3);
      const last = BATCH_BYTES - fixed - 2 * third + extra;
      return (await report([failed('t0', third), failed('t1', third), failed('t2', last)])).seen.resultCalls;
    };
    expect(await split(0)).toEqual([BATCH_BYTES]);
    expect(await split(1)).toHaveLength(2);
  });

  it('defers only the batch refused for its size, delivers the rest, and "plune run report" sends it again', async () => {
    const { seen, run, cfg } = await report(many(256 * 1024), { resultsFailure: { status: 413, error: 'request body too large' }, failCall: 1 });
    expect(seen.resultCalls).toHaveLength(4);
    const refused = 100 - run.stats.accepted;
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(100);
    expect(run.stats.deferred).toBe(refused);
    expect(fallbackLines(cfg).map((line) => line.results.length)).toEqual([refused]);

    const again = platform({ known: known(100) });
    const replay = await handleRunReport({
      file: cfg.fallbackPath as string,
      apiUrl: 'https://api.test',
      token: TOKEN,
      fetchImpl: again.fetchImpl,
      write: () => {},
    });
    expect(replay).toEqual({ batches: 1, sent: refused, failed: 0 });
    expect(again.seen.results.map((r) => r.results.length)).toEqual([refused]);
  });

  it('after a refused token sends nothing more, and keeps each batch left on a line a replay can send', async () => {
    const { seen, run, cfg } = await report(many(256 * 1024), { resultsFailure: { status: 401, error: 'unauthorized' }, failCall: 1 });
    expect(seen.resultCalls).toHaveLength(2);
    expect(run.stats.deferred).toBe(100 - run.stats.accepted);
    const lines = fallbackLines(cfg);
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(Buffer.byteLength(JSON.stringify({ results: line.results }))).toBeLessThanOrEqual(BATCH_BYTES);
  });
});

/**
 * A server that refuses as the platform does, by the
 * bytes that arrive (`hono/body-limit`): 10 MiB on `POST /v1/runs` and `…/results`, 512 KiB on every
 * other write, 500 results a batch — Plune `src/server/middleware/body-limit.ts` and
 * `src/server/results/v1-routes.ts`. Over a real socket, so what is measured is what was sent.
 */
describe('the worst run arrives whole against the platform’s ceilings', () => {
  const BULK = /^POST \/v1\/runs(?:\/[^/]+\/results)?$/;

  /**
   * The run through the transport that ships — `node:http`, which nothing else here exercises for a
   * whole run — so `fetch` must not be touched at all.
   */
  async function deliver(worst: PendingResult[]): Promise<{ calls: string[]; run: Awaited<ReturnType<typeof startRun>>; cfg: ReporterConfig }> {
    const calls: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const route = `${req.method} ${req.url}`;
        calls.push(route);
        const reply = (status: number, payload: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const raw = Buffer.concat(chunks);
        const ceiling = BULK.test(route) ? 10 * 1024 * 1024 : 512 * 1024;
        if (raw.length > ceiling) return reply(413, { error: `request body too large — this route accepts at most ${ceiling} bytes` });
        const body = JSON.parse(raw.length === 0 ? '{}' : raw.toString('utf8')) as { keys?: KeyRef[]; results?: unknown[] };
        if (route === 'POST /v1/runs') return reply(201, { run: { id: 'r-1' }, joined: false });
        if (route === 'POST /v1/test-cases/resolve') {
          return reply(200, { results: (body.keys ?? []).map((key) => ({ key, testCaseId: `tc-${key.value}`, matchedKind: null })) });
        }
        if (route.endsWith('/results')) {
          const list = body.results ?? [];
          if (list.length > 500) return reply(400, { error: 'results: at most 500 a batch' });
          return reply(200, { items: [], counts: { accepted: list.length, duplicate: 0, conflict: 0, rejected: 0 } });
        }
        if (route.endsWith('/events')) return reply(200, { run: { id: 'r-1' }, changed: true });
        return reply(500, { error: `unexpected ${route}` });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const viaFetch = vi.spyOn(globalThis, 'fetch');
    try {
      const { port } = server.address() as AddressInfo;
      const cfg = config(fetch, { apiUrl: `http://127.0.0.1:${port}` });
      delete cfg.fetchImpl;
      const run = await startRun(cfg, worst.map((r) => r.keys));
      for (const r of worst) await run.add(r);
      await run.finish();
      expect(viaFetch).not.toHaveBeenCalled();
      return { calls, run, cfg };
    } finally {
      viaFetch.mockRestore();
      server.close();
    }
  }

  it('100 failures of 256 KB each: all accepted, none deferred or rejected, in at most 10 calls', async () => {
    const worst = Array.from({ length: 100 }, (_, i) => result(`t${i}`, { rawStatus: 'failed', errorContext: 'x'.repeat(256 * 1024) }));
    const { calls, run, cfg } = await deliver(worst);

    expect(run.stats).toMatchObject({ accepted: 100, deferred: 0, rejected: 0 });
    expect(calls.length).toBeLessThanOrEqual(10);
    expect(fs.existsSync(cfg.fallbackPath as string)).toBe(false);
  });

  // A text as long as any, cut to the limit, full of what JSON writes in two bytes —
  // a `toEqual` diff of a Windows path, CRLF-ended. Cut by its raw bytes it weighed a quarter more in
  // the batch, and the run took 12 calls.
  it('100 failures whose text is cut to the limit and full of quotes, backslashes and CRLF: the same', async () => {
    const line = '+     "path": "C:\\\\Users\\\\runner\\\\work\\\\shop\\\\e2e\\\\fixtures\\\\order.json",\r';
    const attempt: FailedAttempt = {
      status: 'failed',
      errors: [{ text: ['Error: expect(received).toEqual(expected) // deep equality\r', ...Array.from({ length: 12_000 }, () => line)].join('\n') }],
      steps: [],
      attachments: [],
      testFile: '/repo/e2e/cart.spec.ts',
      repoRoot: '/repo',
    };
    const errorContext = errorContextOf(attempt, '/home/ci-user');
    const failure = failureOf(attempt, '/home/ci-user');
    const worst = Array.from({ length: 100 }, (_, i) => result(`t${i}`, { rawStatus: 'failed', errorContext, ...(failure !== undefined ? { failure } : {}) }));
    const { calls, run, cfg } = await deliver(worst);

    expect(run.stats).toMatchObject({ accepted: 100, deferred: 0, rejected: 0 });
    expect(calls.length).toBeLessThanOrEqual(10);
    expect(fs.existsSync(cfg.fallbackPath as string)).toBe(false);
  });

  // A 40 KB first line travelled twice — in the text, which keeps it, and as the headline — and 14
  // such results filled a batch where 15 must: 11 calls. The headline past 8 KB is left out.
  it('100 failures whose first line is 40 KB and whose text is at the limit: the same', async () => {
    const attempt: FailedAttempt = {
      status: 'failed',
      errors: [{ text: [`Error: ${'x'.repeat(40_000)}`, '    at /repo/e2e/cart.spec.ts:4:2', ...Array.from({ length: 8_000 }, () => 'y'.repeat(99))].join('\n') }],
      steps: [],
      attachments: [],
      testFile: '/repo/e2e/cart.spec.ts',
      repoRoot: '/repo',
    };
    const errorContext = errorContextOf(attempt, '/home/ci-user');
    const failure = failureOf(attempt, '/home/ci-user');
    const worst = Array.from({ length: 100 }, (_, i) => result(`t${i}`, { rawStatus: 'failed', errorContext, ...(failure !== undefined ? { failure } : {}) }));
    const { calls, run, cfg } = await deliver(worst);

    expect(run.stats).toMatchObject({ accepted: 100, deferred: 0, rejected: 0 });
    expect(calls.length).toBeLessThanOrEqual(10);
    expect(fs.existsSync(cfg.fallbackPath as string)).toBe(false);
  });
});

describe('the platform is not there (AC-05)', () => {
  it('defers the batch and lets the run carry on', async () => {
    const { fetchImpl } = platform({ known: { a: 'tc-a' }, resultsFailure: 'network' });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await expect(run.flush()).resolves.toBeUndefined();

    const lines = fs.readFileSync(cfg.fallbackPath as string, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(run.stats.deferred).toBe(1);
  });

  it('defers everything when the run itself could not be created', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.flush();
    await expect(run.finish()).resolves.toBeUndefined();

    expect(run.runId).toBeNull();
    expect(JSON.parse(fs.readFileSync(cfg.fallbackPath as string, 'utf8').trim())['runId']).toBeNull();
  });
});

/**
 * A batch the platform did not take is replayed by `plune run report`, which opens
 * a run for it when none was — and a run opened there is to be the run the reporter would have opened,
 * with the commit and branch it ran at. So the line says where the run came from.
 */
describe('a deferred line says where its run came from', () => {
  const meta = {
    runner: 'playwright',
    ciUrl: 'https://ci.test/runs/1',
    sha: 'abc123',
    branch: 'main',
  };
  const written = (cfg: ReporterConfig): Record<string, unknown>[] =>
    fs
      .readFileSync(cfg.fallbackPath as string, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  it('on a batch the platform refused', async () => {
    const { fetchImpl } = platform({ known: { a: 'tc-a' }, resultsFailure: 'network' });
    const cfg = config(fetchImpl, { meta });
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.flush();

    expect(written(cfg).map((line) => line['meta'])).toEqual([meta]);
  });

  it('on a run that never started, where the replay has to open one', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const cfg = config(fetchImpl, { meta });
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.flush();

    expect(written(cfg).map((line) => [line['runId'], line['meta']])).toEqual([[null, meta]]);
  });

  it('and has no `meta` when the run was given none', async () => {
    const { fetchImpl } = platform({ known: { a: 'tc-a' }, resultsFailure: 'network' });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.flush();

    expect(written(cfg)[0]).not.toHaveProperty('meta');
  });
});

/**
 * A job of a CI matrix names its combination in `PLUNE_CONFIGURATION`, and every
 * results batch carries it; the platform finds the combination in the run or appends it. Without the
 * variable a batch is exactly what it was.
 */
describe('every batch names the combination the job runs', () => {
  afterEach(() => vi.unstubAllEnvs());
  const named = { Browser: 'Chrome', 'Operating system': 'Windows' };
  /** The bodies posted to `…/results`, refused ones included, as they went. */
  function recording(fetchImpl: typeof fetch) {
    const bodies: Record<string, unknown>[] = [];
    const spy = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/results')) bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return fetchImpl(url, init);
    }) as unknown as typeof fetch;
    return { bodies, spy };
  }

  it('sends PLUNE_CONFIGURATION beside the results of every batch', async () => {
    vi.stubEnv('PLUNE_CONFIGURATION', 'Browser=Chrome;Operating system=Windows');
    const { fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b', c: 'tc-c' } });
    const { bodies, spy } = recording(fetchImpl);
    const run = await startRun(config(spy, { batchSize: 2 }));
    for (const id of ['a', 'b', 'c']) await run.add(result(id));
    await run.flush();

    expect(bodies.map((b) => b['configuration'])).toEqual([named, named]);
    expect(run.stats.accepted).toBe(3);
  });

  it('sends a batch of results and nothing else when the variable is not set', async () => {
    vi.stubEnv('PLUNE_CONFIGURATION', '');
    const { fetchImpl } = platform({ known: { a: 'tc-a' } });
    const { bodies, spy } = recording(fetchImpl);
    const run = await startRun(config(spy));
    await run.add(result('a'));
    await run.flush();

    expect(bodies.map((b) => Object.keys(b))).toEqual([['results']]);
  });

  it('refuses a variable it cannot read before anything is sent', async () => {
    vi.stubEnv('PLUNE_CONFIGURATION', 'Browser');
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response('{}', { status: 500 });
    }) as unknown as typeof fetch;

    await expect(startRun(config(fetchImpl))).rejects.toThrow('PLUNE_CONFIGURATION: "Browser" has no "="');
    expect(calls).toEqual([]);
  });

  // What a replay passes for a line that recorded none: the platform takes a combination of one group or more.
  it('sends none for a stated `{}`, and then reads no variable, a typo in it included', async () => {
    vi.stubEnv('PLUNE_CONFIGURATION', 'Browser');
    const { fetchImpl } = platform({ known: { a: 'tc-a' } });
    const { bodies, spy } = recording(fetchImpl);
    const run = await startRun(config(spy, { configuration: {} }));
    await run.add(result('a'));
    await run.flush();

    expect(bodies.map((b) => Object.keys(b))).toEqual([['results']]);
  });

  it('says the platform’s 422 as it came, and keeps the batch with its combination for the replay', async () => {
    const error = "this run's combinations are of the groups Browser, Operating system — a batch names exactly these, this one names Browser";
    vi.stubEnv('PLUNE_CONFIGURATION', 'Browser=Chrome');
    const { fetchImpl } = platform({ known: { a: 'tc-a' }, resultsFailure: { status: 422, error } });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.flush();

    expect(logOf(cfg)).toContain(`plune: could not send results (${error}).`);
    expect(run.stats.deferred).toBe(1);
    const line = JSON.parse(fs.readFileSync(cfg.fallbackPath as string, 'utf8').trim()) as Record<string, unknown>;
    expect(line['configuration']).toEqual({ Browser: 'Chrome' });
  });
});

/**
 * plune-ai/cli#45. A reporter that cannot reach the platform writes one line per batch, and `plune run
 * report` used to open a run for every one of them: a run of 24 tests at a batch of 10 became three open
 * runs. The lines of one session are told apart from another's by a marker that session makes for itself.
 */
describe('every line a session defers carries its marker (cli#45)', () => {
  /** Offline from the first call — no token — so the lines are written without a request being made. */
  async function defers(...ids: string[]): Promise<Record<string, unknown>[]> {
    const cfg = config(platform().fetchImpl, { token: '', batchSize: 1 });
    const run = await startRun(cfg);
    for (const id of ids) await run.add(result(id));
    await run.flush();
    return fs
      .readFileSync(cfg.fallbackPath as string, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it('the same marker on every batch of one session', async () => {
    const lines = await defers('a', 'b', 'c');

    expect(lines).toHaveLength(3);
    const [marker] = lines.map((line) => line['session']);
    expect(typeof marker).toBe('string');
    expect(marker).not.toBe('');
    expect(lines.map((line) => line['session'])).toEqual([marker, marker, marker]);
  });

  it('another marker for another session, even in the same file', async () => {
    const [first] = await defers('a');
    // The file is the test's own and the second session appends to it: its line is the last.
    const second = (await defers('a')).at(-1);

    expect(second?.['session']).toEqual(expect.any(String));
    expect(second?.['session']).not.toBe(first?.['session']);
  });
});

describe('a refused token stops the asking (AC-06)', () => {
  it('says what to do once, and never calls again', async () => {
    const { seen, fetchImpl } = platform({
      known: { a: 'tc', b: 'tc' },
      resultsFailure: { status: 401, error: 'unauthorized' },
    });
    const cfg = config(fetchImpl, { batchSize: 1 });
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.add(result('b'));
    await run.finish();

    expect(logOf(cfg).filter((l) => l.includes('plune login'))).toHaveLength(1);
    // The line names the address that refused: a token works only where it was issued.
    expect(logOf(cfg).find((l) => l.includes('plune login'))).toContain('The address that refused it is https://api.test.');
    expect(seen.events).toHaveLength(0);
  });
});

/**
 * The line both roads end on names what did not reach Plune in the words the import's own
 * summary uses, and in GitHub Actions says it once more where a run's annotations show it.
 */
describe('the summary says what was not delivered', () => {
  beforeEach(() => vi.stubEnv('GITHUB_ACTIONS', ''));
  afterEach(() => vi.unstubAllEnvs());

  async function reportOne(opts: PlatformOptions): Promise<ReporterConfig> {
    const { fetchImpl } = platform({ known: { a: 'tc-a', b: 'tc-b' }, ...opts });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.add(result('b', { resultKey: 'b#0' }));
    await run.finish();
    return cfg;
  }

  it('names it as not delivered, beside the file it went to', async () => {
    const cfg = await reportOne({ resultsFailure: { status: 413, error: 'request body too large' } });
    expect(logOf(cfg).at(-1)).toBe(`plune: 0 accepted · 2 not delivered — written to ${cfg.fallbackPath}`);
    expect(logOf(cfg).some((l) => l.startsWith('::warning::'))).toBe(false);
  });

  it('in GitHub Actions warns once on the same output, and not at all when everything arrived', async () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    const refused = await reportOne({ resultsFailure: { status: 413, error: 'request body too large' } });
    expect(logOf(refused).filter((l) => l.startsWith('::warning::'))).toEqual([
      "::warning::2 result(s) were not delivered to Plune — see the reporting step's log.",
    ]);

    const delivered = await reportOne({});
    expect(logOf(delivered).at(-1)).toBe('plune: 2 accepted');
    expect(logOf(delivered).some((l) => l.startsWith('::warning::'))).toBe(false);
  });
});

/**
 * A success the client cannot read — a proxy's page answering 200, a body with no
 * counts — used to throw out of `add`: the adapter lost the batch and said "reporting stopped", and
 * `plune run import` ended non-zero. It is a batch not delivered, like any other refusal.
 */
describe('a success the client cannot read is a batch not delivered', () => {
  it.each([
    ['a page instead of JSON', () => new Response('<html>signed in</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    ['JSON without counts', () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })],
  ])('defers it on %s, and the run still closes', async (_label, answer) => {
    const p = platform({ known: { a: 'tc-a', b: 'tc-b' } });
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) =>
      /\/results$/.test(String(url)) ? answer() : p.fetchImpl(url, init)) as unknown as typeof fetch;
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.add(result('b', { resultKey: 'b#0' }));

    await expect(run.finish()).resolves.toBeUndefined();

    expect(run.stats).toMatchObject({ accepted: 0, deferred: 2 });
    expect(p.seen.events).toHaveLength(1);
    expect(logOf(cfg).some((l) => l.startsWith('plune: could not send results'))).toBe(true);
  });

  // The same for the other calls — JSON that lacks what the core reads.
  const answering = (route: RegExp, body: string, p: ReturnType<typeof platform>) =>
    (async (url: string | URL | Request, init?: RequestInit) =>
      route.test(String(url))
        ? new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
        : p.fetchImpl(url, init)) as unknown as typeof fetch;

  it.each([
    ['the lookup', 'null', /\/v1\/test-cases\/resolve$/],
    ['the lookup', '{}', /\/v1\/test-cases\/resolve$/],
    ['the lookup', '{"results": [{}]}', /\/v1\/test-cases\/resolve$/],
    ['the lookup', '{"results": [null]}', /\/v1\/test-cases\/resolve$/],
    ['the start', 'null', /\/v1\/runs$/],
    ['the start', '{}', /\/v1\/runs$/],
    ['a batch', '{"counts": null}', /\/results$/],
    ['a batch', '{"counts": {}}', /\/results$/],
    ['a batch', '{"counts": {"accepted": "2"}}', /\/results$/],
  ])('defers the results when %s answers %s', async (_label, body, route) => {
    const p = platform({ known: { a: 'tc-a', b: 'tc-b' } });
    const cfg = config(answering(route, body, p));
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.add(result('b', { resultKey: 'b#0' }));

    await expect(run.finish()).resolves.toBeUndefined();
    expect(run.stats).toMatchObject({ accepted: 0, deferred: 2 });
  });

  it('closes the run when the close answers null', async () => {
    const p = platform({ known: { a: 'tc-a' } });
    const cfg = config(answering(/\/events$/, 'null', p));
    const run = await startRun(cfg);
    await run.add(result('a'));

    await expect(run.finish()).resolves.toBeUndefined();
    expect(run.stats).toMatchObject({ accepted: 1, deferred: 0 });
  });

  // The review queue too — the offer threw out of `finish`, and the run stayed open.
  it.each([
    ['null', 1],
    ['{}', 1],
    ['{"results": [null]}', 0],
  ])('closes the run when the review queue answers %s, with %i test(s) left unoffered', async (body, unoffered) => {
    const p = platform();
    const cfg = config(answering(/\/v1\/review-items\/discovered$/, body, p), { offerDiscovered: true });
    const run = await startRun(cfg);
    await run.add(result('pw-1', { title: 'cart › adds an item', specRef: 'e2e/checkout.spec.ts:12' }));

    await expect(run.finish()).resolves.toBeUndefined();
    expect(run.stats).toMatchObject({ offered: 0, unoffered });
    expect(p.seen.events).toHaveLength(1);
  });
});

describe('a closed run is a configuration mistake, not a blip (AC-07)', () => {
  it('names the cause and defers', async () => {
    const { fetchImpl } = platform({
      known: { a: 'tc' },
      resultsFailure: { status: 409, error: "run 'r-1' is closed to new results" },
    });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.flush();

    expect(logOf(cfg).join('\n')).toContain('closed');
    expect(run.stats.deferred).toBe(1);
  });
});

/**
 * The tests a run found no case for are named on its close, so the platform can show «a test with no case»
 * (plune-ai/cli#472). Only what the platform answered: a lookup that never came back is «not known», not «no case».
 */
describe('the close names the tests that found no case', () => {
  it('two tests with no case: the finish carries both names', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { title: 'cart adds an item' }));
    await run.add(result('x', { title: 'checkout pays' }));
    await run.add(result('y', { title: 'login fails' }));
    await run.finish();

    expect(seen.events[0]?.body).toEqual({ event: 'finish', unmatched: ['checkout pays', 'login fails'] });
  });

  it('two tests of one name give the name once, in the order it was first seen', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.add(result('x', { title: 'same name' }));
    await run.add(result('z', { title: 'other' }));
    await run.add(result('y', { title: 'same name' }));
    await run.finish();

    expect(seen.events[0]?.body['unmatched']).toEqual(['same name', 'other']);
  });

  it('a test with no title is not named: there is nothing to show', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.add(result('x'));
    await run.add(result('y', { title: 'named' }));
    await run.finish();

    expect(seen.events[0]?.body['unmatched']).toEqual(['named']);
  });

  it('a long name is cut, as the review queue cuts it', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.add(result('x', { title: 'n'.repeat(1000) }));
    await run.finish();

    const [name] = seen.events[0]?.body['unmatched'] as string[];
    expect(name!.length).toBeLessThanOrEqual(300);
  });

  it('every test found its case: the finish says so with an empty list', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { title: 'cart adds an item' }));
    await run.finish();

    expect(seen.events[0]?.body).toEqual({ event: 'finish', unmatched: [] });
  });

  it('a lookup that did not answer names nothing, and does not claim every test had a case', async () => {
    const p = platform({ known: { a: 'tc-a' } });
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) =>
      /\/v1\/test-cases\/resolve$/.test(String(url))
        ? new Response('null', { status: 200, headers: { 'content-type': 'application/json' } })
        : p.fetchImpl(url, init)) as unknown as typeof fetch;
    const run = await startRun(config(fetchImpl));
    await run.add(result('x', { title: 'checkout pays' }));
    await run.finish();

    expect(run.stats.deferred).toBe(1);
    expect(p.seen.events[0]?.body).toEqual({ event: 'finish' });
  });

  it('a test with no case and no title leaves the list out: an empty one would say every test had a case', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { title: 'cart adds an item' }));
    await run.add(result('x'));
    await run.finish();

    expect(seen.events[0]?.body).toEqual({ event: 'finish' });
  });

  it('one test found its case and the lookup of another did not answer: no empty list', async () => {
    const p = platform({ known: { a: 'tc-a' } });
    let lookups = 0;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) =>
      /\/v1\/test-cases\/resolve$/.test(String(url)) && ++lookups === 2
        ? new Response('null', { status: 200, headers: { 'content-type': 'application/json' } })
        : p.fetchImpl(url, init)) as unknown as typeof fetch;
    const run = await startRun(config(fetchImpl, { batchSize: 1 }));
    await run.add(result('a', { title: 'cart adds an item' }));
    await run.add(result('x', { title: 'checkout pays' }));
    await run.finish();

    expect(run.stats).toMatchObject({ accepted: 1, deferred: 1 });
    expect(p.seen.events[0]?.body).toEqual({ event: 'finish' });
  });

  it('a process that closes the run for others sends the names it was given, each once, instead of its own', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    expect(run.unmatched()).toEqual({});
    await run.finish(undefined, { unmatched: ['checkout pays', 'login fails', 'checkout pays'] });

    expect(seen.events[0]?.body).toEqual({ event: 'finish', unmatched: ['checkout pays', 'login fails'] });
  });

  it('says what it knows about the tests with no case, as its close would send it', async () => {
    const { fetchImpl } = platform({ known: { a: 'tc-a' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { title: 'cart adds an item' }));
    await run.add(result('x', { title: 'checkout pays' }));
    await run.flush();

    expect(run.unmatched()).toEqual({ unmatched: ['checkout pays'] });
  });

  it('a run with no results says nothing about them', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.finish();

    expect(seen.events[0]?.body).toEqual({ event: 'finish' });
  });
});

describe('who closes the run (AC-03, AC-08)', () => {
  it('finish sends the lifecycle event', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.finish();

    expect(seen.events[0]?.body['event']).toBe('finish');
  });

  it('finishing twice is not an error', async () => {
    const { fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.finish();
    await expect(run.finish()).resolves.toBeUndefined();
  });

  /**
   * The verdict a release gate is made on: the platform freezes it into the run at `finish` and
   * answers the event with it. The session hands it back as it came — deciding what it means is the gate's.
   */
  describe('finish hands back the summary the platform froze', () => {
    const frozen = { counts: { passed: 2, muted: 1 }, notRun: ['tc-9'], total: 3 };

    it('returns the summary the finish was answered with', async () => {
      const { fetchImpl } = platform({ summary: frozen });
      const run = await startRun(config(fetchImpl));
      await expect(run.finish()).resolves.toEqual(frozen);
    });

    it('returns nothing when the platform refused the finish', async () => {
      const { fetchImpl } = platform({ summary: frozen, eventsFailure: { status: 409, error: 'not allowed' } });
      const run = await startRun(config(fetchImpl));
      await expect(run.finish()).resolves.toBeUndefined();
    });

    it('returns nothing from a platform older than the frozen summary', async () => {
      const { fetchImpl } = platform();
      const run = await startRun(config(fetchImpl));
      await expect(run.finish()).resolves.toBeUndefined();
    });

    it('returns nothing from a run that never reached the platform', async () => {
      const { seen, fetchImpl } = platform({ summary: frozen });
      const run = await startRun(config(fetchImpl, { token: '' }));
      await expect(run.finish()).resolves.toBeUndefined();
      expect(seen.events).toEqual([]);
    });
  });

  it('leaving the run open flushes but does not close it', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a'));
    await run.leaveOpen();

    expect(seen.results).toHaveLength(1);
    expect(seen.events).toHaveLength(0);
  });

  it('leaving it open says which run and how to close it', async () => {
    const { fetchImpl } = platform();
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.leaveOpen();

    const said = logOf(cfg).join('\n');
    expect(said).toContain('r-1');
    expect(said).toContain('plune run finish');
  });

  // An exit handler that closed the run "just in case" would turn every crashed shard into a green
  // run — which is the one thing AC-08 exists to prevent.
  it('registers no process handler that could close a run behind our back', async () => {
    const before = ['exit', 'beforeExit', 'SIGINT', 'SIGTERM'].map((e) =>
      process.listenerCount(e as NodeJS.Signals),
    );
    const { fetchImpl } = platform();
    await startRun(config(fetchImpl));
    const after = ['exit', 'beforeExit', 'SIGINT', 'SIGTERM'].map((e) =>
      process.listenerCount(e as NodeJS.Signals),
    );

    expect(after).toEqual(before);
  });
});

describe('the reporter does not decide anything the platform decides (AC-01)', () => {
  it('passes the runner word through and never sets a status', async () => {
    const { seen, fetchImpl } = platform({ known: { a: 'tc-a' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { rawStatus: 'timedOut' }));
    await run.flush();

    const sent = seen.results[0]?.results[0] as Record<string, unknown>;
    expect(sent['rawStatus']).toBe('timedOut');
    expect('status' in sent).toBe(false);
  });
});

describe('nobody logged in', () => {
  // Turning the reporter on before running `plune login` is the ordinary first mistake. It must
  // cost a message, not a run: the results are on disk and a later `plune run report` can send them.
  it('says so, touches nothing, and still keeps the results', async () => {
    const { seen, fetchImpl } = platform();
    const cfg = config(fetchImpl, { token: '' });
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.finish();

    expect(seen.starts).toHaveLength(0);
    expect(logOf(cfg).join('\n')).toContain('plune login');
    expect(run.stats.deferred).toBe(1);
  });
});

describe('the lookup itself fails', () => {
  it('keeps the results rather than treating them as unmatched', async () => {
    let asked = false;
    const fetchImpl = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith('/v1/test-cases/resolve')) {
        asked = true;
        return new Response(JSON.stringify({ error: 'lookup is down' }), { status: 500 });
      }
      if (target.endsWith('/v1/runs')) {
        return new Response(JSON.stringify({ run: { id: 'r-1' }, joined: false }), { status: 201 });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
    }) as unknown as typeof fetch;

    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.flush();

    expect(asked).toBe(true);
    // Unmatched would mean "the platform knows and says no case exists". It said nothing at all,
    // and reporting that as unmatched would quietly drop a result the run did produce.
    expect(run.stats.unresolved).toBe(0);
    expect(run.stats.deferred).toBe(1);
  });
});

describe('the token stays out of everything a person can read (AC-12)', () => {
  it('is in no log line and in no deferred batch', async () => {
    const { fetchImpl } = platform({
      known: { a: 'tc' },
      resultsFailure: { status: 401, error: `token ${TOKEN} was revoked` },
    });
    const cfg = config(fetchImpl);
    const run = await startRun(cfg);
    await run.add(result('a'));
    await run.finish();

    const written = fs.existsSync(cfg.fallbackPath as string)
      ? fs.readFileSync(cfg.fallbackPath as string, 'utf8')
      : '';
    expect(logOf(cfg).join('\n')).not.toContain(TOKEN);
    expect(written).not.toContain(TOKEN);
  });
});

describe('what the run is called, where it ran, how it is marked', () => {
  const described = { title: 'nightly regression', environment: 'staging', labels: ['smoke'] };

  it('sends all three when the run opens', async () => {
    const { seen, fetchImpl } = platform();
    await startRun(config(fetchImpl, described));

    expect(seen.starts[0]?.body).toMatchObject(described);
  });

  it('names the run itself when nobody did, and describes nothing else', async () => {
    // `<dir> · 2026-09-15 15:26 · local` — the list has to read without opening a row. Environment
    // and labels have no honest default, so they stay absent rather than invented.
    const { seen, fetchImpl } = platform();
    await startRun(config(fetchImpl));

    const body = seen.starts[0]?.body ?? {};
    expect(body['title']).toMatch(/^\S.* · \d{4}-\d{2}-\d{2} \d{2}:\d{2} · (ci|local)$/);
    expect(Object.keys(body)).not.toContain('environment');
    expect(Object.keys(body)).not.toContain('labels');
  });

  /**
   * The one gap the client can see and the server cannot. A deployment older than these columns
   * validates the body, stores what it knows and answers 201 — indistinguishable from success,
   * which is the exact failure the reporter refused these variables to avoid.
   */
  it('says so when the deployment kept none of it', async () => {
    const { fetchImpl } = platform({ storesDescription: false });
    const cfg = config(fetchImpl, described);

    await startRun(cfg);

    expect(logOf(cfg).join('\n')).toMatch(/older than the fields/);
  });

  it('stays quiet when the deployment stored it', async () => {
    const { fetchImpl } = platform();
    const cfg = config(fetchImpl, described);

    await startRun(cfg);

    expect(logOf(cfg).join('\n')).not.toMatch(/older than the fields/);
  });

  // A joiner is told a title it did not set, and the platform keeps the first shard's. One field
  // coming back different is the rule working; only ALL of them coming back empty is a gap.
  it('stays quiet when the run it joined was already named by somebody else', async () => {
    const { fetchImpl } = platform({ startStatus: 200 });
    const cfg = config(fetchImpl, { title: 'shard 2', environment: 'staging' });

    await startRun(cfg);

    expect(logOf(cfg).join('\n')).not.toMatch(/older than the fields/);
  });

  it('stays quiet when it described nothing at all', async () => {
    const { fetchImpl } = platform({ storesDescription: false });
    const cfg = config(fetchImpl);

    await startRun(cfg);

    expect(logOf(cfg).join('\n')).not.toMatch(/older than the fields/);
  });
});

/**
 * Rung 6 of the C2 ladder: `PLUNE_CREATE=1`.
 *
 * It stayed blocked until the platform had a shape for it, and the shape is the whole argument: a
 * proposal carries steps and an expected result, and a reporter has neither. What this sends is a
 * TESTIMONY — this test exists, here is where it lives, here is what it did — and every assertion
 * below is about not sending more than that, and not sending it more than once.
 */
describe('offering tests the platform has no case for', () => {
  const found = (id: string, over: Partial<PendingResult> = {}): PendingResult =>
    result(id, {
      title: 'cart › adds an item',
      specRef: 'e2e/checkout.spec.ts:12',
      ...over,
    });

  it('offers nothing unless somebody asked for it', async () => {
    // Off by default is a product decision, not caution: a reporter that filled a stranger's review
    // queue on first run would teach the team to stop reading the queue.
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl));
    await run.add(found('pw-1'));
    await run.finish();

    expect(seen.discovered).toEqual([]);
  });

  it('offers the test it could not resolve, with the run that found it', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    await run.add(found('pw-1'));
    await run.finish();

    expect(seen.discovered).toHaveLength(1);
    expect(seen.discovered[0]?.body).toMatchObject({
      runId: 'r-1',
      discovered: [
        {
          keys: [{ kind: 'playwright-id', value: 'pw-1' }],
          title: 'cart › adds an item',
          source: 'playwright',
          specRef: 'e2e/checkout.spec.ts:12',
          rawStatus: 'passed',
        },
      ],
    });
  });

  /**
   * The refusal this whole entry kind exists for. A reporter sees a `TestResult`, never the test's
   * source — so there is nothing here that could describe what the test does, and the platform
   * refuses steps by name rather than dropping them.
   */
  it('sends nothing that describes what the test does', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    await run.add(found('pw-1'));
    await run.finish();

    const sent = Object.keys((seen.discovered[0]?.body['discovered'] as object[])[0] as object);
    expect(sent.sort()).toEqual(['keys', 'rawStatus', 'source', 'specRef', 'title']);
  });

  it('never offers a test that found its case', async () => {
    const { seen, fetchImpl } = platform({ known: { 'pw-1': 'tc-1' } });
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    await run.add(found('pw-1'));
    await run.finish();

    expect(seen.discovered).toEqual([]);
  });

  // A flaky test runs three times and is ONE missing case. Offering per attempt would fill the queue
  // with rows about a single test, which is how a reviewer learns to ignore it.
  it('offers a retried test once', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    await run.add(found('pw-1', { resultKey: 'pw-1#0', rawStatus: 'failed' }));
    await run.add(found('pw-1', { resultKey: 'pw-1#1' }));
    await run.finish();

    expect((seen.discovered[0]?.body['discovered'] as unknown[]).length).toBe(1);
  });

  /**
   * The platform requires both halves and would refuse the whole batch over one thin adapter. Skipped
   * in silence rather than guessed: a file path invented for a test nobody can name is exactly the
   * fabrication this rung exists to prevent.
   */
  it('skips a test that cannot say what it is called or where it lives', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    await run.add(result('pw-thin'));
    await run.add(found('pw-1'));
    await run.finish();

    expect(seen.discovered[0]?.body['discovered']).toHaveLength(1);
  });

  it('counts only what a reviewer now has to look at', async () => {
    // `duplicate`, `refused` and `known` are the platform saying "already handled". Counting them
    // would make every repeat run report new work and the number would stop meaning anything.
    const { fetchImpl } = platform({ discoverOutcomes: ['queued', 'refused'] });
    const cfg = config(fetchImpl, { offerDiscovered: true });
    const run = await startRun(cfg);
    await run.add(found('pw-1'));
    await run.add(found('pw-2', { specRef: 'e2e/checkout.spec.ts:40' }));
    await run.finish();

    expect(run.stats.offered).toBe(1);
    expect(run.stats.unresolved).toBe(2);
    expect(logOf(cfg).at(-1)).toContain('1 offered for review');
  });

  /**
   * A refused offer is reported and dropped, never deferred. The fallback file replays RESULTS; an
   * offer is a question the next run asks again on its own, and writing it there would mean a replay
   * posts to an endpoint the file never promised.
   */
  it('says an offer failed instead of writing it to the fallback file', async () => {
    const { fetchImpl } = platform({ discoverFailure: { status: 500, error: 'nope' } });
    const cfg = config(fetchImpl, { offerDiscovered: true });
    const run = await startRun(cfg);
    await run.add(found('pw-1'));
    await run.finish();

    expect(logOf(cfg).join('\n')).toContain('could not offer 1 unknown test(s) for review');
    expect(fs.existsSync(path.join(dir, 'pending.jsonl'))).toBe(false);
    // The count is also kept, not only printed: the command turns it into the sentence that says
    // another import is needed, and a number that lives only inside a log line cannot do that.
    expect(run.stats.unoffered).toBe(1);
    expect(run.stats).toMatchObject({ unoffered: 1, unofferedWhy: 'other' });
  });

  /**
   * plune-ai/cli#71. What was not offered is one number, and what a person does next depends on WHY:
   * a full queue is emptied, a project at its case limit sheds cases, anything else is read above. The
   * platform names the ceiling it met in its words and in nothing else (`src/server/db/quota.ts`), so
   * its words are what tells them apart — these are its own, not ones written to suit the match.
   */
  it.each([
    [
      'the review queue is full',
      'review queue quota reached — at most 1000 items waiting. Approve or reject what is already in the queue to make room.',
      'queue',
    ],
    [
      'the project is at its case limit',
      'test case quota reached — at most 20000 cases per project. Delete cases you no longer need, or ask an operator to raise the limit.',
      'cases',
    ],
  ])('names it when %s', async (_what, error, why) => {
    const { fetchImpl } = platform({ discoverFailure: { status: 429, error } });
    const cfg = config(fetchImpl, { offerDiscovered: true });
    const run = await startRun(cfg);
    await run.add(found('pw-1'));
    await run.finish();

    expect(run.stats).toMatchObject({ unoffered: 1, unofferedWhy: why });
    // The line above the summary is the platform's own reason, whatever it was.
    // The client now classifies 429 without Retry-After as quota exceeded and prepends its reason.
    expect(logOf(cfg).join('\n')).toContain(
      `could not offer 1 unknown test(s) for review (quota exceeded (no Retry-After) \u2014 ${error})`,
    );
  });

  it.each([
    ['a throttle, which is not a quota', 429, 'rate limit exceeded — slow down'],
    [
      'the run quota, which no offer spends',
      429,
      'run quota reached — at most 1000 runs per 24h. The window is rolling.',
    ],
    ['a server error', 500, 'nope'],
    [
      'a run that is not there',
      404,
      "no run 'r-1' — check the id, or whether the token belongs to the same project",
    ],
    // Words are not enough: a queue's words on an answer that is not a quota's are somebody else's.
    [
      'the queue’s words on a bad gateway',
      502,
      'review queue quota reached — at most 1000 items waiting.',
    ],
  ])('says only that it is something else when it is %s', async (_what, status, error) => {
    const { fetchImpl } = platform({ discoverFailure: { status, error } });
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    await run.add(found('pw-1'));
    await run.finish();

    expect(run.stats).toMatchObject({ unoffered: 1, unofferedWhy: 'other' });
  });

  it('says something else too when the answer is no answer, and nothing when every test was offered', async () => {
    const p = platform();
    const empty = await startRun(
      config(
        (async (url: string | URL | Request, init?: RequestInit) =>
          /\/v1\/review-items\/discovered$/.test(String(url))
            ? new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
            : p.fetchImpl(url, init)) as unknown as typeof fetch,
        { offerDiscovered: true },
      ),
    );
    await empty.add(found('pw-1'));
    await empty.finish();
    expect(empty.stats).toMatchObject({ unoffered: 1, unofferedWhy: 'other' });

    const whole = await startRun(config(platform().fetchImpl, { offerDiscovered: true }));
    await whole.add(found('pw-1'));
    await whole.finish();
    expect(whole.stats.unoffered).toBe(0);
    expect(whole.stats).not.toHaveProperty('unofferedWhy');
  });

  // Whoever closes the run is not whoever found the test. A shard that only ever leaves the run open
  // would otherwise offer nothing, and a sharded suite is the normal case in CI.
  it('offers from a shard that leaves the run open', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    await run.add(found('pw-1'));
    await run.leaveOpen();

    expect(seen.discovered).toHaveLength(1);
  });
});

describe('a test name longer than a key (AC-13)', () => {
  // Found on beta 14.09, not in a unit test: four vitest titles carried a 16 384-character
  // parameter into `classname#name`, the platform refused the whole start
  // (`configuration.expected.349.externalKey.value: Too big`), and every CI run of the platform
  // since 12.09 wrote 1 861 results to a fallback file the runner deleted with the job.
  const LONG = `tests/a.spec.ts#${'x'.repeat(2000)}`;
  const long = (value = LONG): KeyRef => ({ kind: 'path-title', value });
  const expectedOf = (seen: Seen) =>
    (seen.starts[0]?.body['configuration'] as { expected: { externalKey?: KeyRef }[] }).expected;
  const lengths = (seen: Seen): number[] => [
    ...seen.resolves.flatMap((r) => r.keys.map((k) => k.value.length)),
    ...expectedOf(seen).map((e) => e.externalKey?.value.length ?? 0),
    ...seen.discovered.flatMap((d) =>
      (d.body['discovered'] as { keys: KeyRef[] }[]).flatMap((t) => t.keys.map((k) => k.value.length)),
    ),
  ];

  it('is shortened before it reaches the platform — the lookup, the start and the offer alike', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }), [[long()]]);
    await run.add(result('t', { keys: [long()], title: LONG, specRef: 'tests/a.spec.ts' }));
    await run.finish();

    const sent = lengths(seen);
    expect(sent).toHaveLength(3);
    expect(sent.every((n) => n > 0 && n <= 1024)).toBe(true);
    const offered = seen.discovered[0]?.body['discovered'] as { title: string }[];
    expect(offered[0]?.title.length).toBeLessThanOrEqual(300);
  });

  it('gives the same name the same key on every run, and two names two keys', async () => {
    const first = platform();
    await startRun(config(first.fetchImpl), [[long()]]);
    const second = platform();
    await startRun(config(second.fetchImpl), [[long()], [long(`${LONG}y`)]]);

    expect(expectedOf(second.seen)[0]?.externalKey?.value).toBe(expectedOf(first.seen)[0]?.externalKey?.value);
    expect(expectedOf(second.seen)[1]?.externalKey?.value).not.toBe(expectedOf(second.seen)[0]?.externalKey?.value);
  });

  it('leaves a name that fits alone', async () => {
    const exact = `tests/a.spec.ts#${'x'.repeat(1024 - 'tests/a.spec.ts#'.length)}`;
    const { seen, fetchImpl } = platform();
    await startRun(config(fetchImpl), [[long(exact)]]);

    expect(seen.resolves[0]?.keys[0]?.value).toBe(exact);
  });

  it('says so, naming the test, and counts it once in the summary', async () => {
    const { fetchImpl } = platform();
    const cfg = config(fetchImpl);
    const run = await startRun(cfg, [[long()]]);
    await run.add(result('t', { keys: [long()] }));
    await run.finish();

    const said = logOf(cfg).filter((l) => l.includes('shortened'));
    expect(said[0]).toContain('tests/a.spec.ts#xxxx');
    expect(said.at(-1)).toContain('1 test name(s) shortened');
  });
});

/**
 * A run in Plune shows every test with its screenshots, a passed
 * one's too. No file rides in a batch — its path names this machine: once the platform has stored a
 * result, the screenshots its attempt kept are uploaded to that result, all of them before anything can
 * close the run, and nothing about them can cost a result.
 */
describe('screenshots go to the result they belong to', () => {
  // A 1×1 PNG.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const MIB2 = 2 * 1024 * 1024;
  /** A file in this test's folder, and where it is. */
  const put = (file: string, bytes: Buffer = PNG): string => {
    const at = path.join(dir, file);
    fs.writeFileSync(at, bytes);
    return at;
  };
  /** What Playwright names the copy of a file attached by path: `<name>-<sha1 of the original's path><ext>`. */
  const SHA1 = '87f15b965a84499fbcc46f54036099902e9a69d6';
  /** A PNG attached by path, as Playwright reports it: under its own name, at the copy it saved. */
  const shot = (name: string, over: Partial<ResultFile> = {}): ResultFile => ({
    name,
    contentType: 'image/png',
    path: put(`${name}-${SHA1}.png`),
    ...over,
  });
  /** The name an upload went by. */
  const sentName = (url: string): string => decodeURIComponent(url.slice(url.indexOf('?name=') + '?name='.length));

  async function report(results: PendingResult[], opts: PlatformOptions = {}, over: Partial<ReporterConfig> = {}) {
    const known = Object.fromEntries(results.map((r) => [r.keys[0]!.value, `tc-${r.keys[0]!.value}`]));
    const p = platform({ known, ...opts });
    const cfg = config(p.fetchImpl, over);
    const run = await startRun(cfg);
    for (const r of results) await run.add(r);
    await run.finish();
    return { ...p, run, cfg };
  }
  /** Where each upload went, with the type and the size it went with — in path order, not arrival order. */
  const uploads = (seen: Seen) =>
    seen.files
      .map((f) => ({ to: f.url.replace('https://api.test', ''), type: f.headers['content-type'], size: f.bytes.length }))
      .sort((a, b) => (a.to < b.to ? -1 : 1));

  it('uploads a screenshot to the result it belongs to: its id, the attachment’s name, its type, the bytes as they are', async () => {
    // What Playwright's `screenshot` option keeps: named `screenshot`, at `test-failed-1.png`.
    const kept: ResultFile = { name: 'screenshot', contentType: 'image/png', path: put('test-failed-1.png') };
    const { seen, run, cfg } = await report([result('a', { rawStatus: 'failed', files: [kept] })]);

    expect(uploads(seen)).toEqual([{ to: '/v1/results/id-a/files?name=screenshot.png', type: 'image/png', size: PNG.length }]);
    expect(seen.files[0]?.bytes).toEqual(PNG);
    expect(seen.files[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(run.stats.screenshots).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 1 screenshot(s) uploaded');
  });

  it('uploads a passed test’s screenshots as well, not only a failure’s', async () => {
    const { seen, run } = await report([result('a', { rawStatus: 'passed', files: [shot('checkout')] })]);

    expect(uploads(seen).map((u) => u.to)).toEqual(['/v1/results/id-a/files?name=checkout.png']);
    expect(run.stats.screenshots.uploaded).toBe(1);
  });

  it('gives a result the platform already had no second copy of its files', async () => {
    const { seen, run } = await report([result('a', { files: [shot('a')] }), result('b', { files: [shot('b')] })], {
      duplicates: ['b#0'],
    });

    expect(uploads(seen).map((u) => u.to)).toEqual(['/v1/results/id-a/files?name=a.png']);
    expect(run.stats).toMatchObject({ accepted: 1, duplicate: 1, screenshots: { uploaded: 1, skipped: 0, failed: 0 } });
  });

  it('keeps this machine’s paths out of every batch and every upload, a name that is a path included', async () => {
    // `testInfo.attach(file, { path: file })`: the attachment is named by the machine's path to it.
    const { seen } = await report([result('a', { files: [shot('proof', { name: put('proof.png') })] })]);

    const sent = seen.results.flatMap((r) => r.results);
    expect(sent.some((r) => 'files' in r)).toBe(false);
    expect(JSON.stringify(sent)).not.toContain(path.basename(dir));
    expect(seen.files.map((f) => f.url)).toEqual(['https://api.test/v1/results/id-a/files?name=proof.png']);
  });

  it('names a file by its attachment, with the file’s extension when the name has none of its own', async () => {
    const { seen } = await report([
      result('a', {
        files: [
          shot('03-results'),
          // A dot in a sentence is not an extension.
          shot('Step 1. Checkout'),
          // Already an image's name: kept as it is.
          shot('homepage-diff.png'),
        ],
      }),
    ]);

    expect(seen.files.map((f) => sentName(f.url)).sort()).toEqual(['03-results.png', 'Step 1. Checkout.png', 'homepage-diff.png']);
  });

  it('cuts a name past the 200 characters the platform takes, the extension kept and no character halved', async () => {
    const { seen, run } = await report([
      result('a', {
        files: [
          shot('long', { name: 'x'.repeat(250) }),
          shot('longer', { name: `${'y'.repeat(300)}.png` }),
          // Two UTF-16 units; cut between them, the half left could not go into a URL at all.
          shot('emoji', { name: `${'a'.repeat(195)}😀${'b'.repeat(10)}` }),
        ],
      }),
    ]);

    expect(seen.files.map((f) => sentName(f.url)).sort()).toEqual([
      `${'a'.repeat(195)}.png`,
      `${'x'.repeat(196)}.png`,
      `${'y'.repeat(196)}.png`,
    ]);
    expect(run.stats.screenshots).toEqual({ uploaded: 3, skipped: 0, failed: 0 });
  });

  it('sends only what the platform takes, counts what it skips, and says why once for each reason', async () => {
    const { seen, run, cfg } = await report([
      result('a', {
        files: [
          shot('ok'),
          { name: 'untyped', path: put(`untyped-${SHA1}.JPEG`) }, // no type: the extension says
          { name: 'edge', contentType: 'image/png', path: put(`edge-${SHA1}.png`, Buffer.alloc(MIB2)) },
          { name: 'huge', contentType: 'image/png', path: put(`huge-${SHA1}.png`, Buffer.alloc(MIB2 + 1)) },
          { name: 'anim.gif', contentType: 'image/gif', path: put(`anim.gif-${SHA1}.gif`) },
          shot('_hidden'),
          { name: 'gone', contentType: 'image/png', path: path.join(dir, `gone-${SHA1}.png`) },
          // Not screenshots at all: asked about, and without a bucket nowhere to go.
          { name: 'trace', contentType: 'application/zip', path: put('trace.zip') },
          { name: 'error-context', contentType: 'text/markdown', path: put('error-context.md') },
          { name: 'plune', contentType: 'application/plune.metadata+json', path: put('plune.json') },
          { name: 'plune-findings', contentType: 'application/plune.findings+json', path: put('findings.json') },
        ],
      }),
      result('b', { files: Array.from({ length: 22 }, (_, i) => shot(`b-${i}`)) }),
    ]);

    expect(uploads(seen).filter((u) => u.to.includes('/id-a/'))).toEqual([
      { to: '/v1/results/id-a/files?name=edge.png', type: 'image/png', size: MIB2 },
      { to: '/v1/results/id-a/files?name=ok.png', type: 'image/png', size: PNG.length },
      { to: '/v1/results/id-a/files?name=untyped.JPEG', type: 'image/jpeg', size: PNG.length },
    ]);
    // The first twenty the runner kept; the two after them stay behind, whoever is answered first.
    expect(uploads(seen).filter((u) => u.to.includes('/id-b/')).map((u) => u.to)).toEqual(
      Array.from({ length: 20 }, (_, i) => `/v1/results/id-b/files?name=b-${i}.png`).sort(),
    );
    expect(run.stats.screenshots).toEqual({ uploaded: 23, skipped: 6, failed: 0 });
    expect(logOf(cfg).filter((l) => l.includes(' not uploaded — ')).sort()).toEqual([
      "plune: screenshot \"_hidden.png\" not uploaded — its name starts with an underscore, which hides an attachment in Playwright's own reports too.",
      'plune: screenshot "anim.gif" not uploaded — Plune takes PNG, JPEG and WebP.',
      'plune: screenshot "b-20.png" not uploaded — a result holds at most 20.',
      'plune: screenshot "gone.png" not uploaded — the file cannot be read on this machine.',
      'plune: screenshot "huge.png" not uploaded — Plune takes a file of at most 2 MB.',
    ]);
    // The `plune` metadata attachment is the reporter's own, and no file of the test: not asked about, not counted.
    expect(run.stats.otherFiles).toEqual({ uploaded: 0, skipped: 2, failed: 0 });
    // Said once for the run, however many files it holds.
    expect(logOf(cfg).filter((l) => l.includes(' not stored — '))).toHaveLength(1);
    expect(logOf(cfg).at(-1)).toBe(
      'plune: 2 accepted · 23 screenshot(s) uploaded, 6 skipped · 2 file(s) not stored (no bucket connected)',
    );
  });

  it.each([
    [409, 'the run is closed — its results stand'],
    [500, 'internal error'],
  ])('costs no result when an upload is answered %i: counted, said once, and the run still closes', async (status, error) => {
    const { seen, run, cfg } = await report([result('a', { files: [shot('a')] }), result('b', { files: [shot('b')] })], {
      filesFailure: { status, error },
    });

    expect(run.stats).toMatchObject({ accepted: 2, deferred: 0, screenshots: { uploaded: 0, skipped: 0, failed: 2 } });
    expect(logOf(cfg).filter((l) => l.startsWith('plune: could not upload'))).toEqual([
      `plune: could not upload a screenshot (${error}) — its result is reported without it.`,
    ]);
    expect(seen.events.map((e) => e.body['event'])).toEqual(['finish']);
    expect(logOf(cfg).at(-1)).toBe('plune: 2 accepted · 0 screenshot(s) uploaded, 2 failed to upload');
    expect(fs.existsSync(cfg.fallbackPath as string)).toBe(false);
  });

  it('has every upload answered before the next batch goes, and before the run is closed', async () => {
    const { seen } = await report(
      [result('a', { files: [shot('a')] }), result('b', { files: [shot('b-1'), shot('b-2')] })],
      { fileMs: 25 },
      { batchSize: 1 },
    );

    expect(seen.order).toEqual(['results', 'file', 'results', 'file', 'file', 'event:finish']);
  });
});

/**
 * A test attaches more than pictures — the
 * answer of an API, a log — and the platform now keeps JSON and plain text beside screenshots: up to 512 KiB
 * a file and 10 a result, UTF-8 only. They travel as screenshots do: to their result once the batch that
 * stores it is answered, before anything closes the run, and nothing about them can cost a result. What the
 * platform would refuse stays behind, counted and said — a refusal known here has no business crossing the
 * wire, and the platform's answer is not the only place a limit is written down.
 */
describe('text files go to the result they belong to', () => {
  const KIB512 = 512 * 1024;
  /** What Playwright names the copy of a file attached by path: `<name>-<sha1 of the original's path><ext>`. */
  const SHA1 = '87f15b965a84499fbcc46f54036099902e9a69d6';
  // A 1×1 PNG, for the screenshots that share a result with text.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  /** A file in this test's folder, and where it is. */
  const put = (file: string, bytes: Buffer | string): string => {
    const at = path.join(dir, file);
    fs.writeFileSync(at, bytes);
    return at;
  };
  /** A JSON attached by path, as Playwright reports it: under its own name, at the copy it saved. */
  const jsonAt = (name: string, bytes: Buffer | string = '{"ok":true}'): ResultFile => ({
    name,
    contentType: 'application/json',
    path: put(`${name}-${SHA1}.json`, bytes),
  });
  /** A text attached as a body, as Playwright reports it: the bytes, and no path. */
  const inMemory = (name: string, text: Buffer | string, contentType = 'text/plain'): ResultFile => ({
    name,
    contentType,
    body: typeof text === 'string' ? Buffer.from(text) : text,
  });
  const pngAt = (name: string): ResultFile => ({ name, contentType: 'image/png', path: put(`${name}-${SHA1}.png`, PNG) });
  /** The name an upload went by. */
  const sentName = (url: string): string => decodeURIComponent(url.slice(url.indexOf('?name=') + '?name='.length));
  const HIDDEN = "its name starts with an underscore, which hides an attachment in Playwright's own reports too";

  async function report(results: PendingResult[], opts: PlatformOptions = {}, over: Partial<ReporterConfig> = {}) {
    const known = Object.fromEntries(results.map((r) => [r.keys[0]!.value, `tc-${r.keys[0]!.value}`]));
    const p = platform({ known, ...opts });
    const cfg = config(p.fetchImpl, over);
    const run = await startRun(cfg);
    for (const r of results) await run.add(r);
    await run.finish();
    return { ...p, run, cfg };
  }
  /** Where each upload went, with the type and the size it went with — in path order, not arrival order. */
  const uploads = (seen: Seen) =>
    seen.files
      .map((f) => ({ to: f.url.replace('https://api.test', ''), type: f.headers['content-type'], size: f.bytes.length }))
      .sort((a, b) => (a.to < b.to ? -1 : 1));
  const zero = { uploaded: 0, skipped: 0, failed: 0 };

  it('uploads a JSON kept as a file to the result it belongs to: its id, the attachment’s name with the file’s extension, its type, the bytes as they are', async () => {
    const { seen, run, cfg } = await report([result('a', { rawStatus: 'failed', files: [jsonAt('api-response')] })]);

    expect(uploads(seen)).toEqual([{ to: '/v1/results/id-a/files?name=api-response.json', type: 'application/json', size: 11 }]);
    expect(seen.files[0]?.bytes.toString()).toBe('{"ok":true}');
    expect(seen.files[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(run.stats.textFiles).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
    // Not a screenshot: nothing of it is counted there.
    expect(run.stats.screenshots).toEqual(zero);
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 1 text file(s) uploaded');
  });

  it('uploads a text a test attached as a body — Playwright reports no file for it — under its name, as the bytes it holds', async () => {
    const text = 'GET /cart — 200 привіт 日本語 😀\n';
    const { seen, run } = await report([result('a', { rawStatus: 'passed', files: [inMemory('console.log', text)] })]);

    expect(uploads(seen)).toEqual([
      { to: '/v1/results/id-a/files?name=console.log', type: 'text/plain', size: Buffer.byteLength(text) },
    ]);
    expect(seen.files[0]?.bytes.toString('utf8')).toBe(text);
    expect(run.stats.textFiles).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
  });

  it.each([
    ['Application/JSON', 'application/json'],
    ['text/plain; charset=UTF-8', 'text/plain; charset=utf-8'],
    ['TEXT/PLAIN;charset="utf-8"', 'text/plain; charset=utf-8'],
    ['text/plain; charset=iso-8859-1', 'text/plain'],
    ['application/json; charset=utf8', 'application/json'],
    ['text/plain; format=flowed', 'text/plain'],
  ])('knows the type %s by what it says, in any case, and sends %s — a charset only when it is UTF-8', async (declared, sent) => {
    const { seen, run } = await report([result('a', { files: [inMemory('n', 'hello', declared)] })]);

    expect(seen.files.map((f) => f.headers['content-type'])).toEqual([sent]);
    expect(run.stats.textFiles.uploaded).toBe(1);
  });

  it('does not guess a text file’s type from its extension: a file that names none is neither sent nor counted', async () => {
    const { seen, run, cfg } = await report([
      result('a', {
        files: [
          { name: 'data', path: put(`data-${SHA1}.json`, '{}') },
          { name: 'server', path: put(`server-${SHA1}.log`, 'x') },
          { name: 'notes', path: put(`notes-${SHA1}.txt`, 'x') },
        ],
      }),
    ]);

    expect(seen.files).toEqual([]);
    expect(run.stats).toMatchObject({ textFiles: zero, screenshots: zero });
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted');
  });

  it('asks about a file that is neither a picture nor a text and counts it as not stored; a body that is not a text is neither sent nor counted', async () => {
    const { seen, run, cfg } = await report([
      result('a', {
        files: [
          { name: 'error-context', contentType: 'text/markdown', path: put('error-context.md', '# x') },
          inMemory('page', '<p>x</p>', 'text/html'),
          inMemory('rows', 'a,b', 'text/csv'),
          inMemory('feed', '<a/>', 'application/xml'),
          inMemory('plune', '{"id":"tc-1"}', 'application/plune.metadata+json'),
          { name: 'trace', contentType: 'application/zip', path: put('trace.zip', 'PK') },
          inMemory('blob', 'x', 'application/octet-stream'),
        ],
      }),
    ]);

    expect(seen.files).toEqual([]);
    expect(seen.asked.flatMap((a) => a.files.map((f) => f.name)).sort()).toEqual(['error-context.md', 'trace.zip']);
    expect(run.stats).toMatchObject({ textFiles: zero, screenshots: zero, otherFiles: { uploaded: 0, skipped: 2, failed: 0 } });
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 2 file(s) not stored (no bucket connected)');
  });

  it('takes a file of exactly 512 KiB and leaves one byte more behind, whether it is a file or a body', async () => {
    const { seen, run, cfg } = await report([
      result('a', {
        files: [
          jsonAt('edge-file', Buffer.alloc(KIB512, 'a')),
          jsonAt('over-file', Buffer.alloc(KIB512 + 1, 'a')),
          inMemory('edge-body', Buffer.alloc(KIB512, 'a')),
          inMemory('over-body', Buffer.alloc(KIB512 + 1, 'a')),
        ],
      }),
    ]);

    expect(uploads(seen)).toEqual([
      { to: '/v1/results/id-a/files?name=edge-body', type: 'text/plain', size: KIB512 },
      { to: '/v1/results/id-a/files?name=edge-file.json', type: 'application/json', size: KIB512 },
    ]);
    expect(run.stats.textFiles).toEqual({ uploaded: 2, skipped: 2, failed: 0 });
    // Said once, for whichever came first: the second file over the ceiling is counted and not said again.
    const said = logOf(cfg).filter((l) => l.includes(' not uploaded — '));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^plune: text file "over-(file\.json|body)" not uploaded — Plune takes a text file of at most 512 KiB\.$/);
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 2 text file(s) uploaded, 2 skipped');
  });

  it('takes UTF-8 whatever it says — multi-byte characters, a byte order mark — and leaves anything else behind', async () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]);
    const { seen, run, cfg } = await report([
      result('a', {
        files: [
          inMemory('utf8', 'привіт — 日本語 😀'),
          inMemory('bom', bom, 'application/json'),
          // Latin-1 `café`: the é is one byte, 0xE9, which UTF-8 never writes alone.
          inMemory('latin1', Buffer.from('café', 'latin1')),
          // Half a surrogate pair, written out as three bytes — what UTF-8 refuses to spell.
          inMemory('surrogate', Buffer.from([0xed, 0xa0, 0x80])),
          inMemory('utf16', Buffer.from([0xff, 0xfe, 0x61])),
        ],
      }),
    ]);

    expect(uploads(seen).map((u) => u.to)).toEqual([
      '/v1/results/id-a/files?name=bom',
      '/v1/results/id-a/files?name=utf8',
    ]);
    expect(run.stats.textFiles).toEqual({ uploaded: 2, skipped: 3, failed: 0 });
    expect(logOf(cfg).filter((l) => l.includes(' not uploaded — '))).toEqual([
      'plune: text file "latin1" not uploaded — Plune takes UTF-8 text only.',
    ]);
  });

  it('leaves a file with a NUL byte behind — a binary file is no text — wherever the byte stands', async () => {
    const { seen, run, cfg } = await report([
      result('a', {
        files: [
          inMemory('first', Buffer.from('\0{"a":1}')),
          inMemory('middle', Buffer.from('log\0line')),
          inMemory('last', Buffer.from('{"a":1}\0')),
          inMemory('only', Buffer.from([0])),
        ],
      }),
    ]);

    expect(seen.files).toEqual([]);
    expect(run.stats.textFiles).toEqual({ uploaded: 0, skipped: 4, failed: 0 });
    expect(logOf(cfg).filter((l) => l.includes(' not uploaded — '))).toEqual([
      'plune: text file "first" not uploaded — the file holds a NUL byte, and Plune takes UTF-8 text without one.',
    ]);
  });

  // A log can weigh gigabytes: the size is asked of the disk, and a file over the ceiling is never read to find out.
  it('does not read a file over 512 KiB into memory to learn that it is too big', async () => {
    const read = vi.spyOn(fs.promises, 'readFile');
    try {
      const { run } = await report([result('a', { files: [jsonAt('huge', Buffer.alloc(KIB512 + 1, 'a')), jsonAt('fine')] })]);

      expect(run.stats.textFiles).toEqual({ uploaded: 1, skipped: 1, failed: 0 });
      // Only the small one was read, from the disk (by the secret check, then for the upload); the other one was
      // measured and left where it was.
      expect(new Set(read.mock.calls.map(([file]) => path.basename(String(file))))).toEqual(new Set([`fine-${SHA1}.json`]));
    } finally {
      read.mockRestore();
    }
  });

  it('sends the bytes when a file has both a path and a body — the body is what the test attached', async () => {
    const { seen } = await report([
      result('a', { files: [{ name: 'both', contentType: 'text/plain', path: path.join(dir, 'gone.txt'), body: Buffer.from('from memory') }] }),
    ]);

    expect(seen.files.map((f) => f.bytes.toString())).toEqual(['from memory']);
  });

  it('leaves an empty file behind, kept as a file or as a body', async () => {
    const { seen, run, cfg } = await report([
      result('a', { files: [jsonAt('blank-file', ''), inMemory('blank-body', '')] }),
    ]);

    expect(seen.files).toEqual([]);
    expect(run.stats.textFiles).toEqual({ uploaded: 0, skipped: 2, failed: 0 });
    const said = logOf(cfg).filter((l) => l.includes(' not uploaded — '));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^plune: text file "blank-(file\.json|body)" not uploaded — the file is empty\.$/);
  });

  it('holds ten text files to a result and leaves the eleventh behind, apart from the screenshots’ twenty', async () => {
    const { seen, run, cfg } = await report([
      result('a', {
        files: [
          ...Array.from({ length: 21 }, (_, i) => pngAt(`s-${i}`)),
          ...Array.from({ length: 12 }, (_, i) => inMemory(`t-${i}`, `line ${i}`)),
        ],
      }),
      // Another result has its own ten: what one result left behind is nobody else's room.
      result('b', { files: Array.from({ length: 10 }, (_, i) => inMemory(`u-${i}`, `line ${i}`)) }),
    ]);

    const texts = seen.files.filter((f) => f.headers['content-type'] === 'text/plain');
    expect(texts.filter((f) => f.url.includes('/id-a/')).map((f) => sentName(f.url)).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `t-${i}`).sort(),
    );
    expect(texts.filter((f) => f.url.includes('/id-b/'))).toHaveLength(10);
    expect(run.stats.textFiles).toEqual({ uploaded: 20, skipped: 2, failed: 0 });
    expect(run.stats.screenshots).toEqual({ uploaded: 20, skipped: 1, failed: 0 });
    expect(logOf(cfg).filter((l) => l.startsWith('plune: text file'))).toEqual([
      'plune: text file "t-10" not uploaded — a result holds at most 10 text files.',
    ]);
  });

  it('hides a text file whose name starts with an underscore, as Playwright’s own reports do', async () => {
    const { seen, run, cfg } = await report([
      result('a', { files: [inMemory('_scratch', 'x'), inMemory('_more', 'x'), inMemory('shown', 'x'), pngAt('_shot')] }),
    ]);

    expect(seen.files.map((f) => sentName(f.url))).toEqual(['shown']);
    expect(run.stats.textFiles).toEqual({ uploaded: 1, skipped: 2, failed: 0 });
    // One line for each kind, each naming its own.
    expect(logOf(cfg).filter((l) => l.includes(' not uploaded — '))).toEqual([
      `plune: text file "_scratch" not uploaded — ${HIDDEN}.`,
      `plune: screenshot "_shot.png" not uploaded — ${HIDDEN}.`,
    ]);
  });

  it('counts a text file that is not on this machine as skipped', async () => {
    const { seen, run, cfg } = await report([
      result('a', { files: [{ name: 'gone', contentType: 'application/json', path: path.join(dir, `gone-${SHA1}.json`) }] }),
    ]);

    expect(seen.files).toEqual([]);
    expect(run.stats.textFiles).toEqual({ uploaded: 0, skipped: 1, failed: 0 });
    expect(logOf(cfg).filter((l) => l.includes(' not uploaded — '))).toEqual([
      'plune: text file "gone.json" not uploaded — the file cannot be read on this machine.',
    ]);
  });

  it('says why once for each reason, and counts every file left behind', async () => {
    const { seen, run, cfg } = await report([
      result('a', {
        files: [
          inMemory('_hidden', 'x'),
          inMemory('huge', Buffer.alloc(KIB512 + 1, 'a')),
          inMemory('latin1', Buffer.from('café', 'latin1')),
          inMemory('nul', Buffer.from('a\0')),
          inMemory('blank', ''),
          { name: 'gone', contentType: 'text/plain', path: path.join(dir, `gone-${SHA1}.txt`) },
          // Ten places, two of them taken by the two the platform takes and Plune then finds not to be text: eight
          // are left, and these are eleven.
          ...Array.from({ length: 11 }, (_, i) => inMemory(`ok-${i}`, `line ${i}`)),
        ],
      }),
    ]);

    expect(seen.files.map((f) => sentName(f.url)).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `ok-${i}`));
    expect(run.stats.textFiles).toEqual({ uploaded: 8, skipped: 9, failed: 0 });
    expect(logOf(cfg).filter((l) => l.includes(' not uploaded — ')).sort()).toEqual([
      `plune: text file "_hidden" not uploaded — ${HIDDEN}.`,
      'plune: text file "blank" not uploaded — the file is empty.',
      'plune: text file "gone.txt" not uploaded — the file cannot be read on this machine.',
      'plune: text file "huge" not uploaded — Plune takes a text file of at most 512 KiB.',
      'plune: text file "latin1" not uploaded — Plune takes UTF-8 text only.',
      'plune: text file "nul" not uploaded — the file holds a NUL byte, and Plune takes UTF-8 text without one.',
      'plune: text file "ok-8" not uploaded — a result holds at most 10 text files.',
    ]);
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 8 text file(s) uploaded, 9 skipped');
  });

  it.each([
    [409, 'the run is closed — its results stand'],
    [413, 'request body too large — this route accepts at most 524288 bytes'],
    [415, 'text is accepted as UTF-8 only'],
    [500, 'internal error'],
  ])('costs no result when an upload is answered %i: counted, said once, and the run still closes', async (status, error) => {
    const { seen, run, cfg } = await report(
      [result('a', { files: [jsonAt('a')] }), result('b', { files: [inMemory('b', 'text')] })],
      { filesFailure: { status, error } },
    );

    expect(run.stats).toMatchObject({ accepted: 2, deferred: 0, textFiles: { uploaded: 0, skipped: 0, failed: 2 } });
    expect(logOf(cfg).filter((l) => l.startsWith('plune: could not upload'))).toEqual([
      `plune: could not upload a text file (${error}) — its result is reported without it.`,
    ]);
    expect(seen.events.map((e) => e.body['event'])).toEqual(['finish']);
    expect(logOf(cfg).at(-1)).toBe('plune: 2 accepted · 0 text file(s) uploaded, 2 failed to upload');
    expect(fs.existsSync(cfg.fallbackPath as string)).toBe(false);
  });

  it('counts screenshots and text files apart in one result, and says a refusal once for each kind', async () => {
    const both = result('a', { files: [pngAt('checkout'), jsonAt('api'), inMemory('console.log', 'x')] });
    const { run, cfg } = await report([both]);

    expect(run.stats.screenshots).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
    expect(run.stats.textFiles).toEqual({ uploaded: 2, skipped: 0, failed: 0 });
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 1 screenshot(s) uploaded · 2 text file(s) uploaded');

    const refused = await report([both], { filesFailure: { status: 500, error: 'boom' } });
    // Uploads run four at a time, so which kind is refused first is not something to read into.
    expect(logOf(refused.cfg).filter((l) => l.startsWith('plune: could not upload')).sort()).toEqual([
      'plune: could not upload a screenshot (boom) — its result is reported without it.',
      'plune: could not upload a text file (boom) — its result is reported without it.',
    ]);
    expect(refused.run.stats).toMatchObject({ screenshots: { failed: 1 }, textFiles: { failed: 2 } });
  });

  it('gives a result the platform already had no second copy of its text', async () => {
    const { seen, run } = await report(
      [result('a', { files: [inMemory('a', 'x')] }), result('b', { files: [inMemory('b', 'x')] })],
      { duplicates: ['b#0'] },
    );

    expect(seen.files.map((f) => f.url)).toEqual(['https://api.test/v1/results/id-a/files?name=a']);
    expect(run.stats).toMatchObject({ accepted: 1, duplicate: 1, textFiles: { uploaded: 1, skipped: 0, failed: 0 } });
  });

  it('keeps this machine’s paths and the text itself out of every batch', async () => {
    const { seen } = await report([
      result('a', { files: [jsonAt('api', '{"token":"KEEP-OUT"}'), inMemory('console.log', 'KEEP-OUT-TOO')] }),
    ]);

    const sent = seen.results.flatMap((r) => r.results);
    expect(sent.some((r) => 'files' in r)).toBe(false);
    expect(JSON.stringify(sent)).not.toMatch(/KEEP-OUT|console\.log/);
    expect(JSON.stringify(sent)).not.toContain(path.basename(dir));
  });

  it('names a text by its attachment, a path of this machine by its last segment, within the 200 characters the platform takes', async () => {
    const { seen } = await report([
      result('a', {
        files: [
          inMemory('C:\\logs\\run.log', 'x'),
          inMemory('/tmp/out/response.json', '{}', 'application/json'),
          inMemory('y'.repeat(250), 'x'),
          // Two UTF-16 units; cut between them, the half left could not go into a URL at all.
          inMemory(`${'e'.repeat(199)}😀`, 'x'),
          // Its own extension, the file's the same: kept as it is.
          { name: 'server.log', contentType: 'text/plain', path: put(`server.log-${SHA1}.log`, 'x') },
          // A name that is not a file name: the file's extension follows it.
          { name: 'trace output', contentType: 'text/plain', path: put(`trace output-${SHA1}.txt`, 'x') },
        ],
      }),
    ]);

    expect(seen.files.map((f) => sentName(f.url)).sort()).toEqual(
      ['run.log', 'response.json', 'y'.repeat(200), 'e'.repeat(199), 'server.log', 'trace output.txt'].sort(),
    );
  });

  it('counts a text that holds nothing — no file, no body — as one that is not here, for an adapter that forgot to read it', async () => {
    const { seen, run, cfg } = await report([result('a', { files: [{ name: 'oops', contentType: 'text/plain' }] })]);

    expect(seen.files).toEqual([]);
    expect(run.stats.textFiles).toEqual({ uploaded: 0, skipped: 1, failed: 0 });
    expect(logOf(cfg).filter((l) => l.includes(' not uploaded — '))).toEqual([
      'plune: text file "oops" not uploaded — the file cannot be read on this machine.',
    ]);
  });

  it('still leaves an image kept as a body behind, uncounted — only a text is read from memory', async () => {
    const { seen, run, cfg } = await report([
      result('a', { files: [{ name: 'shot', contentType: 'image/png', body: PNG }] }),
    ]);

    expect(seen.files).toEqual([]);
    expect(run.stats).toMatchObject({ screenshots: zero, textFiles: zero });
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted');
  });

  it('has every upload answered before the next batch goes, and before the run is closed', async () => {
    const { seen } = await report(
      [result('a', { files: [inMemory('a', 'x')] }), result('b', { files: [inMemory('b-1', 'x'), jsonAt('b-2')] })],
      { fileMs: 25 },
      { batchSize: 1 },
    );

    expect(seen.order).toEqual(['results', 'file', 'results', 'file', 'file', 'event:finish']);
  });

  describe('and never through the fallback file', () => {
    const KEEP_OUT = 'TEXT-THAT-IS-NOT-FOR-A-FILE';
    /** The fallback file's lines, as they were written. */
    const lines = (cfg: ReporterConfig): { results: { files?: unknown[] }[] }[] =>
      fs
        .readFileSync(cfg.fallbackPath as string, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { results: { files?: unknown[] }[] });

    it('when the platform is never reached: a file is named there, a body is left out, and no byte of either is written', async () => {
      const p = platform();
      const cfg = config(p.fetchImpl, { token: '' });
      const run = await startRun(cfg);
      const kept = jsonAt('api', `{"note":"${KEEP_OUT}"}`);
      await run.add(result('a', { files: [kept, inMemory('console.log', KEEP_OUT)] }));
      await run.finish();

      const raw = fs.readFileSync(cfg.fallbackPath as string, 'utf8');
      // The default JSON of a Buffer is a list of numbers, one for every byte: not a thing to leave in a file.
      expect(raw).not.toContain('"Buffer"');
      expect(raw).not.toContain(KEEP_OUT);
      expect(lines(cfg)[0]?.results[0]?.files).toEqual([{ name: 'api', contentType: 'application/json', path: kept.path }]);
      expect(p.seen.files).toEqual([]);
      expect(run.stats.textFiles).toEqual(zero);
    });

    it('when a batch is refused: the text is not sent for a result that was not stored, and is not written down', async () => {
      const { seen, run, cfg } = await report(
        [result('a', { files: [jsonAt('api', `{"note":"${KEEP_OUT}"}`), inMemory('console.log', KEEP_OUT)] })],
        { resultsFailure: { status: 413, error: 'request body too large' } },
      );

      expect(seen.files).toEqual([]);
      expect(run.stats).toMatchObject({ accepted: 0, deferred: 1, textFiles: zero });
      expect(fs.readFileSync(cfg.fallbackPath as string, 'utf8')).not.toContain(KEEP_OUT);
      expect(lines(cfg)[0]?.results[0]).not.toHaveProperty('files');
    });

    it('so "plune run report" sends the result again, and the text kept as a file with it — the body is gone', async () => {
      const p = platform();
      const cfg = config(p.fetchImpl, { token: '' });
      const run = await startRun(cfg);
      await run.add(result('a', { files: [jsonAt('api'), inMemory('console.log', KEEP_OUT)] }));
      await run.finish();

      const again = platform({ known: { a: 'tc-a' } });
      const replay = await handleRunReport({
        file: cfg.fallbackPath as string,
        apiUrl: 'https://api.test',
        token: TOKEN,
        fetchImpl: again.fetchImpl,
        write: () => {},
      });

      expect(replay).toEqual({ batches: 1, sent: 1, failed: 0 });
      expect(again.seen.files.map((f) => f.url)).toEqual(['https://api.test/v1/results/id-a/files?name=api.json']);
    });
  });
});

describe('files go to the project’s bucket by short-lived links', () => {
  const FOUND =
    'plune: storage bucket found for this project — screenshots, text, trace and video go straight to it over short-lived links.';
  const NOT_STORED = 'not stored — no storage bucket is connected to this project.';
  const SHA1 = '87f15b965a84499fbcc46f54036099902e9a69d6';
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  /** A file in this test's folder, and where it is. */
  const put = (file: string, bytes: Buffer | string): string => {
    const at = path.join(dir, file);
    fs.writeFileSync(at, bytes);
    return at;
  };
  const trace = (name = 'trace', bytes: Buffer | string = 'PK-trace'): ResultFile => ({
    name,
    contentType: 'application/zip',
    path: put(`${name}-${SHA1}.zip`, bytes),
  });
  const video = (name = 'video'): ResultFile => ({
    name,
    contentType: 'video/webm',
    path: put(`${name}-${SHA1}.webm`, 'webm-bytes'),
  });
  const shot = (name: string, bytes: Buffer = PNG): ResultFile => ({
    name,
    contentType: 'image/png',
    path: put(`${name}-${SHA1}.png`, bytes),
  });
  const json = (name: string): ResultFile => ({
    name,
    contentType: 'application/json',
    path: put(`${name}-${SHA1}.json`, '{"ok":true}'),
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Drives the pauses of the retries by a fake timer; the disk and the fake network still take real turns. */
  async function settled<T>(work: Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let done = false;
    const ended = work.finally(() => {
      done = true;
    });
    // No cap on the turns: the disk takes as long as the machine takes (a busy runner needs far more than a
    // fixed count of turns), and once the loop stops nobody fires the next pause, so the test just hangs.
    // The test's own timeout is the bound; the loop also ends when `afterEach` puts the real timers back.
    while (!done && vi.isFakeTimers()) {
      await vi.advanceTimersByTimeAsync(5_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return ended;
  }

  async function report(results: PendingResult[], opts: PlatformOptions = {}) {
    const known = Object.fromEntries(results.map((r) => [r.keys[0]!.value, `tc-${r.keys[0]!.value}`]));
    const p = platform({ known, ...opts });
    const cfg = config(p.fetchImpl);
    const run = await startRun(cfg);
    for (const r of results) await run.add(r);
    await run.finish();
    return { ...p, run, cfg };
  }
  const found = (cfg: ReporterConfig): number => logOf(cfg).filter((l) => l === FOUND).length;
  const zero = { uploaded: 0, skipped: 0, failed: 0 };

  it('puts a file to its link with the headers the link came with, then says it is there', async () => {
    const { seen, run, cfg } = await report([result('a', { files: [trace('trace', 'PK-trace')] })], { bucket: true });

    expect(seen.asked.map((a) => a.files)).toEqual([[{ name: 'trace.zip', contentType: 'application/zip', size: 8 }]]);
    expect(seen.puts).toHaveLength(1);
    expect(seen.puts[0]?.url).toContain('https://bucket.test/results/id-a/file-1');
    expect(seen.puts[0]?.bytes.toString()).toBe('PK-trace');
    // Exactly the link's: the type it is signed on, no length of ours (fetch writes the body's), and not our token.
    expect(seen.puts[0]?.headers).toEqual({ 'content-type': 'application/zip' });
    expect(seen.completes).toEqual(['file-1']);
    expect(seen.files).toEqual([]);
    expect(run.stats.otherFiles).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
    expect(seen.order.at(-1)).toBe('event:finish');
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 1 file(s) uploaded to your bucket');
  });

  it('takes every kind there, a picture over the database’s 2 MB and a text it would not hold included, and counts them together', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024);
    const { seen, run, cfg } = await report(
      [result('a', { files: [shot('big', big), json('api'), trace(), video()] })],
      { bucket: true },
    );

    expect(seen.puts.map((p) => p.bytes.length).sort((x, y) => x - y)).toEqual([8, 10, 11, big.length]);
    expect(seen.completes).toHaveLength(4);
    expect(seen.files).toEqual([]);
    expect(run.stats).toMatchObject({
      screenshots: { uploaded: 1, skipped: 0, failed: 0 },
      textFiles: { uploaded: 1, skipped: 0, failed: 0 },
      otherFiles: { uploaded: 2, skipped: 0, failed: 0 },
    });
    expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 4 file(s) uploaded to your bucket');
  });

  it('sends a text a test attached as a body as those bytes', async () => {
    const { seen } = await report(
      [result('a', { files: [{ name: 'console.log', contentType: 'text/plain; charset=utf-8', body: Buffer.from('привіт') }] })],
      { bucket: true },
    );

    expect(seen.asked[0]?.files).toEqual([
      { name: 'console.log', contentType: 'text/plain; charset=utf-8', size: Buffer.byteLength('привіт') },
    ]);
    expect(seen.puts[0]?.bytes.toString()).toBe('привіт');
  });

  describe('says that the bucket was found', () => {
    it('once for the run, however many files and results go to it', async () => {
      const { cfg } = await report(
        [result('a', { files: [trace('t1'), trace('t2')] }), result('b', { files: [video()] })],
        { bucket: true },
      );

      expect(found(cfg)).toBe(1);
      // Before the summary, and not in it.
      expect(logOf(cfg).indexOf(FOUND)).toBeLessThan(logOf(cfg).length - 1);
    });

    it('not at all for a run that has nothing to upload, bucket or not', async () => {
      const { cfg } = await report([result('a')], { bucket: true });

      expect(found(cfg)).toBe(0);
      expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted');
    });

    it('not at all without a bucket, whatever goes to the database', async () => {
      const { cfg, seen } = await report([result('a', { files: [shot('a'), json('b')] })]);

      expect(seen.files).toHaveLength(2);
      expect(found(cfg)).toBe(0);
      expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 1 screenshot(s) uploaded · 1 text file(s) uploaded');
    });
  });

  describe('without a bucket', () => {
    it('sends a picture and a text the way it always did, and puts nothing anywhere else', async () => {
      const { seen, run } = await report([result('a', { files: [shot('a'), json('b')] })]);

      expect(seen.files.map((f) => f.url).sort()).toEqual([
        'https://api.test/v1/results/id-a/files?name=a.png',
        'https://api.test/v1/results/id-a/files?name=b.json',
      ]);
      expect(seen.puts).toEqual([]);
      expect(seen.completes).toEqual([]);
      expect(run.stats).toMatchObject({
        screenshots: { uploaded: 1, skipped: 0, failed: 0 },
        textFiles: { uploaded: 1, skipped: 0, failed: 0 },
      });
    });

    it('says once for the run that a trace or a video is not stored, and counts every one', async () => {
      const { seen, run, cfg } = await report([
        result('a', { files: [trace('t1'), trace('t2')] }),
        result('b', { files: [video()] }),
      ]);

      expect(seen.puts).toEqual([]);
      expect(logOf(cfg).filter((l) => l.endsWith(NOT_STORED))).toHaveLength(1);
      expect(logOf(cfg).find((l) => l.endsWith(NOT_STORED))).toMatch(/^plune: "(t1\.zip|t2\.zip|video\.webm)" not stored — /);
      expect(run.stats.otherFiles).toEqual({ uploaded: 0, skipped: 3, failed: 0 });
      expect(logOf(cfg).at(-1)).toBe('plune: 2 accepted · 3 file(s) not stored (no bucket connected)');
    });
  });

  describe('a bucket that is there but does not take a file', () => {
    it('says a closed run in the platform’s words, once, and the result stays (409, no code)', async () => {
      const { seen, run, cfg } = await report([result('a', { files: [trace()] }), result('b', { files: [video()] })], {
        uploadsFailure: { status: 409, error: 'the run is closed — its results stand' },
      });

      expect(seen.puts).toEqual([]);
      expect(run.stats).toMatchObject({ accepted: 2, deferred: 0, otherFiles: { uploaded: 0, skipped: 0, failed: 2 } });
      expect(logOf(cfg).filter((l) => l.startsWith('plune: could not upload'))).toEqual([
        'plune: could not upload a file (the run is closed — its results stand) — its result is reported without it.',
      ]);
      expect(seen.events.map((e) => e.body['event'])).toEqual(['finish']);
      expect(logOf(cfg).at(-1)).toBe('plune: 2 accepted · 2 file(s) failed to upload');
    });

    it.each([
      [409, 'too_many_files'],
      [413, 'file_too_large'],
    ])('names the file and the code the platform gave when it answers %i', async (status, code) => {
      const { seen, run, cfg } = await report([result('a', { files: [trace()] })], {
        uploadsFailure: { status, error: 'no', code },
      });

      expect(seen.puts).toEqual([]);
      expect(run.stats).toMatchObject({ accepted: 1, otherFiles: { uploaded: 0, skipped: 0, failed: 1 } });
      expect(logOf(cfg)).toContain(`plune: "trace.zip" not uploaded to your bucket (${code}) — its result is reported without it.`);
    });

    it('does not let one warning silence another: a 503 on a PUT, then a 413 on the next file, are both said', async () => {
      const { run, cfg } = await settled(
        report([result('a', { files: [trace('t1'), trace('t2')] })], {
          bucket: true,
          putStatuses: [503],
          uploadsFailure: { status: 413, error: 'too big', code: 'file_too_large', only: 't2.zip' },
        }),
      );

      expect(run.stats.otherFiles).toEqual({ uploaded: 0, skipped: 0, failed: 2 });
      expect(logOf(cfg)).toContain('plune: "t1.zip" not uploaded to your bucket (bucket_503) — its result is reported without it.');
      expect(logOf(cfg)).toContain('plune: "t2.zip" not uploaded to your bucket (file_too_large) — its result is reported without it.');
    });

    it('is a plain warning when the check finds no file (404, no code) or no bucket any more (409 not_connected)', async () => {
      const gone = await report([result('a', { files: [trace()] })], {
        bucket: true,
        completeFailure: { status: 404, error: "file 'file-1' not found" },
      });
      expect(logOf(gone.cfg)).toContain('plune: "trace.zip" not uploaded to your bucket (http_404) — its result is reported without it.');

      const lost = await report([result('a', { files: [trace()] })], {
        bucket: true,
        completeFailure: { status: 409, error: 'the project has no bucket any more', code: 'not_connected' },
      });
      expect(logOf(lost.cfg)).toContain('plune: "trace.zip" not uploaded to your bucket (not_connected) — its result is reported without it.');
      expect(lost.run.stats).toMatchObject({ accepted: 1, deferred: 0 });
    });

    it.each([
      [410, 'upload_expired'],
      [422, 'file_missing'],
      [503, 'bucket_unreachable'],
    ])('is a warning when the bucket is asked and answers %i, and the import does not fail', async (status, code) => {
      const { seen, run, cfg } = await settled(
        report([result('a', { files: [trace()] })], { bucket: true, completeFailure: { status, error: 'no', code } }),
      );

      expect(seen.puts).toHaveLength(1);
      expect(run.stats).toMatchObject({ accepted: 1, deferred: 0, otherFiles: { uploaded: 0, skipped: 0, failed: 1 } });
      expect(logOf(cfg)).toContain(`plune: "trace.zip" not uploaded to your bucket (${code}) — its result is reported without it.`);
      expect(seen.events.map((e) => e.body['event'])).toEqual(['finish']);
      expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 0 file(s) uploaded to your bucket, 1 failed to upload');
    });
  });

  describe('the summary of a project with a bucket', () => {
    it('labels as "no bucket connected" only what the platform said has nowhere to go; the other skips have their own reasons', async () => {
      const { run, cfg } = await report(
        [result('a', { files: [trace(), { name: '_hidden', contentType: 'application/zip', path: put('hidden.zip', 'x') }] })],
        { bucket: true },
      );

      expect(run.stats.otherFiles).toEqual({ uploaded: 1, skipped: 1, failed: 0 });
      expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 1 file(s) uploaded to your bucket, 1 skipped');
    });

    it('keeps the label for a file the platform turned away before the bucket was found', async () => {
      // One result first, answered "no storage"; the bucket appears for the next (a project that connected one mid-run).
      const p = platform({ known: { a: 'tc-a', b: 'tc-b' }, bucket: true });
      let calls = 0;
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/files/uploads') && (calls += 1) === 1) {
          const asked = JSON.parse(String(init?.body)) as { files: { name: string }[] };
          return new Response(JSON.stringify({ files: [{ name: asked.files[0]?.name, skipped: 'no_storage' }] }), { status: 200 });
        }
        return p.fetchImpl(url as string, init);
      }) as unknown as typeof fetch;
      const cfg = config(fetchImpl);
      const run = await startRun(cfg);
      await run.add(result('a', { files: [trace('t1')] }));
      await run.flush();
      await run.add(result('b', { files: [trace('t2'), { name: '_hidden', contentType: 'application/zip', path: put('hidden2.zip', 'x') }] }));
      await run.finish();

      expect(logOf(cfg).at(-1)).toBe('plune: 2 accepted · 1 file(s) uploaded to your bucket, 1 skipped (no bucket connected), 1 skipped');
    });

    it('names a file that could not be put, and counts it', async () => {
      const { run, cfg } = await settled(
        report([result('a', { files: [trace(), video()] })], { bucket: true, putStatuses: [200, 400] }),
      );

      expect(run.stats.otherFiles).toEqual({ uploaded: 1, skipped: 0, failed: 1 });
      expect(logOf(cfg).at(-1)).toBe('plune: 1 accepted · 1 file(s) uploaded to your bucket, 1 failed to upload');
    });
  });

  describe('a link that expired (403 on the PUT)', () => {
    it('is asked for again, once, and the file goes to the new one', async () => {
      const { seen, run } = await report([result('a', { files: [trace()] })], { bucket: true, putStatuses: [403, 200] });

      expect(seen.asked).toHaveLength(2);
      expect(seen.puts.map((p) => p.url.split('?')[0])).toEqual([
        'https://bucket.test/results/id-a/file-1',
        'https://bucket.test/results/id-a/file-2',
      ]);
      expect(seen.completes).toEqual(['file-2']);
      expect(run.stats.otherFiles).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
    });

    it('is a warning when the new one is refused too: no third link, no complete', async () => {
      const { seen, run, cfg } = await report([result('a', { files: [trace()] })], { bucket: true, putStatuses: [403] });

      expect(seen.asked).toHaveLength(2);
      expect(seen.puts).toHaveLength(2);
      expect(seen.completes).toEqual([]);
      expect(run.stats.otherFiles).toEqual({ uploaded: 0, skipped: 0, failed: 1 });
      expect(logOf(cfg)).toContain('plune: "trace.zip" not uploaded to your bucket (bucket_403) — its result is reported without it.');
    });
  });

  describe('a bucket that does not answer', () => {
    it.each([
      ['a 5xx', [503]],
      ['the network', ['network']],
    ] as const)('is tried three more times after %s, then it is a warning', async (_what, putStatuses) => {
      const { seen, run, cfg } = await settled(
        report([result('a', { files: [trace()] })], { bucket: true, putStatuses: [...putStatuses] }),
      );

      expect(seen.puts).toHaveLength(4);
      expect(seen.completes).toEqual([]);
      expect(run.stats).toMatchObject({ accepted: 1, otherFiles: { uploaded: 0, skipped: 0, failed: 1 } });
      expect(logOf(cfg).filter((l) => l.includes('not uploaded to your bucket'))).toHaveLength(1);
    });

    it('is forgiven when one of the tries is answered', async () => {
      const { seen, run } = await settled(
        report([result('a', { files: [trace()] })], { bucket: true, putStatuses: [503, 'network', 503, 200] }),
      );

      expect(seen.puts).toHaveLength(4);
      expect(seen.completes).toEqual(['file-1']);
      expect(run.stats.otherFiles).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
    });
  });

  describe('a platform older than the uploads route (404, not JSON)', () => {
    it('sends a picture and a text the way 0.17 did, asks once, and leaves a trace as not stored', async () => {
      const { seen, run, cfg } = await report([result('a', { files: [shot('s'), json('j'), trace()] })], { uploadsMissing: true });

      expect(seen.asked).toHaveLength(1);
      expect(seen.files.map((f) => f.url).sort()).toEqual([
        'https://api.test/v1/results/id-a/files?name=j.json',
        'https://api.test/v1/results/id-a/files?name=s.png',
      ]);
      expect(run.stats).toMatchObject({
        screenshots: { uploaded: 1, skipped: 0, failed: 0 },
        textFiles: { uploaded: 1, skipped: 0, failed: 0 },
        otherFiles: { uploaded: 0, skipped: 1, failed: 0 },
      });
      expect(logOf(cfg).some((l) => l.includes('(other)'))).toBe(false);
    });

    it('does not ask again for the files of later results', async () => {
      const { seen } = await report([result('a', { files: [shot('s')] }), result('b', { files: [shot('t')] })], { uploadsMissing: true });

      expect(seen.asked).toHaveLength(1);
      expect(seen.files).toHaveLength(2);
    });
  });

  it('waits out a 429 of the bucket as it does a 5xx, and then goes through', async () => {
    const { seen, run } = await settled(
      report([result('a', { files: [trace()] })], { bucket: true, putStatuses: [429, 200], putRetryAfter: '7' }),
    );

    expect(seen.puts).toHaveLength(2);
    expect(run.stats.otherFiles).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
  });

  it('puts no more than the stated number of files at once (4 here; the default is 16)', async () => {
    let open!: () => void;
    const putHold = new Promise<void>((resolve) => {
      open = resolve;
    });
    const p = platform({ known: { a: 'tc-a' }, bucket: true, putHold });
    const run = await startRun(config(p.fetchImpl, { uploadConcurrency: 4 }));
    await run.add(result('a', { files: Array.from({ length: 12 }, (_, i) => trace(`t${i}`)) }));
    const finishing = run.finish();
    // Four are waiting for their answer, and the rest have to wait for those: give the others every chance to come.
    for (let turn = 0; turn < 500 && p.seen.puts.length < 4; turn += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(p.seen.puts).toHaveLength(4);
    open();
    await finishing;

    expect(p.seen.puts).toHaveLength(12);
    expect(p.seen.maxPuts).toBe(4);
    expect(run.stats.otherFiles.uploaded).toBe(12);
  });

  describe('no link is ever printed', () => {
    /** Every word the run said, by the session or by the process, with the file names it was told. */
    async function everythingSaid(opts: PlatformOptions, files: ResultFile[]): Promise<string> {
      const out: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        out.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
      vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        out.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
      const p = platform({ known: { a: 'tc-a' }, ...opts });
      // No `log`: the default one is the process's stderr, as it is in a CI job.
      const run = await startRun({
        apiUrl: 'https://api.test',
        token: TOKEN,
        fallbackPath: path.join(dir, 'pending.jsonl'),
        fetchImpl: p.fetchImpl,
      });
      await run.add(result('a', { files }));
      await run.finish();
      vi.restoreAllMocks();
      return out.join('');
    }
    const clean = (said: string): void => {
      expect(said).not.toMatch(/https?:\/\//i);
      expect(said).not.toContain('bucket.test');
      expect(said).not.toContain('SIGNATURE_NEVER_PRINT_ME');
      expect(said).not.toContain('X-Amz');
      expect(said).not.toContain('api.test');
    };

    it('when the files go there', async () => {
      const said = await everythingSaid({ bucket: true }, [trace(), video()]);
      expect(said).toContain('storage bucket found');
      clean(said);
    });

    it('when the network fails with a message that holds the address', async () => {
      const said = await settled(everythingSaid({ bucket: true, putStatuses: ['network'] }, [trace()]));
      expect(said).toContain('not uploaded to your bucket (network)');
      clean(said);
    });

    it.each([[403], [503]])('when the bucket answers %i', async (status) => {
      const said = await settled(everythingSaid({ bucket: true, putStatuses: [status] }, [trace()]));
      expect(said).toContain(`(bucket_${status})`);
      clean(said);
    });

    it('when the platform refuses the check or the link', async () => {
      clean(
        await settled(
          everythingSaid({ bucket: true, completeFailure: { status: 422, error: 'no', code: 'file_missing' } }, [trace()]),
        ),
      );
      clean(await everythingSaid({ uploadsFailure: { status: 413, error: 'gone', code: 'file_too_large' } }, [trace()]));
    });

    it('when there is no bucket', async () => {
      clean(await everythingSaid({}, [trace(), shot('s')]));
    });
  });

  it('keeps a file’s stats at zero for a result that had none', async () => {
    const { run } = await report([result('a')], { bucket: true });
    expect(run.stats).toMatchObject({ screenshots: zero, textFiles: zero, otherFiles: zero });
  });
});

/**
 * cli#156: the platform keeps a key as its kind and its value, and two kinds can hold one string — a Qase `7` and a TestRail `7`
 * are two cases. Everything this side remembers about a key has to tell them apart the same way, or a result lands on the other
 * case in silence.
 */
describe('one value in two kinds — the kind is part of the key (cli#156)', () => {
  const caseOf = (seen: Seen) => Object.fromEntries(seen.results.flatMap((b) => b.results).map((r) => [r['resultKey'], r['testCaseId']]));
  const known = { 'qase:7': 'tc-qase', 'testrail:7': 'tc-testrail' };

  it.each([500, 1])('records each result on the case of its own kind (batches of %i)', async (batchSize) => {
    const { seen, fetchImpl } = platform({ known });
    const run = await startRun(config(fetchImpl, { batchSize }));
    await run.add(result('a', { keys: [{ kind: 'qase', value: '7' }] }));
    await run.add(result('b', { keys: [{ kind: 'testrail', value: '7' }] }));
    await run.finish();

    expect(caseOf(seen)).toEqual({ 'a#0': 'tc-qase', 'b#0': 'tc-testrail' });
  });

  it('keeps a key that names no kind apart from one that does', async () => {
    // The public type lets a key omit its kind; the platform then ranks the kinds itself, and that answer is not the Qase one.
    const { seen, fetchImpl } = platform({ known: { 'qase:7': 'tc-qase', '7': 'tc-ranked' } });
    const run = await startRun(config(fetchImpl));
    await run.add(result('a', { keys: [{ kind: 'qase', value: '7' }] }));
    await run.add(result('b', { keys: [{ value: '7' }] }));
    await run.finish();

    expect(caseOf(seen)).toEqual({ 'a#0': 'tc-qase', 'b#0': 'tc-ranked' });
  });

  it('names the case of each kind in the run’s list of expected tests', async () => {
    const { seen, fetchImpl } = platform({ known });
    await startRun(config(fetchImpl), [[{ kind: 'qase', value: '7' }], [{ kind: 'testrail', value: '7' }]]);

    const configuration = seen.starts[0]?.body['configuration'] as { expected: { testCaseId?: string }[] };
    expect(configuration.expected.map((e) => e.testCaseId)).toEqual(['tc-qase', 'tc-testrail']);
  });

  it('offers both tests when neither has a case', async () => {
    const { seen, fetchImpl } = platform();
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    const where = { title: 'cart › adds an item', specRef: 'e2e/checkout.spec.ts:12' };
    await run.add(result('a', { keys: [{ kind: 'qase', value: '7' }], ...where }));
    await run.add(result('b', { keys: [{ kind: 'testrail', value: '7' }], ...where }));
    await run.finish();

    expect(seen.discovered[0]?.body['discovered']).toHaveLength(2);
  });

  it('records the result of a case the platform created, though the platform names the test by another of its keys', async () => {
    const { seen, fetchImpl } = platform({ discoverOutcomes: ['created'] });
    const run = await startRun(config(fetchImpl, { offerDiscovered: true }));
    // A Playwright test with a Qase id in its metadata: the adapter sends that key first, and the platform ranks `playwright-id` above it.
    await run.add(
      result('pw-9', {
        keys: [{ kind: 'qase', value: 'Q-9' }, { kind: 'playwright-id', value: 'pw-9' }],
        title: 'cart › adds an item',
        specRef: 'e2e/checkout.spec.ts:12',
      }),
    );
    await run.finish();

    expect(caseOf(seen)).toEqual({ 'pw-9#0': 'tc-new-pw-9' });
  });
});

describe('a token refused by production', () => {
  const HINT =
    'The address that refused it is https://api.plune.ai. A token from a beta account works only on the beta: ' +
    'run "plune login" with a token from https://app.plune.ai, or set PLUNE_API_URL=https://beta-api.plune.ai ' +
    'to keep using the beta account.';

  it('at the start of the run: the line names the address and the two ways on', async () => {
    // The start is the first request, so a token of a beta account is refused here and not at the results.
    const { fetchImpl } = platform({ startStatus: 401 });
    const cfg = config(fetchImpl, { apiUrl: 'https://api.plune.ai' });
    await startRun(cfg);
    const line = logOf(cfg).find((l) => l.includes('could not start the run'));
    expect(line).toContain(`Results will be written to ${cfg.fallbackPath}. ${HINT}`);
  });

  it('a 403 at the start or at the results is not a wrong address: no address, no beta', async () => {
    const start = config(platform({ startStatus: 403 }).fetchImpl, { apiUrl: 'https://api.plune.ai' });
    await startRun(start);
    const results = config(platform({ known: { a: 'tc' }, resultsFailure: { status: 403, error: 'forbidden' } }).fetchImpl, {
      apiUrl: 'https://api.plune.ai',
    });
    const run = await startRun(results);
    await run.add(result('a'));
    await run.finish();
    expect(logOf(results).some((l) => l.includes('the API token was refused'))).toBe(true);
    for (const l of [...logOf(start), ...logOf(results)]) {
      expect(l).not.toContain('The address that refused it');
      expect(l).not.toContain('beta');
    }
  });
});

describe('the fallback file nobody named', () => {
  it('is not written through a link that leads out of the folder: the run is refused before anything is sent', async () => {
    fs.mkdirSync(path.join(dir, 'project'));
    fs.mkdirSync(path.join(dir, 'outside'));
    fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'project', '.plune'), 'junction');
    vi.stubEnv('PLUNE_FALLBACK', '');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(path.join(dir, 'project'));
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    try {
      await expect((async () => startRun({ token: TOKEN, fetchImpl, log: () => {} }))()).rejects.toThrow(/PLUNE_FALLBACK/);
      expect(fetchImpl).not.toHaveBeenCalled();
      await startRun({ token: TOKEN, fetchImpl, log: () => {}, fallbackPath: path.join(dir, 'outside', 'mine.jsonl') });
    } finally {
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
