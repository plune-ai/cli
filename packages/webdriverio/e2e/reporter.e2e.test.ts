import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What a unit test cannot prove: that WebdriverIO loads the reporter in every worker and the service in the
 * launcher, hands them events in the shape the adapter reads, passes the run key from the launcher to the
 * workers, and waits for the uploads before a worker exits.
 *
 * So this runs the real `wdio run` over a small Mocha project (`fixture/`), two workers at once in headless
 * Chrome, against a stub on localhost that speaks the platform's shapes, and checks what arrived. Nothing here
 * reaches a real deployment.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixture');
const wdioBin = path.join(here, '..', 'node_modules', '@wdio', 'cli', 'bin', 'wdio.js');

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
 * A stub of the platform, one per scenario, that outlives several `wdio run` processes. A run key names one run:
 * the first start of a key opens it (201), a later one joins it (200). Every key resolves to a case named after
 * the key itself, so the same key twice is the same case. A shard's finish is counted, and the run closes when
 * the last of N has reported, as the platform does; a finish without a shard closes it at once. The keys in
 * `withoutCase` resolve to no case.
 */
async function stub(withoutCase: readonly string[] = []): Promise<{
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
        return json({ results: keys.map((k) => ({ key: k, testCaseId: withoutCase.includes(k.value) ? null : `tc:${k.value}` })) });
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

interface WdioRun {
  code: number;
  stderr: string;
  stdout: string;
}

/** `wdio run` of the fixture, `args` as they are, `env` over the inherited environment. */
function wdio(stubUrl: string, args: string[], env: Record<string, string> = {}): Promise<WdioRun> {
  const fallback = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plune-wdio-e2e-')), 'pending.jsonl');
  return new Promise<WdioRun>((resolve, reject) => {
    const child = spawn(process.execPath, [wdioBin, 'run', 'wdio.conf.mjs', ...args], {
      cwd: fixture,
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
    child.on('close', (code) => (code === null ? reject(new Error(stderr)) : resolve({ code, stderr, stdout })));
    child.on('error', reject);
  });
}

const sentIn = (received: Received[]): Sent[] =>
  received.filter((r) => r.path.endsWith('/results')).flatMap((r) => r.body['results'] as Sent[]);
const resolvedIn = (received: Received[]): string[] =>
  received
    .filter((r) => r.path === '/v1/test-cases/resolve')
    .flatMap((r) => (r.body['keys'] as { value: string }[]).map((k) => k.value));

const CART = 'test/specs/cart.e2e.js';
const LOGIN = 'test/specs/login.e2e.js';

describe('a WebdriverIO project with two workers reports one run to Plune', () => {
  let platform: Awaited<ReturnType<typeof stub>>;
  let first: WdioRun;
  let firstReceived: Received[];
  let closedAfterFirst: string[];
  let second: WdioRun;
  let secondReceived: Received[];

  beforeAll(async () => {
    platform = await stub();
    first = await wdio(platform.url, []);
    firstReceived = [...platform.received];
    closedAfterFirst = platform.closed();
    platform.received.length = 0;
    second = await wdio(platform.url, []);
    secondReceived = [...platform.received];
  }, 600_000);
  afterAll(() => platform.stop());

  it('leaves WebdriverIO’s own verdict alone: one test failed, so the run exits 1', () => {
    expect(first.code, first.stdout + first.stderr).toBe(1);
  });

  it('puts both workers in one run under one key, as source webdriverio, and closes it once, after the last worker', () => {
    const starts = firstReceived.filter((r) => r.path === '/v1/runs');
    // One start per worker that reported and one from the launcher that closes it, all with the same key.
    expect(starts).toHaveLength(3);
    expect(new Set(starts.map((r) => r.body['externalKey'])).size).toBe(1);
    expect(String(starts[0]?.body['externalKey'])).toMatch(/^wdio-/);
    expect(starts[0]?.body).toMatchObject({ kind: 'automated', meta: { runner: 'webdriverio' } });
    expect(new Set(firstReceived.filter((r) => r.path.endsWith('/results')).map((r) => r.path))).toEqual(
      new Set(['/v1/runs/r-1/results']),
    );
    expect(firstReceived.filter((r) => r.path.endsWith('/events')).map((r) => r.body)).toEqual([{ event: 'finish', unmatched: [] }]);
    expect(firstReceived.at(-1)?.path).toMatch(/\/events$/);
    expect(closedAfterFirst).toEqual(['r-1']);
  });

  it('reports passed, failed and skipped as WebdriverIO ran them, keyed by spec path, describe chain and it title', () => {
    const sent = sentIn(firstReceived).map((r) => [r.testCaseId, r.rawStatus, r.source]);
    expect(sent.sort()).toEqual(
      [
        [`tc:${CART}#cart#adds an item`, 'passed', 'webdriverio'],
        [`tc:${CART}#cart#checkout#pays with a card`, 'failed', 'webdriverio'],
        [`tc:${CART}#cart#removes an item`, 'skipped', 'webdriverio'],
        [`tc:${LOGIN}#login#signs in`, 'passed', 'webdriverio'],
      ].sort(),
    );
  });

  it('sends what the failure said', () => {
    const failed = sentIn(firstReceived).find((r) => r.rawStatus === 'failed');
    expect(failed?.errorContext).toContain('paid amount: expected 1 to equal 2');
  });

  it('uploads the screenshot of the failure to that result, as the PNG it is', () => {
    const uploads = firstReceived.filter((r) => r.file !== undefined);
    expect(uploads).toHaveLength(1);
    // The stub numbers results res-0, res-1, … in the order they arrive: the upload goes to the failed one's id.
    const failedAt = sentIn(firstReceived).findIndex((r) => r.rawStatus === 'failed');
    expect(uploads[0]?.path).toContain(`/res-${failedAt}/`);
    expect(uploads[0]?.file?.type).toBe('image/png');
    // PNG signature.
    expect(uploads[0]?.file?.bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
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
    // A new `wdio run` is a new run, not a second visit to the first one.
    expect(new Set(secondReceived.filter((r) => r.path === '/v1/runs').map((r) => r.body['externalKey']))).not.toEqual(
      new Set(firstReceived.filter((r) => r.path === '/v1/runs').map((r) => r.body['externalKey'])),
    );
  });
});

describe('a test with no case in each of the two workers', () => {
  let platform: Awaited<ReturnType<typeof stub>>;

  beforeAll(async () => {
    platform = await stub([`${CART}#cart#adds an item`, `${LOGIN}#login#signs in`]);
    await wdio(platform.url, []);
  }, 600_000);
  afterAll(() => platform.stop());

  it('the close of the run names both, each once, and the tests that found a case are sent', () => {
    const closes = platform.received.filter((r) => r.path.endsWith('/events')).map((r) => r.body);
    expect(closes).toHaveLength(1);
    expect(closes[0]?.['event']).toBe('finish');
    // The workers run at the same time, so which one is read first is not fixed.
    expect([...(closes[0]?.['unmatched'] as string[])].sort()).toEqual(['cart › adds an item', 'login › signs in']);
    expect(sentIn(platform.received).map((r) => r.testCaseId).sort()).toEqual(
      [`tc:${CART}#cart#checkout#pays with a card`, `tc:${CART}#cart#removes an item`].sort(),
    );
  });
});

describe('two shards of one run (PLUNE_SHARD=1/2 and 2/2)', () => {
  let platform: Awaited<ReturnType<typeof stub>>;
  let one: WdioRun;
  let closedAfterOne: string[];
  let two: WdioRun;
  let received: Received[];

  beforeAll(async () => {
    platform = await stub();
    const shared = { PLUNE_RUN: 'ci-123-1' };
    one = await wdio(platform.url, ['--spec', CART], { ...shared, PLUNE_SHARD: '1/2' });
    closedAfterOne = platform.closed();
    two = await wdio(platform.url, ['--spec', LOGIN], { ...shared, PLUNE_SHARD: '2/2' });
    received = platform.received;
  }, 600_000);
  afterAll(() => platform.stop());

  it('land in one run under the shared key', () => {
    const starts = received.filter((r) => r.path === '/v1/runs');
    expect(new Set(starts.map((r) => r.body['externalKey']))).toEqual(new Set(['ci-123-1']));
    expect(new Set(received.filter((r) => r.path.endsWith('/results')).map((r) => r.path))).toEqual(
      new Set(['/v1/runs/r-1/results']),
    );
    expect(sentIn(received)).toHaveLength(4);
  });

  it('each launcher reports its shard once, no worker does, and the run closes after the second', () => {
    expect(closedAfterOne).toEqual([]);
    expect(one.stderr + one.stdout).toContain('plune: shard 1 of 2 done — 1 of 2 shards reported');
    expect(platform.closed()).toEqual(['r-1']);
    expect(two.stderr + two.stdout).toContain('plune: run closed');
    expect(received.filter((r) => r.path.endsWith('/events')).map((r) => r.body)).toEqual([
      { event: 'finish', shardIndex: 1, shardsExpected: 2, unmatched: [] },
      { event: 'finish', shardIndex: 2, shardsExpected: 2, unmatched: [] },
    ]);
  });

  it('leaves each process’s own verdict alone', () => {
    expect([one.code, two.code]).toEqual([1, 0]);
  });
});
