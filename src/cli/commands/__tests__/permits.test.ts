import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../../../cli.js';
import { permitsFileSchema } from '../permits.js';

// The client's own transport is `node:http`; here its requests go to the platform below.
vi.mock('../../../reporter-core/client.js', async (original) => {
  const real = await original<typeof import('../../../reporter-core/client.js')>();
  return { ...real, createClient: (options: Parameters<typeof real.createClient>[0]) => real.createClient({ ...options, wait: async () => undefined, fetchImpl: ((...a: Parameters<typeof fetch>) => fetch(...a)) as typeof fetch }) };
});

/** A permit as `GET /v1/permits` answers it: more fields than Cairn reads. */
const permit = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  questionId: `q-${id}`,
  state: 'active',
  action: 'Pay for one order',
  host: 'https://shop.example.com',
  requests: ['POST /orders'],
  data: 'the published test card',
  effect: 'One paid order appears',
  uses: 2,
  usesAllowed: 2,
  expiresAt: '2027-01-31T12:00:00.000Z',
  allowedBy: 'u-1',
  allowedAt: '2026-01-10T10:00:00.000Z',
  ...over,
});
/** What the write guard of Cairn records of one use, as `permits-used.json` holds it. */
const use = (permitId: string, at = '2026-01-10T10:00:00.123Z', url = 'https://shop.example.com/orders') => ({ permit: permitId, at, method: 'POST', url });

let dir: string;
let permits: ReturnType<typeof permit>[];
/** The platform's uses by permit, run and step: a repeat of the three changes nothing. */
let reported: Set<string>;
let requests: { method: string; path: string; body?: { run: string; step: string; requests: unknown[] } }[];
let broken: ((path: string) => Response | undefined) | undefined;
let stdout: string;
let stderr: string;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function run(...argv: string[]): Promise<unknown> {
  stdout = '';
  stderr = '';
  process.exitCode = undefined;
  try {
    await createProgram().parseAsync(['node', 'plune', 'permits', ...argv]);
    return process.exitCode ?? 0;
  } catch (err) {
    return (err as Error).message;
  }
}
const file = (name: string) => join(dir, name);
const usedFile = (used: unknown, name = 'permits-used.json') => {
  writeFileSync(file(name), JSON.stringify({ used }, null, 2));
  return file(name);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plune-permits-'));
  permits = [permit('p-1')];
  reported = new Set();
  requests = [];
  broken = undefined;
  vi.stubEnv('PLUNE_TOKEN', 'plt_test_token_value');
  vi.stubEnv('PLUNE_API_URL', 'https://api.plune.ai');
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((stdout += String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((stderr += String(s)), true));
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${String(code)}`);
  });
  vi.stubGlobal('fetch', async (input: string, init?: { method?: string; body?: string }) => {
    const path = new URL(input).pathname;
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    requests.push({ method: init?.method ?? 'GET', path, ...(body === undefined ? {} : { body }) });
    const instead = broken?.(path);
    if (instead !== undefined) return instead;
    if (path === '/v1/permits') return json({ permits: permits.filter((p) => p.state === 'active') });
    const id = /^\/v1\/permits\/([^/]+)\/uses$/.exec(path)?.[1];
    const found = permits.find((p) => p.id === id);
    if (found === undefined) return json({ error: `permit '${id}' not found` }, 404);
    const key = [id, body.run, body.step].join(' ');
    if (reported.has(key)) return json(found);
    if (found.state !== 'active') return json({ error: `the permission is ${found.state} - nothing was recorded`, code: `permit_${found.state}` }, 409);
    reported.add(key);
    found.uses -= 1;
    if (found.uses === 0) found.state = 'used';
    return json(found);
  });
});

afterEach(() => {
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('plune permits pull', () => {
  it('CLI · permits pull · one permit applies → a file with the fields Cairn reads, requests among them, in a folder made for it', async () => {
    const out = file('plune/permits.json');
    expect(await run('pull', '--out', out)).toBe(0);
    const { id, action, host, requests: sends, data, uses, expiresAt } = permit('p-1');
    const written = JSON.parse(readFileSync(out, 'utf8'));
    expect(written).toEqual({ permits: [{ id, action, host, requests: sends, data, uses, expiresAt }] });
    expect(permitsFileSchema.safeParse(written).success).toBe(true);
    expect(stdout).toContain('Pay for one order');
    expect(stdout).toContain('POST /orders');
    expect(stdout).toMatch(/do not commit/i);
  });

  it('CLI · permits pull · no --out → plune/permits.json of the current folder', async () => {
    const was = process.cwd();
    process.chdir(dir);
    try {
      expect(await run('pull')).toBe(0);
    } finally {
      process.chdir(was);
    }
    expect(existsSync(file('plune/permits.json'))).toBe(true);
  });

  it('CLI · permits pull · no permit applies → an empty list in place of the old file', async () => {
    const out = file('permits.json');
    writeFileSync(out, JSON.stringify({ permits: [permit('old')] }));
    permits = [permit('p-1', { state: 'revoked' })];
    expect(await run('pull', '--out', out)).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ permits: [] });
    expect(stdout).toContain('No permit applies now');
  });

  it('CLI · permits pull · --json → one document with the file and the permits', async () => {
    const out = file('permits.json');
    expect(await run('pull', '--out', out, '--json')).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ file: out, ...JSON.parse(readFileSync(out, 'utf8')) });
  });

  it.each([
    ['no requests', { requests: undefined }, 'permits[0].requests'],
    ['an empty list of requests', { requests: [] }, 'permits[0].requests'],
    ['a request with a wildcard', { requests: ['POST /orders/*'] }, 'permits[0].requests[0]'],
    ['a request with an encoded slash', { requests: ['POST /a%2Fb'] }, 'permits[0].requests[0]'],
    ['a request that only reads', { requests: ['GET /orders'] }, 'permits[0].requests[0]'],
    ['a host with a path', { host: 'https://shop.example.com/x' }, 'permits[0].host'],
    ['a time without a zone', { expiresAt: '2027-01-31T12:00:00' }, 'permits[0].expiresAt'],
  ])('CLI · permits pull · the platform answers %s → exit 1 with the field, the old file as it was', async (_name, over, field) => {
    const out = file('permits.json');
    writeFileSync(out, 'old');
    permits = [permit('p-1', over)];
    expect(await run('pull', '--out', out)).toBe(1);
    expect(stderr).toContain(field);
    expect(stderr).toContain('was not changed');
    expect(readFileSync(out, 'utf8')).toBe('old');
  });

  it('CLI · permits pull · two permits of one id → refused, as Cairn counts the uses by id', async () => {
    permits = [permit('p-1'), permit('p-1')];
    expect(await run('pull', '--out', file('permits.json'))).toBe(1);
    expect(stderr).toContain('permits[1].id');
  });

  it('CLI · permits pull · an older platform without the route → a plain sentence and exit 1', async () => {
    broken = () => new Response('404 Not Found', { status: 404 });
    expect(await run('pull', '--out', file('permits.json'))).toBe(1);
    expect(stderr).toContain('does not have permits yet');
    expect(existsSync(file('permits.json'))).toBe(false);
  });

  it('CLI · permits pull · no token → exit 2; an empty --out → exit 2, nothing asked', async () => {
    expect(await run('pull', '--out', '')).toBe('exit 2');
    vi.stubEnv('PLUNE_TOKEN', '');
    vi.stubEnv('XDG_CONFIG_HOME', dir);
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    expect(await run('pull', '--out', file('permits.json'))).toBe(2);
    expect(stderr).not.toContain('was not changed'); // there is no file
    writeFileSync(file('permits.json'), 'old');
    expect(await run('pull', '--out', file('permits.json'))).toBe(2);
    expect(stderr).toMatch(/Not logged in.*permits\.json was not changed: do not use it for a run/s);
    expect(readFileSync(file('permits.json'), 'utf8')).toBe('old');
    expect(requests).toEqual([]);
  });

  it('CLI · permits pull · the file cannot be written → exit 2, that what is there was not changed, and nothing left beside it', async () => {
    const out = file('permits.json');
    mkdirSync(join(out, 'kept'), { recursive: true }); // a folder of that name: no user's rights let a file replace it
    expect(await run('pull', '--out', out)).toBe('exit 2');
    expect(stderr).toContain(`${out} was not changed: do not use it for a run`);
    expect(readdirSync(dir)).toEqual(['permits.json']);
    expect(stdout).toBe('');
  });

  it('CLI · permits pull · --help says that the file lives for a time and is not for git', () => {
    const pull = createProgram().commands.find((c) => c.name() === 'permits')!.commands.find((c) => c.name() === 'pull')!;
    expect(pull.description()).toMatch(/expire/);
    expect(pull.description()).toMatch(/do not commit/i);
  });
});

describe('plune permits report', () => {
  it('CLI · permits report · two uses → one request each, with a key of its own and what was sent', async () => {
    expect(await run('report', usedFile([use('p-1'), use('p-1', '2026-01-10T10:00:05.000Z')]))).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /v1/permits/p-1/uses', 'POST /v1/permits/p-1/uses']);
    expect(requests[0]!.body!.requests).toEqual([{ method: 'POST', url: 'https://shop.example.com/orders' }]);
    for (const { body } of requests) for (const k of [body!.run, body!.step]) expect(k).toMatch(/^[A-Za-z0-9._:/#-]{1,200}$/);
    expect(reported.size).toBe(2);
    expect(permits[0]!.uses).toBe(0);
    expect(stdout).toContain('2 of 2 uses');
  });

  it('CLI · permits report · the same file twice, and from another folder → counted once', async () => {
    const used = [use('p-1')];
    expect(await run('report', usedFile(used))).toBe(0);
    expect(await run('report', usedFile(used))).toBe(0);
    expect(await run('report', usedFile(used, 'copy.json'))).toBe(0);
    expect(requests).toHaveLength(3);
    expect(permits[0]!.uses).toBe(1);
  });

  it('CLI · permits report · a file that names the run and the step of a use → sent as they are; a run name the platform does not take → the moment of the use for the run, and its own step', async () => {
    permits = [permit('p-1', { uses: 5 })];
    const named = (runId: string, step: string) => ({ ...use('p-1'), runId, step });
    expect(await run('report', usedFile([named('2026-01-10-a', 'ab12-1'), named('2026-01-10-b', 'ab12-1'), named('my shop run', 'ab12-1')]))).toBe(0);
    expect(requests.map((r) => [r.body!.run, r.body!.step])).toEqual([['2026-01-10-a', 'ab12-1'], ['2026-01-10-b', 'ab12-1'], ['cairn:2026-01-10T10:00:00.123Z', 'ab12-1']]);
    expect(permits[0]!.uses).toBe(2);
  });

  it('CLI · permits report · the file grew by a use, an earlier one of the same moment and address among them → only the new one counts', async () => {
    permits = [permit('p-1', { uses: 5 })];
    await run('report', usedFile([use('p-1'), use('p-1')]));
    expect(permits[0]!.uses).toBe(3);
    await run('report', usedFile([use('p-1'), use('p-1'), use('p-1', '2026-01-10T10:00:09.000Z')]));
    expect(permits[0]!.uses).toBe(2);
  });

  it.each([
    ['revoked', 'a person revoked it'],
    ['expired', 'it has expired'],
    ['used', 'it has no uses left'],
  ])('CLI · permits report · the platform answers 409 %s → plain words, exit 1, the other permits reported all the same', async (state, words) => {
    permits = [permit('p-1', { state }), permit('p-2')];
    expect(await run('report', usedFile([use('p-1'), use('p-2')]))).toBe(1);
    expect(stdout).toContain(words);
    expect(stdout).toContain('1 of 2 uses');
    expect(permits[1]!.uses).toBe(1);
  });

  it('CLI · permits report · a permit Plune does not have → named, exit 1, the rest reported', async () => {
    expect(await run('report', usedFile([use('pay-order'), use('p-1')]))).toBe(1);
    expect(stdout).toContain('pay-order');
    expect(stdout).toContain('no such permit in this project');
    expect(permits[0]!.uses).toBe(1);
  });

  it('CLI · permits report · --json → each use with its outcome', async () => {
    permits = [permit('p-1'), permit('p-2', { state: 'revoked' })];
    const f = usedFile([use('p-1'), use('p-2'), { permit: 'unknown', at: '', method: '', url: '' }]);
    expect(await run('report', f, '--json')).toBe(1);
    expect(JSON.parse(stdout)).toEqual({
      file: f,
      complete: true,
      uses: [
        { permit: 'p-1', at: use('p-1').at, method: 'POST', url: use('p-1').url, outcome: 'recorded', usesLeft: 1 },
        { permit: 'p-2', at: use('p-2').at, method: 'POST', url: use('p-2').url, outcome: 'revoked' },
        { permit: 'unknown', at: '', method: '', url: '', outcome: 'unreadable' },
      ],
    });
  });

  it('CLI · permits report · a use whose record Cairn could not read → the others go, it is named, exit 1', async () => {
    expect(await run('report', usedFile([{ permit: 'unknown', at: '', method: '', url: '' }, use('p-1')]))).toBe(1);
    expect(requests).toHaveLength(1);
    expect(stdout).toContain('1 of 2 uses');
    expect(stdout).toContain('which permit it was');
  });

  it('CLI · permits report · no uses → nothing sent, exit 0', async () => {
    expect(await run('report', usedFile([]))).toBe(0);
    expect(requests).toEqual([]);
    expect(stdout).toContain('No uses');
  });

  it.each([
    ['not JSON', 'x'],
    ['the permits file by mistake', JSON.stringify({ permits: [] })],
    ['a use without a time', JSON.stringify({ used: [use('p-1'), { ...use('p-1'), at: 'today' }] })],
    ['a use with no address', JSON.stringify({ used: [use('p-1'), { ...use('p-1'), url: '/orders' }] })],
  ])('CLI · permits report · %s → exit 2, nothing sent', async (_name, text) => {
    writeFileSync(file('used.json'), text);
    expect(await run('report', file('used.json'))).toBe(2);
    expect(requests).toEqual([]);
  });

  describe('after a validation that was stopped: no permits-used.json, the uses in permits-used', () => {
    const claim = (name: string, value: unknown) => {
      mkdirSync(file('permits-used'), { recursive: true });
      writeFileSync(join(file('permits-used'), name), typeof value === 'string' ? value : JSON.stringify(value));
    };
    const taken = (step: string, at?: string) => ({ ...use('p-1', at), runId: 'run-1', step });

    it('CLI · permits report · the uses are read from the folder, oldest first, and it says that the validation did not end', async () => {
      claim('x-1.json', taken('second', '2026-01-10T10:00:09.000Z'));
      claim('x-2.json', taken('first'));
      expect(await run('report', file('permits-used.json'))).toBe(0);
      expect(requests.map((r) => [r.body!.run, r.body!.step])).toEqual([['run-1', 'first'], ['run-1', 'second']]);
      expect(stdout).toContain('2 of 2 uses');
      expect(stdout).toMatch(/did not end.*report again/s);
      // the list the next validation writes holds the same uses
      expect(await run('report', usedFile([taken('first'), taken('second', '2026-01-10T10:00:09.000Z')]))).toBe(0);
      expect(stdout).not.toContain('did not end');
      expect(permits[0]!.uses).toBe(0);
      expect(reported.size).toBe(2);
    });

    it('CLI · permits report · a use half written, and one that is not a use → named, exit 1, the others go', async () => {
      claim('x-1.json', '{"permit":"p-');
      claim('x-2.json', { permit: 'p-1' });
      claim('x-3.json', taken('a'));
      expect(await run('report', file('permits-used.json'))).toBe(1);
      expect(stdout).toContain('1 of 3 uses');
      expect(requests).toHaveLength(1);
    });

    it('CLI · permits report · --json → the folder the uses came from, and complete: false', async () => {
      claim('x-1.json', taken('a'));
      expect(await run('report', file('permits-used.json'), '--json')).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ file: file('permits-used'), complete: false, uses: [{ outcome: 'recorded' }] });
    });

    it('CLI · permits report · no folder either, or a mistyped name beside it → exit 2, and what to do', async () => {
      expect(await run('report', file('permits-used.json'))).toBe(2);
      expect(stderr).toMatch(/stopped.*permits-used folder/s);
      claim('x-1.json', taken('a'));
      expect(await run('report', file('used.json'))).toBe(2);
      expect(requests).toEqual([]);
    });
  });

  it('CLI · permits report · a file that is not there, and a folder → exit 2', async () => {
    expect(await run('report', file('none.json'))).toBe(2);
    expect(stderr).toContain('none.json');
    expect(await run('report', dir)).toBe(2);
  });

  it('CLI · permits report · a read token, and a platform away half way → exit 1, and that a repeat is safe', async () => {
    broken = () => json({ error: 'read-only token' }, 403);
    expect(await run('report', usedFile([use('p-1')]))).toBe(1);
    expect(stderr).toContain('write scope');
    broken = (path) => (path.includes('p-2') ? json({}, 503) : undefined);
    permits.push(permit('p-2'));
    expect(await run('report', usedFile([use('p-1'), use('p-2')]))).toBe(1);
    expect(stderr).toContain('1 of 2');
    expect(stderr).toMatch(/again/);
  });

  it('CLI · permits report · an older platform without the route → a plain sentence, exit 1', async () => {
    broken = () => new Response('404 Not Found', { status: 404 });
    expect(await run('report', usedFile([use('p-1')]))).toBe(1);
    expect(stderr).toContain('does not have permits yet');
  });
});
