import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClientOutcome, PlatformClient } from '../../reporter-core/client.js';
import { AutomationRunRefusedError, handleAutomationRun, outcomesFor, type RunConfig } from '../run.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const NODE = JSON.stringify(process.execPath);
const CASE = 'case-1';

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

/** The platform, as far as the run reads and writes it: a task, its confirmed configuration, and the run's routes. */
function fakePlatform(config: Partial<RunConfig> | null, task: { status: string } = { status: 'code_ready' }) {
  const calls: Call[] = [];
  let runs = 0;
  let results = 0;
  const ok = <T,>(body: unknown, status = 200): Promise<ClientOutcome<T>> => Promise.resolve({ ok: true, status, body: body as T });
  const client: PlatformClient = {
    get<T>(p: string) {
      calls.push({ method: 'GET', path: p });
      const id = /^\/v1\/automation\/tasks\/([^/]+)$/.exec(p)?.[1];
      if (id !== undefined) return ok<T>({ id, title: 'Pay by card', caseIds: [CASE], worktreePath: null, status: task.status });
      if (p === '/v1/automation/run-config')
        return ok<T>({ active: config === null ? null : { workingDir: '.', envNames: [], timeoutMs: 30_000, resultFormat: 'exit-code', ...config }, proposal: null });
      return Promise.resolve({ ok: false, kind: 'other', status: 404, detail: 'not found' });
    },
    post<T>(p: string, body: unknown) {
      calls.push({ method: 'POST', path: p, body });
      if (p === '/v1/runs') return ok<T>({ run: { id: `run-${++runs}` }, joined: false }, 201);
      if (/^\/v1\/runs\/[^/]+\/results$/.test(p))
        return ok<T>({ items: (body as { results: unknown[] }).results.map((_r, index) => ({ index, status: 'accepted', id: `res-${++results}` })) });
      return ok<T>({});
    },
    upload<T>(p: string, bytes: Buffer, contentType: string) {
      calls.push({ method: 'UPLOAD', path: p, body: { text: bytes.toString('utf8'), contentType } });
      return ok<T>({}, 201);
    },
    del: () => Promise.reject(new Error('not used')),
    patch: () => Promise.reject(new Error('not used')),
    put: () => Promise.reject(new Error('not used')),
  };
  const of = (method: string, re: RegExp) => calls.filter((c) => c.method === method && re.test(c.path));
  return { client, calls, of };
}

let tmp: string;
let worktree: string;

/** A worktree with one committed test file and a script the command runs. */
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plune-automation-run-')));
  worktree = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true });
  git(worktree, 'init', '--quiet');
  git(worktree, 'config', 'user.name', 'Test');
  git(worktree, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(worktree, 'tests', 'pay.spec.ts'), "test('pay by card', async () => {});\n");
  git(worktree, 'add', '.');
  git(worktree, 'commit', '--quiet', '-m', 'draft');
  // The task's own worktree is on its branch, as `createTaskWorktree` leaves it.
  git(worktree, 'checkout', '--quiet', '-b', 'automation/T-1');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const script = (name: string, body: string): string => {
  fs.writeFileSync(path.join(worktree, name), body);
  return `${NODE} ${name}`;
};
const junit = (inner: string) => `<?xml version="1.0"?><testsuites><testsuite name="pay" tests="1">${inner}</testsuite></testsuites>`;
const run = (deps: { client: PlatformClient; env?: NodeJS.ProcessEnv }) =>
  handleAutomationRun({ taskId: 'T-1', worktree, client: deps.client, env: deps.env ?? { ...process.env }, write: () => {} });

describe('plune automate --task --run: the confirmed command, its result recorded', () => {
  it('CLI · automate --run · a green JUnit run makes a run and `passed` for the task case, and finishes the run', async () => {
    const cmd = script('green.js', `require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/junit.xml', ${JSON.stringify(junit('<testcase classname="tests/pay.spec.ts" name="pay by card"/>'))});console.log('1 passed');`);
    const p = fakePlatform({ command: cmd, resultFormat: 'junit', reportPath: 'out/junit.xml' });
    const out = await run(p);
    expect(out).toMatchObject({ recorded: true, runId: 'run-1', outcomes: [{ testCaseId: CASE, status: 'passed' }] });
    expect(p.of('POST', /^\/v1\/runs$/)[0]!.body).toMatchObject({ kind: 'automated', labels: ['automation-task:T-1'] });
    expect(p.of('POST', /results$/)[0]!.body).toMatchObject({ results: [{ testCaseId: CASE, status: 'passed', resultKey: 'automation:T-1:case-1' }] });
    expect(p.of('POST', /events$/)[0]).toMatchObject({ path: '/v1/runs/run-1/events', body: { event: 'finish' } });
  });

  it('CLI · automate --run · a red JUnit run is `failed` with a short message, and the whole log is attached', async () => {
    const noise = Array.from({ length: 200 }, (_, i) => `line ${i} of the runner's output`).join('\\n');
    const cmd = script(
      'red.js',
      `require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/junit.xml', ${JSON.stringify(junit('<testcase name="pay by card"><failure message="expected 200, got 500">stack…</failure></testcase>'))});console.log("${noise}");console.log('LAST LINE');process.exit(1);`,
    );
    const p = fakePlatform({ command: cmd, resultFormat: 'junit', reportPath: 'out/junit.xml' });
    const out = await run(p);
    expect(out).toMatchObject({ recorded: true, outcomes: [{ status: 'failed' }] });
    const sent = (p.of('POST', /results$/)[0]!.body as { results: { errorContext: string }[] }).results[0]!;
    expect(sent.errorContext).toContain('expected 200, got 500');
    expect(sent.errorContext.length).toBeLessThanOrEqual(500);
    const [log] = p.of('UPLOAD', /^\/v1\/results\/res-1\/files\?name=automation-run\.log$/);
    expect((log!.body as { text: string }).text).toContain('line 0 of');
    expect((log!.body as { text: string }).text).toContain('LAST LINE');
  });

  it('CLI · automate --run · a timeout stops the process and the child that would outlive it; `failed` «timeout»; the run is finished', async () => {
    const pidFile = path.join(tmp, 'child.pid');
    const cmd = script(
      'hang.js',
      `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));console.log('started');setInterval(()=>{},1000);`,
    );
    const p = fakePlatform({ command: cmd, timeoutMs: 3_000 });
    const started = Date.now();
    const out = await run(p);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(out).toMatchObject({ recorded: true, timedOut: true, outcomes: [{ status: 'failed', message: expect.stringMatching(/^timeout/) as unknown }] });
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    await new Promise((r) => setTimeout(r, 500));
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(p.of('POST', /events$/)).toHaveLength(1);
  }, 30_000);

  it('CLI · automate --run · a task cancelled during the run stops the process and its child; nothing is recorded', async () => {
    const pidFile = path.join(tmp, 'child.pid');
    const cmd = script(
      'hang.js',
      `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000);`,
    );
    const task = { status: 'running' };
    const p = fakePlatform({ command: cmd, timeoutMs: 60_000 }, task);
    const lines: string[] = [];
    const started = Date.now();
    const pending = handleAutomationRun({ taskId: 'T-1', worktree, client: p.client, env: { ...process.env }, write: (l) => void lines.push(l), pollMs: 200 });
    while (!fs.existsSync(pidFile)) await new Promise((r) => setTimeout(r, 100));
    task.status = 'cancelled';
    const out = await pending;
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(out).toEqual({ recorded: false, reason: 'Not recorded: task T-1 was cancelled during the run, so the run and the processes under it were stopped.', changed: [] });
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    await new Promise((r) => setTimeout(r, 500));
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(p.of('POST', /^\/v1\/runs/)).toHaveLength(0);
    expect(lines.at(-1)).toBe(out.recorded ? '' : out.reason);
  }, 30_000);

  it('CLI · automate --run · two tasks never work in one worktree: task T-2 is refused the worktree of T-1, and nothing runs', async () => {
    const marker = path.join(tmp, 'ran');
    const cmd = script('mark.js', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');`);
    const p = fakePlatform({ command: cmd });
    const err = await handleAutomationRun({ taskId: 'T-2', worktree, client: p.client, env: { ...process.env }, write: () => {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AutomationRunRefusedError);
    expect((err as Error).message).toBe(`Not run: ${worktree} is on automation/T-1, not on automation/T-2. One task works in one worktree; task T-2 runs only in its own.`);
    expect(fs.existsSync(marker)).toBe(false);
    expect(p.of('POST', /^\/v1\/runs/)).toHaveLength(0);
    // The worktree's own task still runs in it.
    expect(await run(p)).toMatchObject({ recorded: true });
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('CLI · automate --run · a run that changes its test file records nothing and says which file', async () => {
    const cmd = script('rewrite.js', `require('fs').appendFileSync('tests/pay.spec.ts', '// changed\\n');`);
    const p = fakePlatform({ command: cmd });
    const lines: string[] = [];
    const out = await handleAutomationRun({ taskId: 'T-1', worktree, client: p.client, env: { ...process.env }, write: (l) => lines.push(l) });
    expect(out).toMatchObject({ recorded: false, changed: ['tests/pay.spec.ts'] });
    expect(lines.join('\n')).toMatch(/Not recorded: the run changed its own test files \(tests\/pay\.spec\.ts\)/);
    expect(p.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('CLI · automate --run · two runs in a row are two runs, each with its own result and time', async () => {
    const cmd = script('ok.js', `setTimeout(()=>{},20);`);
    const p = fakePlatform({ command: cmd });
    const first = await run(p);
    await new Promise((r) => setTimeout(r, 15));
    const second = await run(p);
    expect(first).toMatchObject({ recorded: true, runId: 'run-1' });
    expect(second).toMatchObject({ recorded: true, runId: 'run-2' });
    const batches = p.of('POST', /results$/).map((c) => (c.body as { results: { execution: { startedAt: string } }[] }).results[0]!);
    expect(p.of('POST', /results$/).map((c) => c.path)).toEqual(['/v1/runs/run-1/results', '/v1/runs/run-2/results']);
    expect(batches[0]!.execution.startedAt).not.toBe(batches[1]!.execution.startedAt);
  });

  it('CLI · automate --run · a token in the output is stored as [redacted]; the value comes from the environment, never the configuration', async () => {
    const token = ['plune', 'secret', 'A1b2C3d4E5f6'].join('-');
    const cmd = script('leak.js', `console.log('using ' + process.env.APP_TOKEN);`);
    const p = fakePlatform({ command: cmd, envNames: ['APP_TOKEN'] });
    await run({ client: p.client, env: { ...process.env, APP_TOKEN: token } });
    const text = (p.of('UPLOAD', /files/)[0]!.body as { text: string }).text;
    expect(text).toContain('using [redacted]');
    expect(text).not.toContain(token);
    expect(JSON.stringify(p.calls)).not.toContain(token);
  });

  it('CLI · automate --run · no confirmed configuration, or a variable this machine lacks, runs nothing and records nothing', async () => {
    const none = fakePlatform(null);
    await expect(run(none)).rejects.toBeInstanceOf(AutomationRunRefusedError);
    const lacking = fakePlatform({ command: script('x.js', ''), envNames: ['NOT_SET_ON_THIS_MACHINE'] });
    await expect(run({ client: lacking.client, env: {} })).rejects.toThrow(/needs NOT_SET_ON_THIS_MACHINE/);
    expect([...none.calls, ...lacking.calls].filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('outcomesFor · an unknown format, or a JUnit report that is not one, is `failed` «format not understood», never skipped', () => {
    const ran = { code: 0, timedOut: false, output: '', omitted: 0, durationMs: 1 };
    const base: RunConfig = { command: 'x', workingDir: '.', envNames: [], timeoutMs: 1000, resultFormat: 'tap' };
    expect(outcomesFor([CASE], base, ran, undefined)).toEqual([{ testCaseId: CASE, status: 'failed', message: "format not understood: 'tap'" }]);
    const junitCfg = { ...base, resultFormat: 'junit', reportPath: 'r.xml' };
    expect(outcomesFor([CASE], junitCfg, ran, { text: 'not xml at all <', file: 'r.xml' })[0]).toMatchObject({ status: 'failed', message: expect.stringMatching(/^format not understood/) as unknown });
    expect(outcomesFor([CASE], junitCfg, ran, undefined)[0]).toMatchObject({ status: 'failed', message: expect.stringMatching(/^format not understood: no JUnit report/) as unknown });
    // Two cases, each named by its test: each gets its own.
    const two = junit(`<testcase name="${CASE} pays"/><testcase name="case-2 refunds"><failure message="boom"/></testcase>`);
    expect(outcomesFor([CASE, 'case-2'], junitCfg, ran, { text: two, file: 'r.xml' }).map((o) => o.status)).toEqual(['passed', 'failed']);
  });
});
