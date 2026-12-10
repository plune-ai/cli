import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What a unit test cannot prove: that Mocha loads the published reporter by path, hands it events in the shape
 * the adapter reads, and waits for its `done` before the process exits.
 *
 * So this runs the real `mocha` over a small project (`fixture/`) against a stub on localhost that speaks the
 * platform's shapes, and checks what arrived. Nothing here reaches a real deployment.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixture');
const mochaBin = path.join(here, '..', 'node_modules', 'mocha', 'bin', 'mocha.js');
const reporter = path.join(here, '..', 'dist', 'index.cjs');

interface Received {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

interface Sent {
  resultKey: string;
  testCaseId: string;
  rawStatus: string;
  source: string;
  errorContext?: string;
  execution?: { retry: number };
}

/** A stub of the platform: every key resolves to a case named after the key, and that case is automated with no snapshot. */
async function stub(): Promise<{ url: string; received: Received[]; stop: () => void }> {
  const received: Received[] = [];
  const cases = new Set<string>();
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
      const body = raw.length === 0 ? {} : (JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
      received.push({ method: req.method ?? '', path: url, body });

      if (url === '/v1/runs') return json({ run: { id: 'r-1' }, joined: false }, 201);
      if (url === '/v1/test-cases/resolve') {
        const keys = (body['keys'] ?? []) as { value: string }[];
        for (const k of keys) cases.add(`tc:${k.value}`);
        return json({ results: keys.map((k) => ({ key: k, testCaseId: `tc:${k.value}` })) });
      }
      if (url.endsWith('/results')) {
        const list = (body['results'] ?? []) as { resultKey: string }[];
        const items = list.map((r, index) => ({ index, resultKey: r.resultKey, status: 'accepted', id: `res-${results + index}` }));
        results += list.length;
        return json({ items, counts: { accepted: list.length, duplicate: 0, conflict: 0, rejected: 0 } });
      }
      if (url.startsWith('/v1/test-cases?')) return json({ testCases: [...cases].map((id) => ({ id })), nextCursor: null });
      if (req.method === 'PATCH' && url.startsWith('/v1/test-cases/')) return json({});
      if (/^\/v1\/runs\/[^/]+\/events$/.test(url)) return json({ run: { id: 'r-1', statusEvent: 'finished' }, changed: true });
      return json({ error: `unexpected ${url}` }, 500);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, received, stop: () => server.close() };
}

function mocha(stubUrl: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const fallback = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plune-mocha-e2e-')), 'pending.jsonl');
  return new Promise((resolve, reject) => {
    // Never an undefined token or URL: the core would fall back to production and whatever `plune login` saved.
    const options = `apiUrl=${stubUrl},token=stub-token,rootDir=test`;
    const child = spawn(process.execPath, [mochaBin, '--reporter', reporter, '--reporter-option', options, 'test/*.cjs'], {
      cwd: fixture,
      env: { ...process.env, PLUNE_FALLBACK: fallback, PLUNE_RUN: '', PLUNE_SHARD: '', PLUNE_SHARED_RUN: '', CI: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += String(c)));
    child.stderr.on('data', (c) => (stderr += String(c)));
    child.on('close', (code) => (code === null ? reject(new Error(stderr)) : resolve({ code, stdout, stderr })));
    child.on('error', reject);
  });
}

const sentIn = (received: Received[]): Sent[] =>
  received.filter((r) => r.path.endsWith('/results')).flatMap((r) => r.body['results'] as Sent[]);

describe('a Mocha project reports one run to Plune', () => {
  let platform: Awaited<ReturnType<typeof stub>>;
  let run: { code: number; stdout: string; stderr: string };

  beforeAll(async () => {
    platform = await stub();
    run = await mocha(platform.url);
  });
  afterAll(() => platform.stop());

  it('leaves Mocha’s own verdict alone: one test failed, so the run exits 1', () => {
    expect(run.code, run.stdout + run.stderr).toBe(1);
  });

  it('opens the run first, as source mocha, and closes it last, once', () => {
    expect(platform.received[0]?.path).toBe('/v1/runs');
    expect(platform.received[0]?.body).toMatchObject({ kind: 'automated', meta: { runner: 'mocha' } });
    expect(platform.received.filter((r) => r.path === '/v1/runs')).toHaveLength(1);
    expect(platform.received.filter((r) => r.path.endsWith('/events')).map((r) => r.body)).toEqual([{ event: 'finish', unmatched: [] }]);
    expect(platform.received.at(-1)?.path).toMatch(/\/events$/);
  });

  it('reports passed, failed, pending, it.skip, describe.skip, this.skip() and a skip in before(), keyed as the case import keys them', () => {
    // The import's formula, `[path, ...describeChain, title].join('#')`, with the path relative to its `--dir test`.
    const key = (file: string, chain: string[], title: string) => `tc:${[file, ...chain, title].join('#')}`;
    const sent = sentIn(platform.received).map((r) => [r.testCaseId, r.rawStatus, r.source, r.execution?.retry]);
    expect(sent.sort()).toEqual(
      [
        [key('array.cjs', ['Array', '#indexOf()', 'when not present'], 'should return -1'), 'passed', 'mocha', 0],
        [key('array.cjs', ['Array', '#indexOf()', 'when present'], 'should return the index where the element first appears'), 'passed', 'mocha', 0],
        [key('array.cjs', ['Array', '#indexOf()'], 'should find a value that is not there'), 'failed', 'mocha', 0],
        [key('array.cjs', ['Array', '#indexOf()'], 'should return -1 unless present'), 'skipped', 'mocha', 0],
        [key('array.cjs', ['Array', '#indexOf()'], 'should return -1 when the value is not present'), 'skipped', 'mocha', 0],
        [key('array.cjs', ['Array', '#lastIndexOf()'], 'should return -1 unless present'), 'skipped', 'mocha', 0],
        [key('array.cjs', ['Array', '#retry'], 'passes the second time'), 'failed', 'mocha', 0],
        [key('array.cjs', ['Array', '#retry'], 'passes the second time'), 'passed', 'mocha', 1],
        [key('login.cjs', ['login'], 'signs in'), 'passed', 'mocha', 0],
        [key('login.cjs', ['login'], 'skips itself where it cannot run'), 'skipped', 'mocha', 0],
        [key('login.cjs', ['login', 'when the service is down'], 'shows the outage page'), 'skipped', 'mocha', 0],
      ].sort(),
    );
  });

  it('sends what the failure said', () => {
    const failed = sentIn(platform.received).find((r) => r.testCaseId.endsWith('should find a value that is not there'));
    expect(failed?.errorContext).toContain('found at: expected -1 to equal 0');
  });

  it('sends each test’s code snapshot with the password masked out, and never the password itself', () => {
    const patches = platform.received.filter((r) => r.method === 'PATCH');
    const signIn = patches.find((r) => r.path.includes(encodeURIComponent('#signs in')));
    expect(String(signIn?.body['codeSnapshot'])).toMatch(/^it\('signs in', function \(\) \{/);
    expect(String(signIn?.body['codeSnapshot'])).not.toContain('hunter2');
    const specify = patches.find((r) => r.path.includes(encodeURIComponent('first appears')));
    expect(String(specify?.body['codeSnapshot'])).toMatch(/^specify\('should return the index/);
    expect(JSON.stringify(platform.received)).not.toContain('hunter2');
  });
});
