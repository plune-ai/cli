import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { handleCasesLink, handleKeysCheck, PlatformAnswerError, type LinkEntry } from '../case-keys.js';
import { SyncFileError } from '../sync.js';

const TOKEN = 'plune_secret_do_not_leak';
const KEY_A = 'cart::tests#adds_an_item';
const KEY_B = 'cart::tests#rejects_a_negative_quantity';

const dir = mkdtempSync(join(tmpdir(), 'plune-case-keys-'));
const REPORT = join(dir, 'junit.xml');
writeFileSync(
  REPORT,
  `<?xml version="1.0"?>
<testsuites><testsuite name="cart">
  <testcase classname="cart::tests" name="adds_an_item"/>
  <testcase classname="cart::tests" name="rejects_a_negative_quantity"><failure message="boom"/></testcase>
  <testcase classname="cart::tests" name="adds_an_item"/>
</testsuite></testsuites>`,
);

function casesFile(entries: LinkEntry[]): string {
  const file = join(dir, `cases-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(entries));
  return file;
}

interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

type Route = (call: Call) => { status: number; body?: unknown; headers?: Record<string, string> };

/** A platform stub: every request recorded, each answered by `route`. */
function platform(route: Route) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: u.pathname,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    const { status, body, headers } = route(call);
    return new Response(body === undefined ? '' : JSON.stringify(body), { status, ...(headers === undefined ? {} : { headers }) });
  }) as typeof fetch;
  const writes = () => calls.filter((c) => c.path !== '/v1/test-cases/resolve' && c.method !== 'GET');
  return { calls, writes, deps: { apiUrl: 'https://api.test', loadToken: () => TOKEN, fetchImpl, write: (l: string) => lines.push(l) } };
}

let lines: string[] = [];

/** Resolves each key to the case in `owners`, `null` for none. */
const resolveFrom =
  (owners: Record<string, string>): Route =>
  (call) => {
    // A found case is read before anything is decided about it: this one has a person's text.
    if (call.method === 'GET') return { status: 200, body: { id: call.path.split('/').pop(), description: 'A person wrote this.' } };
    const keys = (call.body as { keys: { kind: string; value: string }[] }).keys;
    return { status: 200, body: { results: keys.map((key) => ({ key, testCaseId: owners[key.value] ?? null, matchedKind: null })) } };
  };

describe('run import --check: which tests find a case, nothing written', () => {
  it('looks up each test once by the key the import sends, and prints found / not found', async () => {
    lines = [];
    const p = platform(resolveFrom({ [KEY_A]: 'case-a' }));
    const out = await handleKeysCheck({ ...p.deps, file: REPORT });

    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]!.body).toEqual({
      keys: [
        { kind: 'path-title', value: KEY_A },
        { kind: 'path-title', value: KEY_B },
      ],
    });
    // A proxy refuses a client with no name or a library's default (Cloudflare 1010).
    expect(p.calls[0]!.headers['user-agent']).toMatch(/^plune-cli/);
    expect(out).toMatchObject({ found: 1, missing: 1 });
    expect(lines).toEqual([
      `found      ${KEY_A}  -> case case-a`,
      `not found  ${KEY_B}`,
      '2 test(s) in the report: 1 find a case, 1 do not. Nothing was written.',
    ]);
    expect(p.writes()).toEqual([]);
  });

  it.each([403, 429, 500])('a %i on the lookup is an error, never «not found»', async (status) => {
    lines = [];
    const p = platform(() => ({ status, body: { error: 'nope' } }));
    await expect(handleKeysCheck({ ...p.deps, file: REPORT })).rejects.toBeInstanceOf(PlatformAnswerError);
    expect(lines.some((l) => l.startsWith('not found'))).toBe(false);
  });
});

describe('cases link: find by key, create with the key, or add the key', () => {
  const entries: LinkEntry[] = [
    { key: KEY_A, description: 'What it checks: an item lands in the cart.' },
    { key: KEY_B, title: 'A negative quantity is refused', description: 'What it checks: -1 is refused.' },
  ];

  it('dry run: looks up, says what it would do, writes nothing', async () => {
    lines = [];
    const p = platform(resolveFrom({ [KEY_A]: 'case-a' }));
    const { outcomes } = await handleCasesLink({ ...p.deps, file: REPORT, from: casesFile(entries) });
    expect(outcomes.map((o) => o.action)).toEqual(['linked', 'create']);
    expect(p.writes()).toEqual([]);
    expect(lines.at(-1)).toContain('Dry run: nothing was written - pass --yes to write.');
  });

  it('--yes creates the missing case with its key, and leaves the found one as it is', async () => {
    lines = [];
    const p = platform((call) => (call.path === '/v1/test-cases' ? { status: 201, body: { id: 'case-b' } } : resolveFrom({ [KEY_A]: 'case-a' })(call)));
    await handleCasesLink({ ...p.deps, file: REPORT, from: casesFile(entries), yes: true });
    expect(p.writes()).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/v1/test-cases',
        body: {
          type: 'automated',
          title: 'A negative quantity is refused',
          description: 'What it checks: -1 is refused.',
          specRef: 'cart::tests',
          externalKeys: [{ kind: 'path-title', value: KEY_B }],
        },
      }),
    ]);
    expect(lines).toContain(`created    ${KEY_B}  -> case case-b`);
  });

  it('a found case with no description gets the one from the file; nothing else of it is sent', async () => {
    lines = [];
    const p = platform((call) => {
      if (call.method === 'GET') return { status: 200, body: { id: 'case-a', description: '' } };
      if (call.method === 'PATCH') return { status: 200, body: { id: 'case-a' } };
      return resolveFrom({ [KEY_A]: 'case-a', [KEY_B]: 'case-b' })(call);
    });
    await handleCasesLink({ ...p.deps, file: REPORT, from: casesFile([entries[0]!]), yes: true });
    expect(p.writes()).toEqual([
      expect.objectContaining({ method: 'PATCH', path: '/v1/test-cases/case-a', body: { description: 'What it checks: an item lands in the cart.' } }),
    ]);
  });

  it('a second run over the same report writes nothing: every key finds its case, a description is never rewritten', async () => {
    const p = platform(resolveFrom({ [KEY_A]: 'case-a', [KEY_B]: 'case-b' }));
    const { outcomes } = await handleCasesLink({ ...p.deps, file: REPORT, from: casesFile(entries), yes: true });
    expect(outcomes.every((o) => o.action === 'linked')).toBe(true);
    expect(p.writes()).toEqual([]);
  });

  // 07.12: a proxy's 403 read as «no case has this key» nearly made a second case of every test.
  it.each([403, 429, 500])('a %i on the lookup stops before any case is created', async (status) => {
    const p = platform((call) => (call.path === '/v1/test-cases/resolve' ? { status, body: { error: 'error code: 1010' } } : { status: 201, body: { id: 'dup' } }));
    await expect(handleCasesLink({ ...p.deps, file: REPORT, from: casesFile(entries), yes: true })).rejects.toBeInstanceOf(PlatformAnswerError);
    expect(p.writes()).toEqual([]);
  });

  // 17.12: a link of 541 tests stopped at the create route's 120 a minute, and every rerun again before its first write.
  it('a throttle (429 with Retry-After, no quota object) is waited out and the request sent again', async () => {
    lines = [];
    const waits: number[] = [];
    let refused = 0;
    const p = platform((call) => {
      if (call.path === '/v1/test-cases' && refused++ < 2) return { status: 429, body: { error: 'rate limit exceeded' }, headers: { 'retry-after': '3' } };
      return call.path === '/v1/test-cases' ? { status: 201, body: { id: 'case-b' } } : resolveFrom({ [KEY_A]: 'case-a' })(call);
    });
    await handleCasesLink({ ...p.deps, sleep: async (ms) => void waits.push(ms), file: REPORT, from: casesFile(entries), yes: true });
    expect(waits).toEqual([3000, 3000]);
    expect(p.writes()).toHaveLength(3);
    expect(lines).toContain(`created    ${KEY_B}  -> case case-b`);
  });

  it.each([
    ['a quota object', { error: 'plan limit', quota: { kind: 'cases', limit: 5, used: 5 } }, { 'retry-after': '3' }],
    ['no Retry-After', { error: 'rate limit exceeded' }, undefined],
  ])('a 429 with %s stops at once, with no wait', async (_name, body, headers) => {
    const waits: number[] = [];
    const p = platform((call) => (call.path === '/v1/test-cases' ? { status: 429, body, headers } : resolveFrom({ [KEY_A]: 'case-a' })(call)));
    await expect(
      handleCasesLink({ ...p.deps, sleep: async (ms) => void waits.push(ms), file: REPORT, from: casesFile(entries), yes: true }),
    ).rejects.toBeInstanceOf(PlatformAnswerError);
    expect(waits).toEqual([]);
    expect(p.writes()).toHaveLength(1);
  });

  it('a throttle that does not lift stops after a bounded number of waits', async () => {
    const waits: number[] = [];
    const p = platform((call) => (call.path === '/v1/test-cases' ? { status: 429, body: { error: 'slow down' }, headers: { 'retry-after': '1' } } : resolveFrom({ [KEY_A]: 'case-a' })(call)));
    await expect(
      handleCasesLink({ ...p.deps, sleep: async (ms) => void waits.push(ms), file: REPORT, from: casesFile(entries), yes: true }),
    ).rejects.toBeInstanceOf(PlatformAnswerError);
    expect(waits).toHaveLength(5);
  });

  it('a 200 lookup without a result per key stops too', async () => {
    const p = platform((call) => (call.path === '/v1/test-cases/resolve' ? { status: 200, body: { results: [] } } : { status: 201, body: { id: 'dup' } }));
    await expect(handleCasesLink({ ...p.deps, file: REPORT, from: casesFile(entries), yes: true })).rejects.toBeInstanceOf(PlatformAnswerError);
    expect(p.writes()).toEqual([]);
  });

  it('a 409 on create names the owner and makes no second case; an owner in the Bin is said so', async () => {
    lines = [];
    const p = platform((call) => {
      if (call.path === '/v1/test-cases/resolve' || call.path.endsWith('/case-a')) return resolveFrom({ [KEY_A]: 'case-a' })(call);
      if (call.method === 'POST') return { status: 409, body: { error: 'taken', kind: 'path-title', value: KEY_B, ownerCaseId: 'old-b' } };
      return { status: 404, body: { error: "test case 'old-b' not found" } };
    });
    const { outcomes } = await handleCasesLink({ ...p.deps, file: REPORT, from: casesFile(entries), yes: true });
    expect(outcomes[1]).toEqual({ key: KEY_B, action: 'owned', caseId: 'old-b', inBin: true });
    expect(p.calls.filter((c) => c.method === 'POST' && c.path === '/v1/test-cases')).toHaveLength(1);
  });

  it('caseId: the key joins the keys the case has, since PATCH replaces the list; the description is not sent', async () => {
    const other = { kind: 'playwright-id', value: 'pw-1' };
    const p = platform((call) => {
      if (call.path === '/v1/test-cases/resolve') return resolveFrom({})(call);
      if (call.method === 'GET') return { status: 200, body: { id: 'manual-1', externalKeys: [other] } };
      return { status: 200, body: { id: 'manual-1' } };
    });
    await handleCasesLink({ ...p.deps, file: REPORT, from: casesFile([{ key: KEY_B, caseId: 'manual-1', description: 'a newer text' }]), yes: true });
    expect(p.writes()).toEqual([
      expect.objectContaining({ method: 'PATCH', path: '/v1/test-cases/manual-1', body: { externalKeys: [other, { kind: 'path-title', value: KEY_B }] } }),
    ]);
  });

  it('a key the report does not hold is refused before any request', async () => {
    const p = platform(resolveFrom({}));
    await expect(
      handleCasesLink({ ...p.deps, file: REPORT, from: casesFile([{ key: 'cart::tests::adds_an_item', description: 'typed by hand' }]) }),
    ).rejects.toBeInstanceOf(SyncFileError);
    expect(p.calls).toEqual([]);
  });
});
