import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../../../cli.js';

// The client's own transport is `node:http`; here its requests go to the platform below.
vi.mock('../../../reporter-core/client.js', async (original) => {
  const real = await original<typeof import('../../../reporter-core/client.js')>();
  return { ...real, createClient: (options: Parameters<typeof real.createClient>[0]) => real.createClient({ ...options, fetchImpl: ((...a: Parameters<typeof fetch>) => fetch(...a)) as typeof fetch }) };
});

/**
 * `plune questions list · wait` through the command line, against a platform that answers the way the review queue
 * does: newest first, in pages, and with a query field it does not know ignored. The clock is a fake one.
 */
interface Item {
  id: string;
  state: string;
  question: Record<string, unknown>;
  updatedAt: string;
  answer?: { at: string; by: string };
}
const START = Date.parse('2026-01-10T10:00:00.000Z');
const question = (id: string, state = 'pending', extra: Record<string, unknown> = {}): Item => ({
  id,
  state,
  question: { template: 'failure', text: `Why does ${id} fail?`, ...extra },
  updatedAt: '2026-01-10T09:00:00.000Z',
});

let items: Item[];
let pageSize: number;
/** What the platform answers instead, for the next calls. */
let broken: (() => Response) | undefined;
/** The moment of every reading of the list (its first page), and every request sent. */
let looks: number[];
let requests: { method: string; url: URL }[];
let stdout: string;
let stderr: string;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const at = (seconds: number, change: () => void) => setTimeout(change, seconds * 1000);
const settle = (id: string, state = 'approved') => {
  const item = items.find((i) => i.id === id)!;
  item.state = state;
  item.updatedAt = new Date().toISOString();
};

/** Runs the command to its end, moving the clock; the exit code, and how many seconds it took. */
async function run(...argv: string[]): Promise<{ code: unknown; seconds: number }> {
  let ended: number | undefined;
  let code: unknown;
  const done = createProgram()
    .parseAsync(['node', 'plune', 'questions', ...argv])
    .then(() => (code = process.exitCode ?? 0), (err: Error) => (code = err.message))
    .finally(() => (ended = Date.now()));
  for (let i = 0; i < 4000 && ended === undefined; i += 1) await vi.advanceTimersByTimeAsync(1000);
  if (ended === undefined) return { code: 'still waiting', seconds: (Date.now() - START) / 1000 };
  await done;
  return { code, seconds: Math.floor((ended - START) / 1000) };
}

beforeEach(async () => {
  // Loaded before the clock is a fake one: the command imports it on its first use.
  await Promise.all([import('../questions.js'), import('../../env.js')]);
  vi.useFakeTimers({ now: START, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  items = [];
  pageSize = 200;
  broken = undefined;
  looks = [];
  requests = [];
  stdout = '';
  stderr = '';
  process.exitCode = undefined;
  vi.stubEnv('PLUNE_TOKEN', 'plt_test_token_value');
  vi.stubEnv('PLUNE_API_URL', 'https://api.plune.ai');
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((stdout += String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((stderr += String(s)), true));
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${String(code)}`);
  });
  vi.stubGlobal('fetch', async (input: string, init?: { method?: string }) => {
    const url = new URL(input);
    requests.push({ method: init?.method ?? 'GET', url });
    if (broken !== undefined) return broken();
    if (/^\/v1\/(runs|missions)\//.test(url.pathname)) {
      // As the platform does: an imported run has no body of its own, so `/v1/runs/:id` is a 404; `/summary` answers for every run.
      return /^\/v1\/(runs\/[^/]*-empty\/summary|missions\/[^/]*-empty)$/.test(url.pathname) ? json({ id: 'there' }) : json({ error: 'not found' }, 404);
    }
    const q = url.searchParams;
    if (q.get('cursor') === null) looks.push((Date.now() - START) / 1000);
    const found = items.filter(
      (i) => (q.get('state') === null || i.state === q.get('state')) && (q.get('missionId') === null || i.question['missionId'] === q.get('missionId')),
    );
    const from = Number(q.get('cursor') ?? 0);
    return json({ items: found.slice(from, from + pageSize), nextCursor: from + pageSize < found.length ? String(from + pageSize) : null });
  });
});

afterEach(() => {
  process.exitCode = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('plune questions list', () => {
  it('CLI · questions list · three questions of a run, over two pages → kind, state, first line and link of each', async () => {
    pageSize = 2;
    items = [question('q-3'), question('q-2', 'approved'), question('q-1', 'rejected', { template: 'plain', text: '\n  First line \nsecond line' })];
    expect((await run('list', '--run', 'r-1')).code).toBe(0);

    expect(stdout).toBe(
      '[pending] failure: Why does q-3 fail?\n  https://app.plune.ai/review/q-3\n' +
        '[answered] failure: Why does q-2 fail?\n  https://app.plune.ai/review/q-2\n' +
        '[rejected] plain: First line\n  https://app.plune.ai/review/q-1\n',
    );
    expect(requests.map((r) => r.method)).toEqual(['GET', 'GET']);
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ kind: 'question', runId: 'r-1', limit: '200' });
    expect(requests[1]!.url.searchParams.get('cursor')).toBe('2');
  });

  it.each([
    ['pending', 'pending'],
    ['answered', 'approved'],
    ['rejected', 'rejected'],
  ])('CLI · questions list · --state %s → the platform’s state %s, and the mission', async (state, sent) => {
    expect((await run('list', '--state', state, '--mission', 'm-1')).code).toBe(0);
    expect(requests[0]!.url.searchParams.get('state')).toBe(sent);
    expect(requests[0]!.url.searchParams.get('missionId')).toBe('m-1');
    expect(stdout).toBe('No questions match.\n');
  });

  it('CLI · questions list · --json → one document with the whole text', async () => {
    items = [{ ...question('q-1', 'approved', { text: 'One\nTwo' }), answer: { at: '2026-01-10T09:30:00.000Z', by: 'u-1' } }];
    expect((await run('list', '--json')).code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ questions: [{ id: 'q-1', kind: 'failure', state: 'answered', text: 'One\nTwo', url: 'https://app.plune.ai/review/q-1' }] });
  });

  it.each<[string, string[]]>([['list', ['list']], ['list --json', ['list', '--json']]])('CLI · questions %s · a secret and a terminal code in a question → neither is printed', async (_name, argv) => {
    const key = `sk-ant-${'api03-'}${'a1B2'.repeat(12)}`;
    items = [question('q-1', 'pending', { text: `\u001b[2JThe key ${key} and plt_test_token_value\n::error::x` })];
    expect((await run(...argv)).code).toBe(0);
    expect(stdout).toContain('The key');
    expect(stdout).not.toContain(key);
    expect(stdout).not.toContain('plt_test_token_value');
    expect(stdout).not.toContain('\u001b');
  });

  it.each<[string, () => void, RegExp]>([
    ['a refused token', () => (broken = () => json({ error: 'no' }, 401)), /Could not read the questions — no\. The address that refused it is/],
    ['a platform that is down', () => (broken = () => json({ error: 'down' }, 503)), /Could not read the questions — down/],
    ['an answer without a list', () => (broken = () => json({ ok: true })), /did not answer with a list/],
  ])('CLI · questions list · %s → 1, and it is said', async (_name, set, said) => {
    set();
    expect((await run('list')).code).toBe(1);
    expect(stderr).toMatch(said);
  });
});

describe('plune questions wait', () => {
  it('CLI · questions wait · every question answered or rejected → 0, looking no more often than once in 30 seconds', async () => {
    items = [question('q-2'), question('q-1')];
    at(40, () => settle('q-1'));
    at(100, () => settle('q-2', 'rejected'));
    expect(await run('wait', '--run', 'r-1', '--timeout', '10')).toEqual({ code: 0, seconds: 120 });

    expect(looks).toEqual([0, 30, 60, 90, 120]);
    expect(stdout).toBe('Nothing is waiting: 1 answered, 1 rejected.\n');
    expect(stderr).toContain('Waiting for 2 question(s).');
    expect(stderr).toContain('https://app.plune.ai/review/q-1');
    expect(stderr).toContain('Waiting for 1 question(s).');
    expect(requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('CLI · questions wait · --timeout 1 without an answer → 2, and the waiting question is named', async () => {
    items = [question('q-1')];
    expect(await run('wait', '--run', 'r-1', '--timeout', '1')).toEqual({ code: 2, seconds: 60 });
    expect(looks).toEqual([0, 30, 60]);
    expect(stdout).toBe('The time is out: 1 question(s) still wait for a person.\n[pending] failure: Why does q-1 fail?\n  https://app.plune.ai/review/q-1\n');
  });

  it('CLI · questions wait · no --timeout → waits on', async () => {
    items = [question('q-1')];
    expect((await run('wait')).code).toBe('still waiting');
    settle('q-1');
    await vi.advanceTimersByTimeAsync(31_000);
  });

  it('CLI · questions wait · a question asked while it waits → waited for too', async () => {
    items = [question('q-1')];
    at(20, () => items.unshift(question('q-2')));
    at(40, () => settle('q-1'));
    at(70, () => settle('q-2'));
    expect(await run('wait', '--run', 'r-1')).toEqual({ code: 0, seconds: 90 });
    expect(stdout).toBe('Nothing is waiting: 2 answered, 0 rejected.\n');
  });

  it('CLI · questions wait · an imported run that is there and asked nothing → 0 at once, and it is said', async () => {
    expect(await run('wait', '--run', 'r-empty')).toEqual({ code: 0, seconds: 0 });
    expect(stdout).toBe('No questions match: there is nothing to wait for.\n');
  });

  it.each([
    ['--run', 'r-typo', 'run r-typo'],
    ['--mission', 'm-typo', 'mission m-typo'],
  ])('CLI · questions wait · %s names nothing → 1, not a pass', async (flag, id, said) => {
    expect((await run('wait', flag, id)).code).toBe(1);
    expect(stderr).toContain(`Could not find ${said}`);
  });

  it('CLI · questions wait · a question taken away before an answer → 1, not a pass', async () => {
    items = [question('q-1')];
    at(10, () => (items = []));
    expect((await run('wait', '--run', 'r-empty')).code).toBe(1);
    expect(stderr).toContain('1 question(s) were removed before an answer');
  });

  it('CLI · questions wait · a platform that is away for one look → waits on', async () => {
    items = [question('q-1')];
    at(20, () => (broken = () => json({ error: 'deploying' }, 503)));
    at(50, () => {
      broken = undefined;
      settle('q-1');
    });
    expect((await run('wait', '--run', 'r-1')).code).toBe(0);
    expect(stderr).toContain('deploying');
  });

  it('CLI · questions wait · a platform that does not come back → 1', async () => {
    items = [question('q-1')];
    at(20, () => (broken = () => json({ error: 'gone' }, 503)));
    const { code, seconds } = await run('wait', '--run', 'r-1');
    expect(code).toBe(1);
    expect(seconds).toBeGreaterThanOrEqual(300);
    expect(seconds).toBeLessThan(400);
  });

  it('CLI · questions wait · a token refused while it waits → 1 at that look', async () => {
    items = [question('q-1')];
    at(20, () => (broken = () => json({ error: 'revoked' }, 401)));
    expect(await run('wait', '--run', 'r-1')).toEqual({ code: 1, seconds: 30 });
  });

  it.each<[string, number, string, string]>([
    ['answered', 0, 'approved', 'settled'],
    ['time out', 2, 'pending', 'timeout'],
  ])('CLI · questions wait · --json, %s → only the document on stdout', async (_name, code, state, outcome) => {
    items = [question('q-1', state)];
    expect((await run('wait', '--json', '--timeout', '1')).code).toBe(code);
    expect(JSON.parse(stdout)).toMatchObject({ outcome, questions: [{ id: 'q-1' }] });
  });
});

describe('plune questions · usage', () => {
  // 2 means «the time is out» here, so a mistyped command must not read as that.
  it.each<[string, string[]]>([
    ['an unknown option', ['wait', '--no-such-flag']],
    ['a time that is not whole minutes', ['wait', '--timeout', '0.5']],
    ['a time of 0', ['wait', '--timeout', '0']],
    ['an unknown state', ['list', '--state', 'open']],
    ['an empty run id (a variable that is not set)', ['wait', '--run', '']],
    ['a wait for what is settled', ['wait', '--state', 'answered']],
  ])('CLI · questions · %s → 1, and nothing is sent', async (_name, argv) => {
    expect((await run(...argv)).code).toBe('exit 1');
    expect(requests).toEqual([]);
  });

  it('CLI · questions wait · --env-file that is not there → 1', async () => {
    expect((await run('wait', '--env-file', 'no-such-file.env')).code).toBe('exit 1');
  });

  it('CLI · questions wait · --state pending → as without it', async () => {
    items = [question('q-1')];
    at(10, () => settle('q-1'));
    expect(await run('wait', '--state', 'pending')).toEqual({ code: 0, seconds: 30 });
  });
});
