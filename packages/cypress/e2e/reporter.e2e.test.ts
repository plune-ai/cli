import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What a unit test cannot prove: that Cypress calls the plugin, with results in the shape the adapter reads,
 * and waits for it before the process exits.
 *
 * So this runs the real `cypress run` over a small project (`fixture/`) against a stub on localhost that
 * speaks the platform's shapes, and checks what arrived. Nothing here reaches a real deployment.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixture');

interface Received {
  method: string;
  path: string;
  body: Record<string, unknown>;
  file?: { type: string; bytes: Buffer };
}

interface Sent {
  resultKey: string;
  testCaseId: string;
  rawStatus: string;
  source: string;
  title?: string;
  errorContext?: string;
}

/**
 * A stub of the platform, one per scenario, that outlives several Cypress processes. A run key names one run:
 * the first start of a key opens it (201), a later one joins it (200). Every key resolves to a case named after
 * the key itself, so the same key twice is the same case. A shard's finish is counted, and the run closes when
 * the last of N has reported, as the platform does; a finish without a shard closes it at once.
 */
async function stub(): Promise<{
  url: string;
  received: Received[];
  closed: () => string[];
  stop: () => void;
}> {
  const received: Received[] = [];
  const runs = new Map<string, string>();
  const shards = new Map<string, Set<number>>();
  const closed: string[] = [];
  let results = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      const raw = Buffer.concat(chunks);
      const json = (payload: unknown, status = 200): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (/\/v1\/files\/(uploads|complete|direct)-batch$/.test(url)) return json({}, 404);
      if (url.endsWith('/files/uploads')) {
        const { files } = JSON.parse(raw.toString('utf8')) as {
          files: { name: string; contentType: string }[];
        };
        return json({
          files: files.map((f) =>
            f.contentType.startsWith('image/')
              ? { name: f.name, direct: true }
              : { name: f.name, skipped: 'no_storage' },
          ),
        });
      }
      if (url.includes('/files?name=')) {
        received.push({
          method: req.method ?? '',
          path: url,
          body: {},
          file: { type: req.headers['content-type'] ?? '', bytes: raw },
        });
        return json({ id: `file-${received.length}`, size: raw.length }, 201);
      }
      const body =
        raw.length === 0 ? {} : (JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
      received.push({ method: req.method ?? '', path: url, body });

      if (url === '/v1/runs') {
        const key = String(body['externalKey'] ?? `own-${runs.size}`);
        const joined = runs.has(key);
        if (!joined) runs.set(key, `r-${runs.size + 1}`);
        return json({ run: { id: runs.get(key) }, joined }, joined ? 200 : 201);
      }
      if (url === '/v1/test-cases/resolve') {
        const keys = (body['keys'] ?? []) as { value: string }[];
        return json({ results: keys.map((k) => ({ key: k, testCaseId: `tc:${k.value}` })) });
      }
      if (url.endsWith('/results')) {
        const list = (body['results'] ?? []) as { resultKey: string }[];
        const items = list.map((r, index) => ({
          index,
          resultKey: r.resultKey,
          status: 'accepted',
          id: `res-${results + index}`,
        }));
        results += list.length;
        return json({
          items,
          counts: { accepted: list.length, duplicate: 0, conflict: 0, rejected: 0 },
        });
      }
      const event = /^\/v1\/runs\/([^/]+)\/events$/.exec(url);
      if (event !== null) {
        const id = event[1] as string;
        const index = body['shardIndex'];
        if (typeof index !== 'number') {
          closed.push(id);
          return json({ run: { id, statusEvent: 'finished' }, changed: true });
        }
        const seen = shards.get(id) ?? new Set<number>();
        seen.add(index);
        shards.set(id, seen);
        const expected = Number(body['shardsExpected']);
        if (seen.size === expected) closed.push(id);
        return json({
          run: { id, statusEvent: seen.size === expected ? 'finished' : 'running' },
          shardsReported: seen.size,
          shardsExpected: expected,
        });
      }
      return json({ error: `unexpected ${url}` }, 500);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    closed: () => [...closed],
    stop: () => server.close(),
  };
}

interface CypressRun {
  code: number;
  stderr: string;
  stdout: string;
}

/** `cypress run` of the fixture, `args` as they are, `env` over the inherited environment. */
function cypress(
  stubUrl: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<CypressRun> {
  const fallback = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'plune-cy-e2e-')),
    'pending.jsonl',
  );
  return new Promise<CypressRun>((resolve, reject) => {
    const child = spawn('npx', ['cypress', 'run', ...args], {
      cwd: fixture,
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        PLUNE_STUB_URL: stubUrl,
        PLUNE_FALLBACK: fallback,
        PLUNE_RUN: '',
        PLUNE_SHARD: '',
        CI: '1',
        ...env,
      },
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (c) => (stderr += String(c)));
    child.stdout.on('data', (c) => (stdout += String(c)));
    child.on('close', (code) =>
      code === null ? reject(new Error(stderr)) : resolve({ code, stderr, stdout }),
    );
    child.on('error', reject);
  });
}

const sentIn = (received: Received[]): Sent[] =>
  received.filter((r) => r.path.endsWith('/results')).flatMap((r) => r.body['results'] as Sent[]);
const resolvedIn = (received: Received[]): string[] =>
  received
    .filter((r) => r.path === '/v1/test-cases/resolve')
    .flatMap((r) => (r.body['keys'] as { value: string }[]).map((k) => k.value));

const CART = 'cypress/e2e/cart.cy.js';
const LOGIN = 'cypress/e2e/login.cy.js';

describe('a Cypress project reports one run to Plune', () => {
  let platform: Awaited<ReturnType<typeof stub>>;
  let first: CypressRun;
  let firstReceived: Received[];
  let second: CypressRun;
  let secondReceived: Received[];

  beforeAll(async () => {
    platform = await stub();
    first = await cypress(platform.url, ['--spec', `${CART},${LOGIN}`]);
    firstReceived = [...platform.received];
    platform.received.length = 0;
    second = await cypress(platform.url, ['--spec', `${CART},${LOGIN}`]);
    secondReceived = [...platform.received];
  }, 600_000);
  afterAll(() => platform.stop());

  it('leaves Cypress’s own verdict alone: one test failed, so the run exits 1', () => {
    expect(first.code, first.stdout + first.stderr).toBe(1);
  });

  it('opens one run, as source cypress, and closes it after the last spec', () => {
    const starts = firstReceived.filter((r) => r.path === '/v1/runs');
    expect(starts).toHaveLength(1);
    expect(starts[0]?.body).toMatchObject({ kind: 'automated', meta: { runner: 'cypress' } });
    expect(firstReceived.filter((r) => r.path.endsWith('/events')).map((r) => r.body)).toEqual([
      { event: 'finish', unmatched: [] },
    ]);
    expect(firstReceived.at(-1)?.path).toMatch(/\/events$/);
  });

  it('reports passed, failed and skipped as Cypress ran them, keyed by spec path, describe/context chain and it title', () => {
    const sent = sentIn(firstReceived).map((r) => [r.testCaseId, r.rawStatus, r.source]);
    expect(sent.sort()).toEqual(
      [
        [`tc:${CART}#cart#adds an item`, 'passed', 'cypress'],
        [`tc:${CART}#cart#checkout#pays with a card`, 'failed', 'cypress'],
        [`tc:${CART}#cart#removes an item`, 'skipped', 'cypress'],
        [`tc:${LOGIN}#login#signs in`, 'passed', 'cypress'],
      ].sort(),
    );
  });

  it('sends what the failure said', () => {
    const failed = sentIn(firstReceived).find((r) => r.rawStatus === 'failed');
    expect(failed?.errorContext).toContain('paid amount: expected 1 to equal 2');
  });

  it('uploads the screenshot Cypress took of the failure to that result, as the PNG it is', () => {
    const uploads = firstReceived.filter((r) => r.file !== undefined);
    expect(uploads).toHaveLength(1);
    expect(decodeURIComponent(uploads[0]?.path ?? '')).toContain(
      'cart -- checkout -- pays with a card (failed).png',
    );
    expect(uploads[0]?.file?.type).toBe('image/png');
    // PNG signature.
    expect(uploads[0]?.file?.bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });

  it('sends each spec while the run goes on, not all at the end', () => {
    expect(firstReceived.filter((r) => r.path.endsWith('/results'))).toHaveLength(2);
  });

  it('a second run of the same project asks for the same keys and lands on the same cases', () => {
    expect(second.code).toBe(1);
    expect(resolvedIn(secondReceived).sort()).toEqual(resolvedIn(firstReceived).sort());
    const cases = (received: Received[]) =>
      sentIn(received)
        .map((r) => `${r.testCaseId} ${r.resultKey}`)
        .sort();
    expect(cases(secondReceived)).toEqual(cases(firstReceived));
    expect(new Set(sentIn(secondReceived).map((r) => r.testCaseId)).size).toBe(4);
  });
});

describe('two shards of one run (PLUNE_SHARD=1/2 and 2/2)', () => {
  let platform: Awaited<ReturnType<typeof stub>>;
  let one: CypressRun;
  let closedAfterOne: string[];
  let two: CypressRun;
  let received: Received[];

  beforeAll(async () => {
    platform = await stub();
    const shared = { PLUNE_RUN: 'ci-123-1' };
    one = await cypress(platform.url, ['--spec', CART], { ...shared, PLUNE_SHARD: '1/2' });
    closedAfterOne = platform.closed();
    two = await cypress(platform.url, ['--spec', LOGIN], { ...shared, PLUNE_SHARD: '2/2' });
    received = platform.received;
  }, 600_000);
  afterAll(() => platform.stop());

  it('land in one run: the second process joins the run the first opened', () => {
    const starts = received.filter((r) => r.path === '/v1/runs');
    expect(starts.map((r) => r.body['externalKey'])).toEqual(['ci-123-1', 'ci-123-1']);
    expect(new Set(received.filter((r) => r.path.endsWith('/results')).map((r) => r.path))).toEqual(
      new Set(['/v1/runs/r-1/results']),
    );
    expect(sentIn(received)).toHaveLength(4);
  });

  it('the first shard leaves the run open, and the run closes after the second', () => {
    expect(closedAfterOne).toEqual([]);
    expect(one.stderr).toContain('plune: shard 1 of 2 done — 1 of 2 shards reported');
    expect(platform.closed()).toEqual(['r-1']);
    expect(two.stderr).toContain('plune: run closed');
    expect(received.filter((r) => r.path.endsWith('/events')).map((r) => r.body)).toEqual([
      { event: 'finish', shardIndex: 1, shardsExpected: 2, unmatched: [] },
      { event: 'finish', shardIndex: 2, shardsExpected: 2, unmatched: [] },
    ]);
  });

  it('leaves each process’s own verdict alone', () => {
    expect([one.code, two.code]).toEqual([1, 0]);
  });
});
