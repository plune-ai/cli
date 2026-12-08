import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRunImport } from '../run-import.js';
import { NoTokenError, RunCommandError } from '../run-lifecycle.js';
import { XmlParseError, UnknownFormatError } from '../../../importers/index.js';

/**
 * `plune run import` is the keyless door into the product, so what it must never do is look like it
 * worked when it did not: an empty summary, a cheerful count with nothing in Plune, a report that
 * half-parsed. Each of those has its own test below.
 */

const TOKEN = 'tok-import';

interface Seen {
  path: string;
  body: Record<string, unknown>;
  /** An upload's type and bytes — its body is the file, not JSON. */
  file?: { type: string; bytes: Buffer };
}

function platform(
  resolveTo: (key: string) => string | null = () => 'tc-1',
  discoveryOutcome: 'queued' | 'known' | 'created' = 'queued',
  /** A `created` answer names the new case; an older platform does not. */
  createdIds = true,
) {
  const seen: Seen[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url).replace('https://api.test', '');
    if (/\/v1\/files\/(uploads|complete|direct)-batch$/.test(target)) return new Response('404 Not Found', { status: 404 });
    if (target.includes('/files?name=')) {
      const bytes = Buffer.from(init?.body as Uint8Array);
      seen.push({ path: target, body: {}, file: { type: (init?.headers as Record<string, string>)['content-type']!, bytes } });
      return json(201, { id: 'f-1', size: bytes.length });
    }
    // A project without a bucket: what the database takes goes the old way, the rest has nowhere to go.
    if (target.endsWith('/files/uploads')) {
      const { files } = JSON.parse(String(init?.body)) as { files: { name: string; contentType: string; size: number }[] };
      return json(200, {
        files: files.map((f) => {
          const type = f.contentType.split(';')[0]!.trim();
          const takes = ['image/png', 'image/jpeg', 'image/webp', 'application/json', 'text/plain'].includes(type);
          return takes && f.size <= (type.startsWith('image/') ? 2 * 1024 * 1024 : 512 * 1024)
            ? { name: f.name, direct: true }
            : { name: f.name, skipped: 'no_storage' };
        }),
      });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seen.push({ path: target, body });

    if (target === '/v1/runs') return json(201, { run: { id: 'r-9' }, joined: false });
    if (target === '/v1/test-cases/resolve') {
      const keys = (body['keys'] ?? []) as { kind?: string; value: string }[];
      return json(200, { results: keys.map((key) => ({ key, testCaseId: resolveTo(key.value) })) });
    }
    if (target === '/v1/review-items/discovered') {
      const discovered = (body['discovered'] ?? []) as { keys: { value: string }[] }[];
      return json(200, {
        results: discovered.map((d) => ({
          key: d.keys[0],
          outcome: discoveryOutcome,
          ...(discoveryOutcome !== 'created' ? { id: 'ri-1' } : createdIds ? { id: `tc-new-${d.keys[0]!.value}` } : {}),
        })),
      });
    }
    if (target.endsWith('/results')) {
      const results = (body['results'] ?? []) as { resultKey: string }[];
      return json(200, {
        items: results.map((r, index) => ({ index, resultKey: r.resultKey, status: 'accepted', id: `res-${index}` })),
        counts: { accepted: results.length, duplicate: 0, conflict: 0, rejected: 0 },
      });
    }
    return json(200, { run: { id: 'r-9' }, changed: true });
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const REPORT = `<testsuites>
  <testsuite name="cart" timestamp="2026-09-09T10:00:00.000Z" file="tests/cart.spec.ts">
    <testcase classname="cart" name="adds an item" time="0.1"/>
    <testcase classname="cart" name="rejects a negative quantity" time="0.2">
      <failure message="expected 1 to be 0"/>
    </testcase>
  </testsuite>
</testsuites>`;

let dir = '';
const lines: string[] = [];

function write(name: string, text: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

const deps = (fetchImpl: typeof fetch) => ({
  apiUrl: 'https://api.test',
  token: TOKEN,
  fetchImpl,
  write: (l: string) => void lines.push(l),
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-import-'));
  lines.length = 0;
  // The run opens with the commit and branch of the CI it runs in, so these tests are not
  // to know which CI that is: on GitHub Actions every run here would open with the job's own.
  for (const marker of ['GITHUB_ACTIONS', 'GITLAB_CI', 'JENKINS_URL']) vi.stubEnv(marker, '');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('plune run import', () => {
  it('turns a report nobody here wrote into a run', async () => {
    const { seen, fetchImpl } = platform();
    const out = await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });

    expect(out.format).toBe('junit');
    expect(out.parsed).toBe(2);
    expect(out.accepted).toBe(2);
    expect(seen.map((s) => s.path)).toContain('/v1/runs');
    expect(seen.some((s) => s.path === '/v1/runs/r-9/results')).toBe(true);
    expect(lines.join('\n')).toContain('Read 2 result(s) from a junit report');
  });

  // The import sends the reporter's way, so a job of a matrix lands in its combination too.
  it('sends the combination PLUNE_CONFIGURATION names with the results, and refuses one it cannot read before sending', async () => {
    vi.stubEnv('PLUNE_CONFIGURATION', 'Browser=Chrome');
    const { seen, fetchImpl } = platform();
    await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });
    const batches = seen.filter((s) => s.path === '/v1/runs/r-9/results');
    expect(batches.map((s) => s.body['configuration'])).toEqual([{ Browser: 'Chrome' }]);

    vi.stubEnv('PLUNE_CONFIGURATION', 'Browser=Chrome;browser=Firefox');
    const refused = platform();
    await expect(handleRunImport({ ...deps(refused.fetchImpl), file: write('results.xml', REPORT) })).rejects.toThrow(
      /^PLUNE_CONFIGURATION: "browser=Firefox" names the group "Browser" a second time/,
    );
    expect(refused.seen).toEqual([]);
  });

  it('names the run after --name, and after the folder, the time and where it ran without it', async () => {
    const named = platform();
    await handleRunImport({ ...deps(named.fetchImpl), file: write('results.xml', REPORT), name: 'report-1' });
    expect(named.seen.find((s) => s.path === '/v1/runs')?.body['title']).toBe('report-1');

    const plain = platform();
    await handleRunImport({ ...deps(plain.fetchImpl), file: write('results.xml', REPORT) });
    expect(plain.seen.find((s) => s.path === '/v1/runs')?.body['title']).toMatch(/ · \d{4}-\d\d-\d\d \d\d:\d\d · (ci|local)$/);
  });

  it('tells the platform which tests the report accounts for', async () => {
    // The file IS the complete list of what ran, so the platform can derive what never ran from it
    // — and one resolve request answers every test instead of one request per result.
    const { seen, fetchImpl } = platform();
    await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });

    const start = seen.find((s) => s.path === '/v1/runs');
    expect((start?.body['configuration'] as { expected?: unknown[] })?.expected).toHaveLength(2);
    expect(seen.filter((s) => s.path === '/v1/test-cases/resolve')).toHaveLength(1);
    expect(start?.body['meta']).toMatchObject({ runner: 'junit' });
  });

  it('reads the format from the file, and lets the caller say it outright', async () => {
    const { fetchImpl } = platform();
    const report = write('anything.txt', REPORT);

    expect((await handleRunImport({ ...deps(fetchImpl), file: report })).format).toBe('junit');
    expect(
      (await handleRunImport({ ...deps(fetchImpl), file: report, format: 'junit' })).format,
    ).toBe('junit');
  });

  describe('a test the platform has no case for', () => {
    it('is counted, and not offered to anyone’s queue by default', async () => {
      // A reporter that filled a stranger's review queue on first run would teach the team to
      // ignore the queue. Asking is the switch.
      const { seen, fetchImpl } = platform(() => null);
      const out = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT) });

      expect(out.unresolved).toBe(2);
      expect(out.offered).toBe(0);
      expect(seen.some((s) => s.path === '/v1/review-items/discovered')).toBe(false);
      expect(lines.join('\n')).toContain('pass --create');
    });

    it('is offered when asked for', async () => {
      const { seen, fetchImpl } = platform(() => null);
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('r.xml', REPORT),
        create: true,
      });

      expect(out.offered).toBe(2);
      const offer = seen.find((s) => s.path === '/v1/review-items/discovered');
      expect(offer?.body['discovered']).toHaveLength(2);
      expect(lines.join('\n')).toContain('2 unknown test(s) offered to the review queue');
      // The cause and the way out, not just the fact.
      expect(lines.join('\n')).toContain('do not count on the run until approved');
      expect(lines.join('\n')).toContain('add `junit` under Settings → Trusted sources');
    });

    it('does not tell you to pass the flag you just passed', async () => {
      // Found by running it against beta, not by a test: a second import of the same report offers
      // nothing NEW — every test is already queued — and the summary said «pass --create», which
      // was already on the command line. A hint that ignores what the user typed reads as the
      // command not having heard them.
      // Everything offered comes back `known`: the queue has seen these tests before.
      const { fetchImpl } = platform(() => null, 'known');
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('r.xml', REPORT),
        create: true,
      });

      expect(out.offered).toBe(0);
      expect(lines.join('\n')).not.toContain('pass --create');
      expect(lines.join('\n')).toContain('already in the review queue');
    });

    /**
     * A trusted source answers the offer instead of queueing it — and the
     * reporter counted only `queued`, so a run that filled a project with cases printed nothing at
     * all about them. That is the same shape as every silence that has cost a day here: the work
     * happened, the accounting did not, and there is nobody to complain to.
     */
    it('says what a trusted source created, instead of reporting that nothing happened', async () => {
      const { fetchImpl } = platform(() => null, 'created');
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('r.xml', REPORT),
        create: true,
      });

      expect(out.created).toBe(2);
      expect(out.offered).toBe(0);
      expect(lines.join('\n')).toContain('2 unknown test(s) became cases without review');
      // And NOT the queue advice. These tests never entered a queue, so a line pointing at one
      // sends the reader to an empty screen to look for work that was already done.
      expect(lines.join('\n')).not.toContain('already in the review queue');
      expect(lines.join('\n')).not.toContain('pass --create');
    });

    describe('a trusted source', () => {
      const resultPosts = (seen: Seen[]) => seen.filter((s) => s.path === '/v1/runs/r-9/results');
      const sentCases = (seen: Seen[]) =>
        resultPosts(seen).flatMap((s) => (s.body['results'] as { testCaseId?: string }[]).map((r) => r.testCaseId));

      it('records the result of every case it created, in the same run', async () => {
        const { seen, fetchImpl } = platform(() => null, 'created');
        const out = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT), create: true });

        expect(out.created).toBe(2);
        expect(out.accepted).toBe(2);
        expect(out.deferred).toBe(0);
        expect(sentCases(seen)).toHaveLength(2);
        expect(sentCases(seen).every((id) => typeof id === 'string' && id.startsWith('tc-new-'))).toBe(true);
        // After the offer and before the run closed.
        const paths = seen.map((s) => s.path);
        expect(paths.indexOf('/v1/runs/r-9/results')).toBeGreaterThan(paths.indexOf('/v1/review-items/discovered'));
        expect(paths.indexOf('/v1/runs/r-9/results')).toBeLessThan(paths.indexOf('/v1/runs/r-9/events'));
        expect(lines.join('\n')).toContain('2 added as cases (trusted source) and their results recorded');
      });

      it('behaves as before against a platform that names no case', async () => {
        const { seen, fetchImpl } = platform(() => null, 'created', false);
        const out = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT), create: true });

        expect(out.created).toBe(2);
        expect(out.accepted).toBe(0);
        expect(resultPosts(seen)).toHaveLength(0);
        expect(lines.join('\n')).toContain('2 added as cases (trusted source)');
        expect(lines.join('\n')).not.toContain('their results recorded');
      });

      it('never sends the result of a test that was only queued', async () => {
        const { seen, fetchImpl } = platform(() => null, 'queued');
        await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT), create: true });
        expect(resultPosts(seen)).toHaveLength(0);
      });

      it('keeps a result it could not deliver in the fallback file, and does not claim it was recorded', async () => {
        const fallback = path.join(dir, 'pending.jsonl');
        vi.stubEnv('PLUNE_FALLBACK', fallback);
        const { fetchImpl } = platform(() => null, 'created');
        const refusing = (async (url: string | URL | Request, init?: RequestInit) =>
          String(url).endsWith('/results') ? json(500, { error: 'boom' }) : fetchImpl(url, init)) as unknown as typeof fetch;
        const out = await handleRunImport({ ...deps(refusing), file: write('r.xml', REPORT), create: true });

        expect(out.deferred).toBe(2);
        const stored = fs.readFileSync(fallback, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { results: { testCaseId?: string }[] });
        expect(stored.flatMap((b) => b.results).map((r) => r.testCaseId?.slice(0, 7))).toEqual(['tc-new-', 'tc-new-']);
        expect(lines.join('\n')).not.toContain('their results recorded');
      });
    });

    it('says how many the report locates nowhere, instead of dropping them in silence', async () => {
      // Without a file or a classname there is no `specRef`, so the core cannot offer the test —
      // and a count that never appears is the same as the test never existing.
      const { fetchImpl } = platform(() => null);
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('r.xml', '<testsuite name="s"><testcase name="floating"/></testsuite>'),
        create: true,
      });

      expect(out.unlocatable).toBe(1);
      expect(out.offered).toBe(0);
      expect(lines.join('\n')).toContain('carry no file or class in the report');
    });
  });

  describe('when it cannot do the job', () => {
    it('refuses without a token rather than filing everything away as deferred', async () => {
      // A session with no token writes to the fallback file and reports success — right for a
      // reporter that must never break a build, wrong for a command a person just typed.
      const { fetchImpl } = platform();
      await expect(
        handleRunImport({ apiUrl: 'https://api.test', token: '', fetchImpl, file: write('r.xml', REPORT) }),
      ).rejects.toThrow(NoTokenError);
    });

    it('names the file and the line when the report is malformed', async () => {
      const { fetchImpl } = platform();
      await expect(
        handleRunImport({ ...deps(fetchImpl), file: write('r.xml', '<testsuite>\n<testcase name="t">\n') }),
      ).rejects.toThrow(XmlParseError);
    });

    it('refuses a file that is neither format instead of importing zero results', async () => {
      const { fetchImpl } = platform();
      await expect(
        handleRunImport({ ...deps(fetchImpl), file: write('notes.md', '# just some notes') }),
      ).rejects.toThrow(UnknownFormatError);
    });

    it('refuses a report that parses but holds nothing', async () => {
      // "Imported 0 results" beside a green tick is the shape of a silent failure: the operator
      // reads a success and the run they expected is not there.
      const { fetchImpl } = platform();
      await expect(
        handleRunImport({ ...deps(fetchImpl), file: write('r.xml', '<testsuites></testsuites>') }),
      ).rejects.toThrow(RunCommandError);
    });

    it('says so when the file is not there', async () => {
      const { fetchImpl } = platform();
      await expect(
        handleRunImport({ ...deps(fetchImpl), file: path.join(dir, 'nope.xml') }),
      ).rejects.toThrow(/Cannot read/);
    });
  });

  /**
   * The verb has to survive a run where nothing landed.
   *
   * When the platform is unreachable the line read «Imported 555 result(s) … 0 accepted, 0 already
   * there, 0 unmatched» — the first half announcing success, the second half three zeros. A reader
   * stops at the verb and takes the rest for detail, which is how a run that reached nobody gets
   * read as a run that worked.
   *
   * `Read` is true of every outcome, because it describes the FILE, and the file was read.
   */
  it('says what it read, not what it landed, when nothing landed', async () => {
    const { fetchImpl } = platform(() => null);
    await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });

    expect(lines.some((l) => l.includes('Imported'))).toBe(false);
    expect(lines.some((l) => l.includes('Read 2 result(s)'))).toBe(true);
  });

  /**
   * A queue that fills up mid-import.
   *
   * The review queue holds at most 1000 waiting items. A mature suite arriving for the first time
   * is bigger than that — this repository's own is 2029 — so the offer stops partway, and what the
   * person is told at that moment decides whether the import ever finishes.
   *
   * Offers go out in batches of 500. The count that matters is not the batch that was refused, it
   * is everything still unoffered after it: the batch AND every batch behind it, which the loop
   * abandons.
   */
  describe('more unmatched tests than the review queue can hold', () => {
    const REPORT_OF = (n: number): string => {
      const cases = Array.from(
        { length: n },
        (_, i) => `<testcase classname="big" name="case ${i}" time="0.1"/>`,
      ).join('');
      return `<testsuites><testsuite name="big" timestamp="2026-09-09T10:00:00.000Z" file="tests/big.spec.ts">${cases}</testsuite></testsuites>`;
    };

    /**
     * What the platform answers a refused offer with, word for word (`src/server/db/quota.ts`) — the
     * queue's ceiling first, which is what this fake has always answered.
     */
    const QUEUE_FULL =
      'review queue quota reached — at most 1000 items waiting. Approve or reject what is already in the queue to make room.';
    const CASE_LIMIT =
      'test case quota reached — at most 5000 cases per project. Delete cases you no longer need, or ask an operator to raise the limit.';

    /**
     * Nothing resolves, and the platform accepts `acceptBatches` batches of offers before it refuses
     * the rest, as `refusal` says — a full queue unless told otherwise.
     */
    function fullQueue(
      acceptBatches: number,
      refusal: { status: number; error: string } = { status: 429, error: QUEUE_FULL },
    ) {
      const seen: Seen[] = [];
      let offers = 0;
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url).replace('https://api.test', '');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seen.push({ path: target, body });

        if (target === '/v1/runs') return json(201, { run: { id: 'r-9' }, joined: false });
        if (target === '/v1/test-cases/resolve') {
          const keys = (body['keys'] ?? []) as { kind?: string; value: string }[];
          return json(200, { results: keys.map((key) => ({ key, testCaseId: null })) });
        }
        if (target === '/v1/review-items/discovered') {
          offers += 1;
          if (offers > acceptBatches) return json(refusal.status, { error: refusal.error });
          const discovered = (body['discovered'] ?? []) as { keys: { value: string }[] }[];
          return json(200, {
            results: discovered.map((d) => ({ key: d.keys[0], outcome: 'queued', id: 'ri-1' })),
          });
        }
        if (target.endsWith('/results')) {
          return json(200, { items: [], counts: { accepted: 0, duplicate: 0, conflict: 0, rejected: 0 } });
        }
        return json(200, { run: { id: 'r-9' }, changed: true });
      }) as unknown as typeof fetch;
      return { seen, fetchImpl };
    }

    it('counts everything left unoffered, not the one batch that was refused', async () => {
      // 1200 unmatched in batches of 500: 500 queued, 500 refused, 200 never attempted.
      const { fetchImpl } = fullQueue(1);
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('big.xml', REPORT_OF(1200)),
        create: true,
      });

      expect(out.offered).toBe(500);
      // Naming 500 here would be naming the refused batch and forgetting the 200 behind it.
      expect(out.unoffered).toBe(700);
    });

    it('says another round is needed, rather than that the queue already has them', async () => {
      const { fetchImpl } = fullQueue(1);
      await handleRunImport({
        ...deps(fetchImpl),
        file: write('big.xml', REPORT_OF(1200)),
        create: true,
      });

      const text = lines.join(' ');
      // The old line said the unmatched tests were "already in the review queue". 700 of them were
      // not in it, had never been in it, and would not be until somebody emptied it and ran again.
      expect(text).not.toContain('already in the review queue');
      expect(text).toContain('700');
      expect(text).toMatch(/import .* again|run .* again|again/i);
    });

    it('says the queue is full, with what to do about a queue, when the platform says the queue is', async () => {
      const { fetchImpl } = fullQueue(0);
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('big.xml', REPORT_OF(3)),
        create: true,
      });

      expect(out).toMatchObject({ unoffered: 3, unofferedWhy: 'queue' });
      expect(lines).toContain(
        '3 more could not be offered — the review queue is full. Approve or reject what is waiting, then import this report again to offer the rest.',
      );
    });

    /**
     * plune-ai/cli#71. The line said the queue was full for every refusal — under the platform's own
     * line saying the project had reached its case limit, where emptying a queue helps nothing:
     * approving an entry makes a case, and the platform refuses that the same way.
     */
    it('at the case limit says so, and what to do about cases — not that the queue is full', async () => {
      const { fetchImpl } = fullQueue(0, { status: 429, error: CASE_LIMIT });
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('big.xml', REPORT_OF(3)),
        create: true,
      });

      expect(out).toMatchObject({ unoffered: 3, unofferedWhy: 'cases' });
      expect(lines.join('\n')).not.toContain('the review queue is full');
      expect(lines).toContain(
        '3 more could not be offered — the project is at its test case limit. Delete cases you no longer need, or ask an operator to raise the limit, then import this report again to offer the rest.',
      );
      // Above it, the platform's own words, which name the limit.
      expect(lines.join('\n')).toContain(
        `could not offer 3 unknown test(s) for review (quota exceeded (no Retry-After) — ${CASE_LIMIT})`,
      );
    });

    it('for any other reason points at the reason above, and advises nothing about a queue or cases', async () => {
      const { fetchImpl } = fullQueue(0, { status: 404, error: "no run 'r-9' — check the id" });
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('big.xml', REPORT_OF(3)),
        create: true,
      });

      expect(out).toMatchObject({ unoffered: 3, unofferedWhy: 'other' });
      expect(lines).toContain(
        '3 more could not be offered — the reason is in the "could not offer" line above.',
      );
      expect(lines.join('\n')).not.toContain('the review queue is full');
      expect(lines.join('\n')).not.toContain('test case limit');
    });

    it('shows the suite moving while a long import is under way', async () => {
      // 1200 results at 100 per batch is twelve silent round trips. A person watching a first
      // import of a mature suite has no way to tell a slow import from a hung one.
      const { fetchImpl } = fullQueue(99);
      await handleRunImport({
        ...deps(fetchImpl),
        file: write('big.xml', REPORT_OF(1200)),
        create: true,
      });

      expect(lines.some((l) => l.includes('of 1200') && l.includes('sent'))).toBe(true);
    });
  });

  /**
   * A shared run is the whole reason `--key` exists, and it is the one thing import could not do.
   *
   * `PLUNE_SHARED_RUN` has been read into `keepOpen` since the reporter needed it, and `env.test.ts`
   * checks all four ways of setting it. Nothing checked that anything ACTS on it: import called
   * `finish()` unconditionally, so the first of two jobs closed the run and the second was answered
   * 409 and wrote its results to a fallback file. Green step, green CI, quarter of a suite missing.
   *
   * That is why these assert on the REQUEST rather than on a return value. The loss happened on the
   * wire, in a call nobody made a claim about.
   */
  describe('a run several jobs report into', () => {
    const finishes = (seen: Seen[]): Seen[] =>
      seen.filter((s) => s.path.endsWith('/events') && s.body['event'] === 'finish');

    afterEach(() => {
      delete process.env['PLUNE_SHARED_RUN'];
      delete process.env['PLUNE_PROCEED'];
    });

    it.each(['PLUNE_SHARED_RUN', 'PLUNE_PROCEED'])('leaves the run open when %s is set', async (name) => {
      process.env[name] = '1';
      const { seen, fetchImpl } = platform();
      await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });

      expect(finishes(seen)).toEqual([]);
      // The results still go — leaving the run open is about who closes it, not about withholding.
      expect(seen.some((s) => s.path === '/v1/runs/r-9/results')).toBe(true);
      expect(lines.some((l) => l.includes('plune run finish r-9'))).toBe(true);
    });

    it('closes the run when nothing says another job is coming', async () => {
      const { seen, fetchImpl } = platform();
      await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });

      expect(finishes(seen)).toHaveLength(1);
    });

    // `--key K` reads as «every report with K is one run»; without PLUNE_SHARED_RUN the first one closes it.
    it('CLI · run import · --key without PLUNE_SHARED_RUN warns that this import closes the run', async () => {
      const { fetchImpl } = platform();
      await handleRunImport({ ...deps(fetchImpl), file: write('a.xml', REPORT), key: 'K' });

      expect(lines.filter((l) => l.includes('closes the run'))).toEqual([
        'plune: this import closes the run with key "K" when it is done. To add more reports to it, set PLUNE_SHARED_RUN=1 on every import but the last, or import a folder with all the XML files in one command.',
      ]);
    });

    it('CLI · run import · --key with PLUNE_SHARED_RUN does not warn', async () => {
      process.env['PLUNE_SHARED_RUN'] = '1';
      const { fetchImpl } = platform();
      await handleRunImport({ ...deps(fetchImpl), file: write('a.xml', REPORT), key: 'K' });

      expect(lines.some((l) => l.includes('closes the run'))).toBe(false);
    });

    // 0.48.1: the second import was answered 409, its results went to the fallback file, and the step exited 0.
    it('CLI · run import · a second --key K into the closed run exits non-zero and says why', async () => {
      vi.stubEnv('PLUNE_FALLBACK', path.join(dir, 'pending.jsonl'));
      const { fetchImpl: open } = platform();
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) =>
        String(url).endsWith('/v1/runs/r-9/results')
          ? json(409, { error: "run 'r-9' is closed to new results" })
          : open(url, init)) as unknown as typeof fetch;

      const second = handleRunImport({ ...deps(fetchImpl), file: write('b.xml', REPORT), key: 'K' });

      await expect(second).rejects.toBeInstanceOf(RunCommandError);
      await expect(second).rejects.toThrow(/run r-9 is already closed.*2 result\(s\).*PLUNE_SHARED_RUN=1.*folder/s);
    });
  });

  /**
   * What did not reach Plune is said on the line people and workflows already read, and in
   * GitHub Actions once more where a run's annotations show it; the CI run comes from the report the
   * runner wrote, never from the machine that happens to import it.
   */
  describe('what was not delivered, and the CI run', () => {
    const BUILD = 'https://github.com/acme/shop/actions/runs/42';
    const playwrightReport = (buildHref: string) =>
      JSON.stringify({
        config: { rootDir: '/nowhere/here', metadata: { ci: { buildHref } } },
        suites: [
          {
            title: 'a.spec.ts',
            file: 'a.spec.ts',
            specs: [{ title: 't', file: 'a.spec.ts', line: 1, tests: [{ id: 'id-1', results: [{ status: 'passed', retry: 0 }] }] }],
          },
        ],
      });
    /** The command's own summary — after the session's `plune: …` line, which comes first. */
    const readLine = () => lines.find((l) => l.startsWith('Read '));
    const refusingResults = (inner: typeof fetch) =>
      (async (url: string | URL | Request, init?: RequestInit) =>
        String(url).endsWith('/results') ? json(413, { error: 'request body too large' }) : inner(url, init)) as unknown as typeof fetch;

    beforeEach(() => {
      vi.stubEnv('GITHUB_ACTIONS', '');
      vi.stubEnv('PLUNE_FALLBACK', path.join(dir, 'pending.jsonl'));
    });
    afterEach(() => vi.unstubAllEnvs());

    it('always says how many were not delivered, zero included, and the unmatched count reads as before', async () => {
      const { fetchImpl } = platform(() => null);
      await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });

      expect(readLine()).toBe('Read 2 result(s) from a junit report: 0 accepted, 0 already there, 2 unmatched, 0 not delivered.');
      // The pattern pre-release.yml and regression-beta.yml read the count with.
      expect(readLine()?.match(/[0-9]+ unmatched/)?.[0]).toBe('2 unmatched');
    });

    it('counts a refused batch as not delivered, keeps the fallback line, and exits as before', async () => {
      const { fetchImpl } = platform();
      const out = await handleRunImport({ ...deps(refusingResults(fetchImpl)), file: write('results.xml', REPORT) });

      expect(out.deferred).toBe(2);
      expect(readLine()).toBe('Read 2 result(s) from a junit report: 0 accepted, 0 already there, 0 unmatched, 2 not delivered.');
      expect(lines).toContain('2 could not be sent and are in the fallback file — "plune run report" retries them.');
      expect(lines.some((l) => l.startsWith('::warning::'))).toBe(false);
    });

    it('in GitHub Actions warns once when something was not delivered, and never when all was', async () => {
      vi.stubEnv('GITHUB_ACTIONS', 'true');
      const { fetchImpl } = platform();
      await handleRunImport({ ...deps(refusingResults(fetchImpl)), file: write('results.xml', REPORT) });
      expect(lines.filter((l) => l.startsWith('::warning::'))).toEqual([
        "::warning::2 result(s) were not delivered to Plune — see the reporting step's log.",
      ]);

      lines.length = 0;
      await handleRunImport({ ...deps(platform().fetchImpl), file: write('results.xml', REPORT) });
      expect(lines.some((l) => l.startsWith('::warning::'))).toBe(false);
    });

    it('opens the run with the CI run the report names, not this machine’s GITHUB_* (AC-04, AC-04b)', async () => {
      vi.stubEnv('GITHUB_SERVER_URL', 'https://github.com');
      vi.stubEnv('GITHUB_REPOSITORY', 'someone/else');
      vi.stubEnv('GITHUB_RUN_ID', '999');
      const { seen, fetchImpl } = platform();
      await handleRunImport({ ...deps(fetchImpl), file: write('report.json', playwrightReport(BUILD)) });

      expect(seen.find((s) => s.path === '/v1/runs')?.body['meta']).toEqual({ runner: 'playwright-json', ciUrl: BUILD });
    });

    it('opens the run without a link when the report’s is no web address, rather than being refused (AC-07b)', async () => {
      const { seen, fetchImpl } = platform();
      const out = await handleRunImport({ ...deps(fetchImpl), file: write('report.json', playwrightReport('javascript:alert(1)')) });

      expect(seen.find((s) => s.path === '/v1/runs')?.body['meta']).toEqual({ runner: 'playwright-json' });
      expect(out.runId).toBe('r-9');
    });
  });

  /**
   * The run opens with the commit and branch it ran at, read from the CI's own
   * variables — as `@plune-ai/playwright` reads them, and from the report's when it names a commit:
   * whoever imports may be another job, and this job's branch is not that commit's.
   */
  describe('the commit and branch the run opens with', () => {
    const SHA = '0123456789abcdef0123456789abcdef01234567';
    const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
    const BUILD = 'https://github.com/acme/shop/actions/runs/42';
    /** Playwright's report of a run under GitHub Actions: a commit, and no branch. */
    const playwrightReport = (commitHash: string) =>
      JSON.stringify({
        config: {
          rootDir: '/nowhere/here',
          metadata: {
            ci: {
              commitHref: `https://github.com/acme/shop/commit/${commitHash}`,
              commitHash,
              buildHref: BUILD,
            },
          },
        },
        suites: [
          {
            title: 'a.spec.ts',
            file: 'a.spec.ts',
            specs: [
              {
                title: 't',
                file: 'a.spec.ts',
                line: 1,
                tests: [{ id: 'id-1', results: [{ status: 'passed', retry: 0 }] }],
              },
            ],
          },
        ],
      });
    const environment = (vars: Record<string, string>): void => {
      for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
    };
    const opensWith = async (name: string, text: string): Promise<unknown> => {
      const { seen, fetchImpl } = platform();
      await handleRunImport({ ...deps(fetchImpl), file: write(name, text) });
      return seen.find((s) => s.path === '/v1/runs')?.body['meta'];
    };

    it('on a GitHub push: GITHUB_SHA, and the ref name as the branch', async () => {
      environment({
        GITHUB_ACTIONS: 'true',
        GITHUB_SHA: SHA,
        GITHUB_HEAD_REF: '',
        GITHUB_REF_NAME: 'main',
      });

      expect(await opensWith('results.xml', REPORT)).toEqual({
        runner: 'junit',
        sha: SHA,
        branch: 'main',
      });
    });

    it('on a GitHub pull request: the pull request’s own branch, not "12/merge"', async () => {
      environment({
        GITHUB_ACTIONS: 'true',
        GITHUB_SHA: SHA,
        GITHUB_HEAD_REF: 'feat/panel',
        GITHUB_REF_NAME: '12/merge',
      });

      expect(await opensWith('results.xml', REPORT)).toEqual({
        runner: 'junit',
        sha: SHA,
        branch: 'feat/panel',
      });
    });

    it('on GitLab: CI_COMMIT_SHA and CI_COMMIT_REF_NAME', async () => {
      environment({ GITLAB_CI: 'true', CI_COMMIT_SHA: SHA, CI_COMMIT_REF_NAME: 'release/1.4' });

      expect(await opensWith('results.xml', REPORT)).toEqual({
        runner: 'junit',
        sha: SHA,
        branch: 'release/1.4',
      });
    });

    it('on Jenkins: GIT_COMMIT and GIT_BRANCH', async () => {
      environment({
        JENKINS_URL: 'https://ci.acme.test/',
        GIT_COMMIT: SHA,
        GIT_BRANCH: 'origin/main',
      });

      expect(await opensWith('results.xml', REPORT)).toEqual({
        runner: 'junit',
        sha: SHA,
        branch: 'origin/main',
      });
    });

    it('outside a CI: the format and nothing else — a stray GIT_COMMIT is not a commit', async () => {
      environment({ GIT_COMMIT: SHA, GIT_BRANCH: 'main' });

      expect(await opensWith('results.xml', REPORT)).toEqual({ runner: 'junit' });
    });

    it('a Playwright report of this very commit: the commit it names, and this job’s branch — GitHub gives the report none', async () => {
      environment({
        GITHUB_ACTIONS: 'true',
        GITHUB_SHA: SHA,
        GITHUB_HEAD_REF: '',
        GITHUB_REF_NAME: 'main',
      });

      expect(await opensWith('report.json', playwrightReport(SHA))).toEqual({
        runner: 'playwright-json',
        ciUrl: BUILD,
        sha: SHA,
        branch: 'main',
      });
    });

    it('a Playwright report another job wrote: its own commit, and no branch that belongs to this job’s', async () => {
      environment({
        GITHUB_ACTIONS: 'true',
        GITHUB_SHA: SHA,
        GITHUB_HEAD_REF: '',
        GITHUB_REF_NAME: 'main',
      });

      expect(await opensWith('report.json', playwrightReport(OTHER))).toEqual({
        runner: 'playwright-json',
        ciUrl: BUILD,
        sha: OTHER,
      });
    });
  });

  /**
   * A Playwright JSON report names the files each attempt kept; the screenshots
   * among them go to their result — a passed test's too — once the batch that carries it is stored.
   */
  describe('the screenshots a Playwright report keeps', () => {
    // A 1×1 PNG.
    const PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    /** One test that passed, keeping these attachments. */
    const keeping = (attachments: unknown[]) =>
      JSON.stringify({
        config: {},
        suites: [
          {
            title: 'a.spec.ts',
            file: 'a.spec.ts',
            specs: [{ title: 't', file: 'a.spec.ts', line: 1, tests: [{ id: 'id-1', results: [{ status: 'passed', retry: 0, attachments }] }] }],
          },
        ],
      });

    it('uploads them to their results, a passed test’s included, and says how many', async () => {
      const shot = path.join(dir, 'test-finished-1.png');
      fs.writeFileSync(shot, PNG);
      const { seen, fetchImpl } = platform();
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write(
          'report.json',
          keeping([
            { name: 'screenshot', contentType: 'image/png', path: shot },
            { name: 'trace', contentType: 'application/zip', path: path.join(dir, 'trace.zip') },
          ]),
        ),
      });

      const uploads = seen.filter((s) => s.file !== undefined);
      // As Playwright's `screenshot` option names it: `screenshot`, at `test-finished-1.png`.
      expect(uploads.map((s) => s.path)).toEqual(['/v1/results/res-0/files?name=screenshot.png']);
      expect(uploads[0]?.file).toEqual({ type: 'image/png', bytes: PNG });
      // After the batch that stored the result, before the run is closed.
      const order = seen.map((s) => s.path);
      expect(order.indexOf('/v1/runs/r-9/results')).toBeLessThan(order.indexOf(uploads[0]!.path));
      expect(order.indexOf(uploads[0]!.path)).toBeLessThan(order.indexOf('/v1/runs/r-9/events'));
      expect(out.screenshots).toEqual({ uploaded: 1, skipped: 0, failed: 0 });
      expect(lines.join('\n')).toContain('1 screenshot(s) uploaded');
      // The line the workflows read stays as it was.
      expect(lines.find((l) => l.startsWith('Read '))).toBe(
        'Read 1 result(s) from a playwright-json report: 1 accepted, 0 already there, 0 unmatched, 0 not delivered.',
      );
    });

    it('counts a screenshot that is not on this machine as skipped, and still reports its result', async () => {
      // A report copied from another job: the files stayed on the runner that wrote it.
      const { fetchImpl } = platform();
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('report.json', keeping([{ name: 'screenshot', contentType: 'image/png', path: path.join(dir, 'elsewhere.png') }])),
      });

      expect(out).toMatchObject({ accepted: 1, deferred: 0, screenshots: { uploaded: 0, skipped: 1, failed: 0 } });
      expect(lines.join('\n')).toContain('0 screenshot(s) uploaded, 1 skipped');
    });

    it('says nothing about screenshots for a report that has none', async () => {
      const { fetchImpl } = platform();
      await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });

      expect(lines.some((l) => l.includes('screenshot'))).toBe(false);
    });
  });

  /**
   * The same report names JSON and text files: kept by `path`, or as the base64 of a
   * `body` when the test attached the bytes themselves. They go to their result as the screenshots do, and
   * are counted apart from them.
   */
  describe('the text files a Playwright report keeps', () => {
    // A 1×1 PNG.
    const PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    /** One test that passed, keeping these attachments. */
    const keeping = (attachments: unknown[]) =>
      JSON.stringify({
        config: {},
        suites: [
          {
            title: 'a.spec.ts',
            file: 'a.spec.ts',
            specs: [{ title: 't', file: 'a.spec.ts', line: 1, tests: [{ id: 'id-1', results: [{ status: 'passed', retry: 0, attachments }] }] }],
          },
        ],
      });
    const b64 = (text: string | Buffer): string => Buffer.from(text).toString('base64');
    /** The uploads, in path order: they go four at a time, and which is answered first is not something to read into. */
    const uploadsOf = (seen: Seen[]) =>
      seen.filter((s) => s.file !== undefined).sort((a, b) => (a.path < b.path ? -1 : 1));

    it('uploads a JSON kept as a file and a text kept as a body to their result, and says how many', async () => {
      const kept = path.join(dir, 'api-response-1a2b.json');
      fs.writeFileSync(kept, '{"items":[1,2,3]}');
      const { seen, fetchImpl } = platform();
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write(
          'report.json',
          keeping([
            { name: 'api-response', contentType: 'application/json', path: kept },
            { name: 'console.log', contentType: 'text/plain', body: b64('GET /cart 200 привіт\n') },
            { name: 'trace', contentType: 'application/zip', path: path.join(dir, 'trace.zip') },
          ]),
        ),
      });

      const uploads = uploadsOf(seen);
      expect(uploads.map((s) => s.path)).toEqual([
        '/v1/results/res-0/files?name=api-response.json',
        '/v1/results/res-0/files?name=console.log',
      ]);
      expect(uploads[0]?.file).toEqual({ type: 'application/json', bytes: Buffer.from('{"items":[1,2,3]}') });
      expect(uploads[1]?.file).toEqual({ type: 'text/plain', bytes: Buffer.from('GET /cart 200 привіт\n') });
      // After the batch that stored the result, before the run is closed.
      const order = seen.map((s) => s.path);
      expect(order.indexOf('/v1/runs/r-9/results')).toBeLessThan(order.indexOf(uploads[0]!.path));
      expect(order.indexOf(uploads[1]!.path)).toBeLessThan(order.indexOf('/v1/runs/r-9/events'));
      expect(out.textFiles).toEqual({ uploaded: 2, skipped: 0, failed: 0 });
      expect(out.screenshots).toEqual({ uploaded: 0, skipped: 0, failed: 0 });
      expect(lines.join('\n')).toContain('2 text file(s) uploaded');
      expect(lines.some((l) => l.includes('screenshot'))).toBe(false);
      // The line the workflows read stays as it was.
      expect(lines.find((l) => l.startsWith('Read '))).toBe(
        'Read 1 result(s) from a playwright-json report: 1 accepted, 0 already there, 0 unmatched, 0 not delivered.',
      );
    });

    it('counts the text files apart from the screenshots of the same result, one line for each', async () => {
      const shot = path.join(dir, 'test-finished-1.png');
      fs.writeFileSync(shot, PNG);
      const { fetchImpl } = platform();
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write(
          'report.json',
          keeping([
            { name: 'screenshot', contentType: 'image/png', path: shot },
            { name: 'api-response', contentType: 'application/json', body: b64('{}') },
          ]),
        ),
      });

      expect(out).toMatchObject({
        screenshots: { uploaded: 1, skipped: 0, failed: 0 },
        textFiles: { uploaded: 1, skipped: 0, failed: 0 },
      });
      expect(lines.join('\n')).toContain('1 screenshot(s) uploaded · 1 text file(s) uploaded');
    });

    it('counts what it leaves behind — over 512 KiB, not on this machine — and still reports the result', async () => {
      const { seen, fetchImpl } = platform();
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write(
          'report.json',
          keeping([
            { name: 'fine', contentType: 'text/plain', body: b64('x') },
            { name: 'huge', contentType: 'text/plain', body: b64(Buffer.alloc(512 * 1024 + 1, 'a')) },
            { name: 'elsewhere', contentType: 'application/json', path: path.join(dir, 'elsewhere.json') },
          ]),
        ),
      });

      expect(uploadsOf(seen).map((s) => s.path)).toEqual(['/v1/results/res-0/files?name=fine']);
      expect(out).toMatchObject({ accepted: 1, deferred: 0, textFiles: { uploaded: 1, skipped: 2, failed: 0 } });
      expect(lines.join('\n')).toContain('1 text file(s) uploaded, 2 skipped');
      // Why, once for each reason, is the session’s own line.
      expect(lines).toContain('plune: text file "huge" not uploaded — Plune takes a text file of at most 512 KiB.');
      expect(lines).toContain('plune: text file "elsewhere.json" not uploaded — the file cannot be read on this machine.');
    });

    it('counts a refused upload as one that could not be uploaded, and reports the result all the same', async () => {
      const { fetchImpl } = platform();
      const refusing = (async (url: string | URL | Request, init?: RequestInit) =>
        String(url).includes('/files?name=')
          ? json(415, { error: 'text is accepted as UTF-8 only' })
          : fetchImpl(url, init)) as typeof fetch;
      const out = await handleRunImport({
        ...deps(refusing),
        file: write('report.json', keeping([{ name: 'api-response', contentType: 'application/json', body: b64('{}') }])),
      });

      expect(out).toMatchObject({ accepted: 1, deferred: 0, textFiles: { uploaded: 0, skipped: 0, failed: 1 } });
      expect(lines.join('\n')).toContain('0 text file(s) uploaded, 1 failed to upload');
      expect(lines).toContain('plune: could not upload a text file (text is accepted as UTF-8 only) — its result is reported without it.');
    });

    it('leaves an image kept as a body alone, as before — nothing is uploaded, counted or said', async () => {
      const { seen, fetchImpl } = platform();
      const out = await handleRunImport({
        ...deps(fetchImpl),
        file: write('report.json', keeping([{ name: 'screenshot', contentType: 'image/png', body: b64(PNG) }])),
      });

      expect(uploadsOf(seen)).toEqual([]);
      expect(out).toMatchObject({ screenshots: { uploaded: 0, skipped: 0, failed: 0 }, textFiles: { uploaded: 0, skipped: 0, failed: 0 } });
      expect(lines.some((l) => l.includes('screenshot') || l.includes('text file'))).toBe(false);
    });

    it('says nothing about text files for a report that has none', async () => {
      const { fetchImpl } = platform();
      await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });

      expect(lines.some((l) => l.includes('text file'))).toBe(false);
    });
  });

  /**
   * `--fail-on-failures`: the exit code is the verdict the platform froze at `finish` — muted
   * failures outside `failed` and `broken` — and no verdict is no pass.
   */
  describe('--fail-on-failures', () => {
    /** The platform as above, whose `finish` answers with `summary` (or with `events`, when given). */
    const judging = (summary: unknown, events?: Response) => {
      const { seen, fetchImpl } = platform();
      const judged = (async (url: string | URL | Request, init?: RequestInit) =>
        String(url).endsWith('/events')
          ? (events ?? json(200, { run: { id: 'r-9', statusEvent: 'finished' }, summary, detached: 0 }))
          : fetchImpl(url, init)) as unknown as typeof fetch;
      return { seen, fetchImpl: judged };
    };
    const gated = (fetchImpl: typeof fetch) =>
      handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT), failOnFailures: true });

    beforeEach(() => vi.stubEnv('PLUNE_FALLBACK', path.join(dir, 'pending.jsonl')));
    afterEach(() => {
      delete process.env['PLUNE_PROCEED'];
    });

    // The report's failure is a muted case's: the platform counts it under `muted`, and the gate passes.
    it('passes a run whose only failure is muted', async () => {
      const { fetchImpl } = judging({ counts: { passed: 1, muted: 1 }, notRun: [], total: 2 });
      const out = await gated(fetchImpl);
      expect(out.gate).toBe(0);
      expect(lines).toContain('plune: gate passed — 0 failed · 0 broken · 0 not run · 1 muted');
    });

    it('fails a run with a counted failure', async () => {
      const { fetchImpl } = judging({ counts: { passed: 1, failed: 1 }, notRun: [], total: 2 });
      expect((await gated(fetchImpl)).gate).toBe(1);
    });

    it('fails a run with a case it expected and never got', async () => {
      const { fetchImpl } = judging({ counts: { passed: 2 }, notRun: ['tc-7'], total: 2 });
      expect((await gated(fetchImpl)).gate).toBe(1);
    });

    it('fails when the platform refused the finish', async () => {
      const { fetchImpl } = judging(undefined, json(409, { error: 'run is closed' }));
      expect((await gated(fetchImpl)).gate).toBe(1);
    });

    it('fails when the platform cannot be reached — the results wait in the fallback file', async () => {
      const unreachable = (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch;
      const out = await gated(unreachable);
      expect(out.deferred).toBe(2);
      expect(out.gate).toBe(1);
    });

    // A shard leaves the run open, so there is nothing frozen yet to pass on: the gate belongs on the step that finishes it.
    it('fails a run it leaves open, and says where the gate belongs', async () => {
      process.env['PLUNE_PROCEED'] = '1';
      const { seen, fetchImpl } = judging({ counts: { passed: 2 }, notRun: [], total: 2 });
      const out = await gated(fetchImpl);
      expect(seen.some((s) => s.path.endsWith('/events'))).toBe(false);
      expect(out.gate).toBe(1);
      expect(lines.join('\n')).toMatch(/left open/);
    });

    it('without the flag, the result carries no gate and the run is reported as before', async () => {
      const { fetchImpl } = judging({ counts: { passed: 1, failed: 1 }, notRun: [], total: 2 });
      const out = await handleRunImport({ ...deps(fetchImpl), file: write('results.xml', REPORT) });
      expect('gate' in out).toBe(false);
      expect(lines.some((l) => l.includes('gate'))).toBe(false);
    });
  });
});

describe('a platform that stops answering', () => {
  /** Answers the run's start, then goes silent on everything else; remembers whether `terminate` was tried. */
  function stalls(terminateAnswers: boolean) {
    const events: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url).replace('https://api.test', '');
      if (target === '/v1/runs') return json(201, { run: { id: 'r-9' }, joined: false });
      if (target === '/v1/test-cases/resolve') {
        const keys = (JSON.parse(String(init?.body)) as { keys: { value: string }[] }).keys;
        return json(200, { results: keys.map((key) => ({ key, testCaseId: 'tc-1' })) });
      }
      if (target === '/v1/runs/r-9/events' && (JSON.parse(String(init?.body)) as { event: string }).event === 'terminate') {
        events.push('terminate');
        if (terminateAnswers) return json(200, { run: { id: 'r-9', statusEvent: 'terminated' } });
      }
      return new Promise<Response>(() => undefined);
    }) as unknown as typeof fetch;
    return { events, fetchImpl };
  }

  it('gives up at the limit, terminates the run it opened, and says what happened in one line', async () => {
    const { events, fetchImpl } = stalls(true);
    const err = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT), timeoutSec: 0.05 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunCommandError);
    const message = (err as Error).message;
    expect(message).not.toContain('\n');
    expect(message).toMatch(/did not finish in 0\.05 s/);
    expect(message).toMatch(/may have received part of the results/);
    expect(message).toMatch(/run r-9 was terminated/);
    expect(events).toEqual(['terminate']);
  });

  it('says so plainly when the terminate gets no answer either', async () => {
    const { fetchImpl } = stalls(false);
    const err = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT), timeoutSec: 0.05, terminateWaitMs: 50 }).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toMatch(/run r-9 could not be terminated from here/);
  });

  it('does not terminate a run that other jobs report into', async () => {
    vi.stubEnv('PLUNE_SHARED_RUN', '1');
    const { events, fetchImpl } = stalls(true);
    const err = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT), timeoutSec: 0.05 }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/shared with other jobs and was left open/);
    expect(events).toEqual([]);
  });

  it('admits the run id is unknown when the platform never answered the start', async () => {
    const fetchImpl = (async () => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const err = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT), timeoutSec: 0.05 }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/the run id is not known, so nothing was terminated/);
  });

  it('takes the limit from PLUNE_IMPORT_TIMEOUT, and the flag wins over it', async () => {
    vi.stubEnv('PLUNE_IMPORT_TIMEOUT', '1');
    const { fetchImpl } = stalls(true);
    const started = Date.now();
    const err = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT) }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/did not finish in 1 s/);
    expect(Date.now() - started).toBeLessThan(5000);
    const second = await handleRunImport({ ...deps(fetchImpl), file: write('r.xml', REPORT), timeoutSec: 0.05 }).catch((e: unknown) => e);
    expect((second as Error).message).toMatch(/did not finish in 0\.05 s/);
  });

  it('leaves a normal import alone, with the default and with no limit', async () => {
    for (const timeoutSec of [undefined, 0]) {
      const { fetchImpl } = platform();
      const out = await handleRunImport({ ...deps(fetchImpl), file: write('ok.xml', REPORT), ...(timeoutSec !== undefined ? { timeoutSec } : {}) });
      expect(out.runId).toBe('r-9');
      expect(out.accepted).toBe(2);
    }
  });
});

/** The fixture is written by hand to Surefire's format, not taken from a live Maven run. */
describe('CLI · run import · JUnit folder · Maven Surefire', () => {
  const SUREFIRE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'importers', '__tests__', 'fixtures', 'junit-folder-surefire');

  it('a folder of two TEST-*.xml files is one run with the results of both', async () => {
    const { seen, fetchImpl } = platform();
    const out = await handleRunImport({ ...deps(fetchImpl), file: SUREFIRE });

    expect(seen.filter((s) => s.path === '/v1/runs')).toHaveLength(1);
    expect(seen.find((s) => s.path === '/v1/runs')?.body['meta']).toEqual({ runner: 'junit' });
    const sent = seen
      .filter((s) => s.path === '/v1/runs/r-9/results')
      .flatMap((s) => (s.body['results'] as { resultKey: string }[]).map((r) => r.resultKey));
    expect(sent).toEqual([
      'com.example.CartTest#addsAnItem()#0',
      'com.example.CartTest#rejectsANegativeQuantity()#0',
      'com.example.CheckoutTest#paysByCard()#0',
      'com.example.CheckoutTest#refusesAnExpiredCard()#0',
      'com.example.CheckoutTest#appliesAGiftCard()#0',
    ]);
    expect(out).toMatchObject({ format: 'junit', parsed: 5, accepted: 5, announced: true });
    expect(lines).toContain('Read 5 result(s) from a junit report: 5 accepted, 0 already there, 0 unmatched, 0 not delivered.');
    expect(lines.some((l) => l.startsWith('Imported 5 results · '))).toBe(true);
  });
});

/**
 * A trace link per result: `<property name="plune.trace.url">` in JUnit, a `PluneTrace` annotation in Playwright JSON. Both
 * fixtures are what Playwright 1.63.0 wrote for one spec: a link in the annotation, an `http://` one, one pushed at run time
 * with spaces around it, and a test with none (its JUnit reporter writes each annotation as a property of that name).
 */
describe('CLI · run import · trace link of a result', () => {
  const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'importers', '__tests__', 'fixtures');
  const TRACE = 'https://langfuse.example.com/project/demo/traces/7f3c2a';
  const RUNTIME = 'https://langfuse.example.com/project/demo/traces/runtime-9b1d';

  const sentTraces = (seen: Seen[]) =>
    Object.fromEntries(
      seen
        .filter((s) => s.path === '/v1/runs/r-9/results')
        .flatMap((s) => s.body['results'] as Record<string, unknown>[])
        .map((r) => [r['resultKey'], 'traceUrl' in r ? r['traceUrl'] : 'absent']),
    );

  it.each([
    ['JUnit plune.trace.url property', 'playwright-1.63.0-trace-url.xml', 'junit'],
    ['Playwright PluneTrace annotation', 'playwright-1.63.0-trace.json', 'playwright-json'],
  ])('%s: a good link is sent trimmed, a refused one is dropped with a warning and its result still lands, none sends no field', async (_, name, format) => {
    const { seen, fetchImpl } = platform();
    const out = await handleRunImport({ ...deps(fetchImpl), file: path.join(FIXTURES, name) });

    expect(out).toMatchObject({ format, parsed: 4, accepted: 4 });
    const traces = Object.values(sentTraces(seen));
    expect(traces.sort()).toEqual([RUNTIME, TRACE, 'absent', 'absent'].sort());
    const warnings = lines.filter((l) => l.includes('trace link not sent'));
    expect(warnings).toEqual([
      expect.stringMatching(/^plune: ".*refuses an expired card": trace link not sent \(must be an https address\) — the result is imported without it\.$/),
    ]);
  });

  it('JUnit PluneTrace property (what Playwright 1.63.0 writes for the annotation): sent, a refused one dropped with a warning, plune.trace.url wins when both are there', async () => {
    const { seen, fetchImpl } = platform();
    const out = await handleRunImport({ ...deps(fetchImpl), file: path.join(FIXTURES, 'playwright-1.63.0-plunetrace.xml') });

    expect(out).toMatchObject({ format: 'junit', parsed: 3, accepted: 3 });
    expect(Object.values(sentTraces(seen)).sort()).toEqual(
      [TRACE, 'https://langfuse.example.com/project/demo/traces/from-property', 'absent'].sort(),
    );
    expect(lines.filter((l) => l.includes('trace link not sent'))).toEqual([
      expect.stringMatching(/^plune: ".*refuses an expired card": trace link not sent \(must be an https address\) — the result is imported without it\.$/),
    ]);
  });

  it('Playwright: each attempt carries its own link, and the test-level one stands in when the attempt has none (older reports)', async () => {
    const report = JSON.stringify({
      suites: [
        {
          title: 'a.spec.ts',
          file: 'a.spec.ts',
          specs: [
            {
              title: 'flaky',
              file: 'a.spec.ts',
              line: 1,
              tests: [
                {
                  id: 'x',
                  annotations: [{ type: 'PluneTrace', description: 'https://t.example/last' }],
                  results: [
                    { status: 'failed', retry: 0, annotations: [{ type: 'PluneTrace', description: 'https://t.example/first' }] },
                    { status: 'passed', retry: 1 },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const { seen, fetchImpl } = platform();
    await handleRunImport({ ...deps(fetchImpl), file: write('report.json', report) });

    expect(sentTraces(seen)).toEqual({ 'x#0': 'https://t.example/first', 'x#1': 'https://t.example/last' });
  });
});

/**
 * The shape Playwright 1.65.1's JSON reporter writes with `onlyFailures` (read from its
 * `lib/runner/index.js`: the kept tests are the unexpected, flaky and interrupted ones, and `stats` counts only
 * them): a flaky test, whose last attempt passed — the platform's «one pass» guard cannot see through that.
 */
describe('a failures-only Playwright report', () => {
  const failuresOnly = (tests: unknown[], flaky: number) =>
    JSON.stringify({
      config: { rootDir: '/nowhere/here', reporter: [['json', { outputFile: 'report.json', onlyFailures: true }]] },
      suites:
        tests.length === 0
          ? []
          : [{ title: 'a.spec.ts', file: 'a.spec.ts', column: 0, line: 0, specs: [{ title: 'flaky', file: 'a.spec.ts', line: 3, column: 5, tests }] }],
      errors: [],
      stats: { startTime: '2026-11-20T08:00:00.000Z', duration: 1200, expected: 0, skipped: 0, unexpected: 0, flaky },
    });

  it('does not claim a full run under PLUNE_FULL_RUN=1, and says why', async () => {
    vi.stubEnv('PLUNE_FULL_RUN', '1');
    const { seen, fetchImpl } = platform();
    const flaky = { id: 'id-1', expectedStatus: 'passed', results: [{ status: 'failed', retry: 0 }, { status: 'passed', retry: 1 }] };

    await handleRunImport({ ...deps(fetchImpl), file: write('report.json', failuresOnly([flaky], 1)) });

    const configuration = seen.find((s) => s.path === '/v1/runs')?.body['configuration'] as Record<string, unknown> | undefined;
    expect(configuration?.['expected']).not.toHaveLength(0);
    expect(configuration).not.toHaveProperty('full');
    expect(lines.join('\n')).toContain('PLUNE_FULL_RUN is ignored for it');
  });

  it('with nothing failed is an empty answer, not a broken import', async () => {
    const { seen, fetchImpl } = platform();

    const out = await handleRunImport({ ...deps(fetchImpl), file: write('report.json', failuresOnly([], 0)) });

    expect(out).toMatchObject({ runId: null, parsed: 0 });
    expect(seen).toEqual([]);
    expect(lines.join('\n')).toContain('is a failures-only report and nothing failed — nothing to import.');
  });
});
