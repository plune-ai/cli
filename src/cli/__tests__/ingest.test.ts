import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  formatIngestResult,
  handleIngest,
  reportIngestFailure,
  IngestHttpError,
  IngestNetworkError,
  IngestNotLoggedInError,
  IngestTokenRejectedError,
} from '../commands/ingest.js';
import { CairnArtifactShapeError, readCairnRun } from '../commands/cairn-artifact.js';
import { jobCalls, jobRoutes, jobsFetch, platformJobs } from './job-platform.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): string => path.join(here, 'fixtures', 'cairn', name);

const okFetch = (body: unknown, status = 201): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

const deps = (over: Partial<Parameters<typeof handleIngest>[0]> = {}) => ({
  dir: fixture('design'),
  apiUrl: 'https://api.test',
  loadToken: () => 'plune_test_token',
  fetchImpl: okFetch({ runId: 'run-1', linked: 0, proposed: 29, skipped: 0 }),
  ...over,
});

describe('handleIngest', () => {
  it('uploads the run and returns the counters the server reported', async () => {
    expect(await handleIngest(deps())).toEqual({ runId: 'run-1', linked: 0, proposed: 29, skipped: 0 });
  });

  it('posts to the ingest endpoint, with the token as a bearer credential', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    await handleIngest(
      deps({
        fetchImpl: (async (url: string, init: RequestInit) => {
          seen = { url, init };
          return new Response('{}', { status: 201 });
        }) as unknown as typeof fetch,
      }),
    );
    expect(seen?.url).toBe('https://api.test/v1/ingest/cairn');
    expect((seen?.init.headers as Record<string, string>).authorization).toBe('Bearer plune_test_token');
  });

  it('sends the read payload, not the raw artifact', async () => {
    let body: Record<string, unknown> = {};
    await handleIngest(
      deps({
        fetchImpl: (async (_u: string, init: RequestInit) => {
          body = JSON.parse(init.body as string) as Record<string, unknown>;
          return new Response('{}', { status: 201 });
        }) as unknown as typeof fetch,
      }),
    );
    expect(body).toMatchObject({ schemaVersion: 1, run: { mode: 'design' } });
    // Cairn's own detail stays on Cairn's side of the boundary.
    expect(body).not.toHaveProperty('pageSemantics');
    expect(body).not.toHaveProperty('scores');
  });

  // Auth is checked before the directory is read: telling a logged-out user to log in should not
  // require parsing a run first.
  it('refuses without a token, before reading anything', async () => {
    await expect(handleIngest(deps({ loadToken: () => null, dir: fixture('nope') }))).rejects.toThrow(
      IngestNotLoggedInError,
    );
  });

  it('turns a rejected token into its own error rather than a generic HTTP one', async () => {
    await expect(handleIngest(deps({ fetchImpl: okFetch({ error: 'nope' }, 401) }))).rejects.toThrow(
      IngestTokenRejectedError,
    );
    await expect(handleIngest(deps({ fetchImpl: okFetch({ error: 'nope' }, 401) }))).rejects.toThrow('The address that refused it is https://api.test.');
  });

  it('reports an unreachable API without leaking the transport error', async () => {
    const err = await handleIngest(
      deps({ fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IngestNetworkError);
    expect((err as Error).message).not.toMatch(/ECONNREFUSED/);
  });

  // A refusal must upload nothing at all — that is the difference between "we did not record this"
  // and "we recorded half of it".
  it('uploads nothing when the run cannot be read safely', async () => {
    let called = false;
    await expect(
      handleIngest(
        deps({
          dir: fixture('legacy'),
          fetchImpl: (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch,
        }),
      ),
    ).rejects.toThrow(/0\.7\.0/);
    expect(called).toBe(false);
  });

  it('CLI · ingest · mcp run · uploads a cairn mcp-test run as mode mcp, with the verdicts it judged', async () => {
    let body: { run?: { mode?: string }; cases?: { verdict?: string }[] } = {};
    await handleIngest(
      deps({
        dir: path.join(fixture('mcp'), 'judged'),
        fetchImpl: (async (_u: string, init: RequestInit) => {
          body = JSON.parse(init.body as string) as typeof body;
          return new Response('{}', { status: 201 });
        }) as unknown as typeof fetch,
      }),
    );
    expect(body.run?.mode).toBe('mcp');
    expect(body.cases).toHaveLength(54);
    expect(body.cases?.filter((c) => c.verdict !== undefined)).toHaveLength(5);
  });

  /** The real design run in a new directory, its first two cases given a trace link each. */
  const withTraces = async (first: string, second: string): Promise<string> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ingest-trace-'));
    const report = JSON.parse(await fs.readFile(path.join(fixture('design'), 'report.json'), 'utf8')) as { testCases: Record<string, unknown>[] };
    report.testCases[0]!['traceUrl'] = first;
    report.testCases[1]!['traceUrl'] = second;
    await fs.writeFile(path.join(dir, 'report.json'), JSON.stringify(report), 'utf8');
    return dir;
  };

  it('CLI · ingest · sends the trace link of a case, leaves out one that is not a plain https link, and says so', async () => {
    const dir = await withTraces('https://trace.example.com/project/p1/traces/t1', 'http://trace.example.com/project/p1/traces/t2');
    let body: { cases?: Record<string, unknown>[] } = {};
    const result = await handleIngest(
      deps({
        dir,
        fetchImpl: (async (_u: string, init: RequestInit) => {
          body = JSON.parse(init.body as string) as typeof body;
          return new Response('{}', { status: 201 });
        }) as unknown as typeof fetch,
      }),
    );
    expect(body.cases).toHaveLength(29);
    expect(body.cases?.[0]?.['traceUrl']).toBe('https://trace.example.com/project/p1/traces/t1');
    expect(body.cases?.filter((c) => 'traceUrl' in c)).toHaveLength(1);
    expect(result.notes).toHaveLength(1);
    expect(formatIngestResult(result)).toMatch(/^plune: .*trace link not sent \(must be an https address\)/);
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('reportIngestFailure — what the user can fix vs what they can retry', () => {
  const say = (): { out: string[]; write: (s: string) => void } => {
    const out: string[] = [];
    return { out, write: (s) => out.push(s) };
  };

  it.each([
    ['no token', new IngestNotLoggedInError(), 2],
    ['rejected token', new IngestTokenRejectedError(), 2],
    ['unreadable mcp run', new CairnArtifactShapeError('mcp-evidence.json', '[0]', 'must be an object'), 2],
    ['unreachable api', new IngestNetworkError('https://api.test'), 1],
    ['server error', new IngestHttpError(500, 'boom'), 1],
  ])('%s exits %i with a message', (_label, err, code) => {
    const { out, write } = say();
    expect(reportIngestFailure(err, write)).toBe(code);
    expect(out.join('')).not.toBe('');
  });

  it('never prints the token, whatever went wrong', () => {
    const { out, write } = say();
    reportIngestFailure(new IngestTokenRejectedError(), write);
    expect(out.join('')).not.toMatch(/plune_/);
  });

  it('leaves an error it does not recognise to the caller', () => {
    expect(reportIngestFailure(new Error('something else'), () => {})).toBeNull();
  });
});

describe('formatIngestResult', () => {
  // The counters ARE the report (Plune FR-9). Each must be visible, including a zero — "0 proposed"
  // is the answer to "did it queue anything", and hiding it would leave the reader guessing.
  it('shows all three counters even when they are zero', () => {
    const out = formatIngestResult({ runId: 'r1', linked: 0, proposed: 0, skipped: 0 });
    expect(out).toMatch(/0 result\(s\) attached/);
    expect(out).toMatch(/0 case\(s\) proposed/);
    expect(out).toMatch(/0 skipped/);
  });

  it('tells the reader where proposed cases went', () => {
    expect(formatIngestResult({ runId: 'r1', linked: 1, proposed: 2, skipped: 3 })).toMatch(/review/i);
  });

  // A repeat is answered with the first ingest's counters: printing them as new sends the reader to look for proposals nobody queued.
  it('says a repeat was already ingested and names the run, without the counters as if new', () => {
    const out = formatIngestResult({ runId: 'r1', linked: 1, proposed: 30, skipped: 0, repeat: true, files: ['0 session file(s) uploaded'] });
    expect(out).toMatch(/already ingested/i);
    expect(out).toContain('r1');
    expect(out).not.toMatch(/case\(s\) proposed|result\(s\) attached/);
    expect(out).toContain('0 session file(s) uploaded');
  });
});

// An ingest shows in the platform's queue from start to end, as `plune sync` does since 0.30.2.
describe('CLI · ingest · a run the platform already recorded', () => {
  it('marks the result a repeat when the platform answers 200, and not when it answers 201', async () => {
    const counters = { runId: 'run-1', linked: 0, proposed: 30, skipped: 0 };
    expect(await handleIngest(deps({ fetchImpl: okFetch(counters, 200) }))).toMatchObject({ ...counters, repeat: true });
    expect((await handleIngest(deps({ fetchImpl: okFetch(counters, 201) }))).repeat).toBeUndefined();
  });
});

describe('CLI · ingest · job reporting, held to the platform contract', () => {
  const COUNTERS = { runId: 'run-1', linked: 0, proposed: 29, skipped: 0 };
  const ingest = (fn: typeof fetch) => handleIngest(deps({ fetchImpl: fn }));
  const imported = (jobs: Parameters<typeof jobsFetch>[0]) => jobsFetch(jobs, { status: 201, body: COUNTERS });

  it('opens a job of kind ingest, names the run it landed in, and completes it, every call taken', async () => {
    const cases = (await readCairnRun(fixture('design'))).cases.length;
    const { fn, calls } = imported(platformJobs);
    expect(await ingest(fn)).toEqual(COUNTERS);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.test/v1/jobs',
      'POST https://api.test/v1/ingest/cairn',
      'PATCH https://api.test/v1/jobs/job_1/progress',
      'PATCH https://api.test/v1/jobs/job_1/state',
    ]);
    expect(jobCalls(calls).map((c) => c.status)).toEqual([201, 200, 200]);
    const [open, progress, state] = jobCalls(calls);
    // `ingest` is a kind the panel has words for (`app/src/i18n/en.json`: `queue.kind.ingest`).
    expect(open?.body).toEqual({ kind: 'ingest', subjectName: 'design', progress: { done: 0, total: cases } });
    // The run id the ingest answered is the job's subject: the run page lists the jobs naming it.
    expect(progress?.body).toEqual({ done: cases, total: cases, subjectId: 'run-1' });
    expect(state?.body).toEqual({ state: 'completed' });
  });

  it('fails the job with the line the CLI prints when the import fails, and still throws', async () => {
    const { fn, calls } = jobsFetch(platformJobs, { status: 500, body: { error: 'boom' } });
    const err = await ingest(fn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IngestHttpError);
    expect(jobRoutes(calls)).toEqual(['201 POST https://api.test/v1/jobs', '200 PATCH https://api.test/v1/jobs/job_1/state']);
    expect(jobCalls(calls)[1]?.body).toEqual({ state: 'failed', reason: (err as Error).message });
    expect(JSON.stringify(calls)).not.toContain('plune_test_token');
  });

  it.each([404, 405])('changes nothing, exit code included, against a server that answers %i for the jobs route', async (status) => {
    const older = () => new Response('{}', { status });
    const ok = imported(older);
    expect(await ingest(ok.fn)).toEqual(COUNTERS);
    expect(jobCalls(ok.calls)).toHaveLength(1); // the open, nothing after it

    const failing = jobsFetch(older, { status: 500, body: { error: 'boom' } });
    const err = await ingest(failing.fn).catch((e: unknown) => e);
    expect(reportIngestFailure(err, () => {})).toBe(1);
    expect(jobCalls(failing.calls)).toHaveLength(1);
  });

  it('does not fail the ingest when job reporting errors, and says what went wrong first', async () => {
    let n = 0;
    const { fn } = imported((call) => {
      n += 1;
      if (n === 1) return platformJobs(call);
      throw new TypeError(n === 2 ? 'network down' : 'socket hang up');
    });
    expect(await ingest(fn)).toEqual({ ...COUNTERS, jobProblem: 'network down' });
    expect(n, 'the state report is still tried after the progress report failed').toBe(3);
  });

  it('does not fail the ingest when opening the job answers 500, and says so', async () => {
    const { fn, calls } = imported(() => new Response('nope', { status: 500 }));
    expect(await ingest(fn)).toEqual({ ...COUNTERS, jobProblem: 'HTTP 500' });
    expect(jobCalls(calls)).toHaveLength(1);
  });
});

describe('CLI · ingest · observations.json of an exploration', () => {
  const observation = (over: Record<string, unknown> = {}) => ({
    kind: 'request-failed',
    severity: 'high',
    title: 'Applying a coupon answers 500',
    page: 'https://shop.example.com/cart?code=‹v›',
    repro: ['Open https://shop.example.com/cart', 'Fill "Coupon"', 'Click button "Apply"'],
    evidence: 'POST https://shop.example.com/api/cart/coupon → 500',
    ...over,
  });
  /** The real design run in a new directory, with `observations.json` written as given (a string as is). */
  const withObservations = async (file?: unknown): Promise<string> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ingest-obs-'));
    await fs.copyFile(path.join(fixture('design'), 'report.json'), path.join(dir, 'report.json'));
    if (file !== undefined) {
      await fs.writeFile(path.join(dir, 'observations.json'), typeof file === 'string' ? file : JSON.stringify(file), 'utf8');
    }
    return dir;
  };
  const wrap = (observations: unknown[], schemaVersion: unknown = 1) => ({ schemaVersion, runId: 'run_8d31', url: 'https://shop.example.com', observations });
  const capture = (answer: Record<string, unknown> = { runId: 'run-1', linked: 0, proposed: 29, skipped: 0, observed: 2 }) => {
    const seen: { body?: Record<string, unknown> } = {};
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      seen.body = JSON.parse(init.body as string) as Record<string, unknown>;
      return new Response(JSON.stringify(answer), { status: 201 });
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  };

  it('CLI · ingest · sends the observations with the run and prints how many were queued', async () => {
    const dir = await withObservations(wrap([observation(), observation({ kind: 'dead-click', severity: 'low', title: 'Save changed nothing' })]));
    const { seen, fetchImpl } = capture();
    const result = await handleIngest(deps({ dir, fetchImpl }));
    expect(seen.body?.['observations']).toEqual([observation(), observation({ kind: 'dead-click', severity: 'low', title: 'Save changed nothing' })]);
    expect(result.observed).toBe(2);
    expect(formatIngestResult(result)).toContain('  Observations: 2 queued');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('CLI · ingest · a run without the file sends no observations and prints no line for them', async () => {
    const dir = await withObservations();
    const { seen, fetchImpl } = capture({ runId: 'run-1', linked: 0, proposed: 29, skipped: 0 });
    const result = await handleIngest(deps({ dir, fetchImpl }));
    expect(seen.body).not.toHaveProperty('observations');
    expect(formatIngestResult(result)).not.toContain('Observations');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('CLI · ingest · a broken file or another version refuses the run with exit 2, and nothing is uploaded', async () => {
    for (const file of ['{ not json', JSON.stringify([]), JSON.stringify({ schemaVersion: 1 }), wrap([], 2)]) {
      const dir = await withObservations(file);
      let called = false;
      const err = await handleIngest(deps({ dir, fetchImpl: (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch })).catch((e: unknown) => e);
      expect(reportIngestFailure(err, () => undefined)).toBe(2);
      expect(called).toBe(false);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('CLI · ingest · leaves out an unknown kind with a line, and cuts values over the platform bounds', async () => {
    const long = observation({ title: 'x'.repeat(250), repro: Array.from({ length: 60 }, (_, i) => `Click ${i} ${'y'.repeat(500)}`), evidence: 'e'.repeat(2500) });
    const dir = await withObservations(wrap([observation({ kind: 'slow-page' }), observation({ severity: 'critical' }), long]));
    const { seen, fetchImpl } = capture({ runId: 'run-1', linked: 0, proposed: 29, skipped: 0, observed: 1 });
    const result = await handleIngest(deps({ dir, fetchImpl }));
    const sent = seen.body?.['observations'] as { title: string; repro: string[]; evidence: string }[];
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toHaveLength(200);
    expect(sent[0]!.repro).toHaveLength(50);
    expect(sent[0]!.repro.every((s) => s.length <= 400)).toBe(true);
    expect(sent[0]!.evidence).toHaveLength(2000);
    expect(result.notes).toEqual([
      'plune: 2 observation(s) of a kind or shape this CLI does not know — not sent.',
      "plune: some observations carry text over the platform's bounds — sent cut.",
    ]);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
