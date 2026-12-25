// The run of an automation task's tests: the command a person confirmed for the project, in the task's worktree, held to
// its time and to a ceiling of output, and its result recorded on the platform as a run of its own.
//
// - The configuration comes from the platform (`GET /v1/automation/run-config`) and holds only once a person allowed
//   it; the command is never taken from this machine's flags.
// - A run past its time has its whole process tree stopped: `taskkill /T /F` on Windows, the process group elsewhere.
// - The test files are hashed before and after: a run that changed them records nothing, and says which.
// - Every run is a new run with new results; nothing earlier is overwritten.
// - The log is masked before it leaves the machine: the values of the configuration's variables are `[redacted]`, and
//   any other credential shape is masked as the reporter masks it.

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitConfigRefusedError, gitSync } from '../cli/git.js';
import { readJUnit } from '../importers/junit.js';
import { maskCredentials } from '../reporter-core/code-snapshot.js';
import type { PlatformClient } from '../reporter-core/client.js';
import { resolveInWorktree, taskWorktreeDefault } from './worktree.js';
import { systemProgram } from '../util/system-program.js';

/** The platform's `AutomationRunConfig`: the fields this reads. */
export interface RunConfig {
  command: string;
  workingDir: string;
  envNames: string[];
  timeoutMs: number;
  resultFormat: string;
  reportPath?: string;
}

/** The fields of `GET /v1/automation/tasks/:id` this reads. */
export interface AutomationTaskRef {
  id: string;
  title: string;
  caseIds: string[];
  worktreePath: string | null;
  /** Read again during the run: `cancelled` stops it. */
  status?: string;
}

/** No run was recorded: no confirmed configuration, a variable missing, or the run changed its own tests. (exit 2 / 1) */
export class AutomationRunRefusedError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 2,
  ) {
    super(message);
    this.name = 'AutomationRunRefusedError';
  }
}

/** What the captured log keeps: the first and the last half of this, with a line where the middle was cut. */
export const OUTPUT_MAX_BYTES = 256 * 1024;
/** A failure's message on the result: one or two lines, the whole of it is in the log. */
const MESSAGE_MAX = 500;
/** After the kill, how long the pipes get to close before they are let go. */
const DRAIN_MS = 5_000;

export interface Bounded {
  code: number | null;
  timedOut: boolean;
  output: string;
  /** Bytes the ceiling left out of `output`. */
  omitted: number;
  durationMs: number;
  /** Stopped by `signal` (the task was cancelled), not by its end or its time. */
  cancelled?: boolean;
}

/** Stop `pid` and every process under it. */
export function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') execFileSync(systemProgram('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // Gone already.
  }
}

/** Run `command` through the shell in `cwd`, stdout and stderr in one log, stopped (with its children) at `timeoutMs`. */
export function runBounded(opts: { command: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes?: number; signal?: AbortSignal }): Promise<Bounded> {
  const max = opts.maxBytes ?? OUTPUT_MAX_BYTES;
  const started = Date.now();
  return new Promise((resolve) => {
    // Its own process group off Windows, so the kill reaches the children too.
    const child = spawn(opts.command, { cwd: opts.cwd, env: opts.env, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let seen = 0;
    const take = (chunk: Buffer) => {
      seen += chunk.length;
      if (head.length < max / 2) {
        const room = max / 2 - head.length;
        head = Buffer.concat([head, chunk.subarray(0, room)]);
        chunk = chunk.subarray(room);
      }
      if (chunk.length > 0) {
        tail = Buffer.concat([tail, chunk]);
        if (tail.length > max / 2) tail = tail.subarray(tail.length - max / 2);
      }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drain);
      const omitted = seen - head.length - tail.length;
      const output = omitted > 0 ? `${head.toString('utf8')}\n[… ${omitted} bytes of output cut …]\n${tail.toString('utf8')}` : Buffer.concat([head, tail]).toString('utf8');
      opts.signal?.removeEventListener('abort', cancel);
      resolve({ code, timedOut, output, omitted, durationMs: Date.now() - started, ...(cancelled ? { cancelled } : {}) });
    };
    let drain: NodeJS.Timeout | undefined;
    let cancelled = false;
    const stop = () => {
      if (child.pid !== undefined) killTree(child.pid);
      // A grandchild that kept a pipe open is gone with the tree; should a pipe still hang, the run ends anyway.
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      }, DRAIN_MS);
    };
    const cancel = () => {
      if (done || cancelled || timedOut) return;
      cancelled = true;
      clearTimeout(timer);
      stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    if (opts.signal?.aborted) cancel();
    else opts.signal?.addEventListener('abort', cancel);
    child.on('error', (err) => {
      take(Buffer.from(`${err.message}\n`));
      finish(null);
    });
    child.on('close', (code) => finish(timedOut || cancelled ? null : code));
  });
}

const TEST_FILE = /\.(?:spec|test)\.[cm]?[jt]sx?$/;

/** sha256 of each test file git tracks in the worktree: under `tests/`, or named `*.spec.*` / `*.test.*`. */
export function hashTestFiles(worktree: string): Map<string, string> {
  const listed = gitSync(['-c', 'core.quotePath=false', 'ls-files', '-z'], { cwd: worktree, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const hashes = new Map<string, string>();
  for (const rel of listed.split('\0')) {
    if (rel === '' || !(rel.startsWith('tests/') || TEST_FILE.test(rel))) continue;
    const file = path.join(worktree, rel);
    hashes.set(rel, fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'deleted');
  }
  return hashes;
}

/** The files whose hash differs between the two, sorted. */
export function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((n) => before.get(n) !== after.get(n)).sort();
}

/** The log as it is stored: the variables' values `[redacted]` first (longest first, so none is left half-shown), then every credential shape. */
export function maskLog(text: string, secrets: string[]): string {
  let out = text;
  for (const s of [...secrets].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(s).join('[redacted]');
  return maskCredentials(out);
}

export type CaseStatus = 'passed' | 'failed' | 'skipped';
export interface CaseOutcome {
  testCaseId: string;
  status: CaseStatus;
  message: string;
}

const short = (s: string): string => (s.length > MESSAGE_MAX ? `${s.slice(0, MESSAGE_MAX - 1)}…` : s);

/**
 * Each case of the task from what the run left: a timeout and an unknown format are `failed` with the reason; `exit-code` is
 * the exit code; `junit` is the tests of the report that name the case (by its id), or all of them when none does.
 */
export function outcomesFor(caseIds: string[], config: RunConfig, run: Bounded, report: { text: string; file: string } | undefined): CaseOutcome[] {
  const all = (status: CaseStatus, message: string) => caseIds.map((testCaseId) => ({ testCaseId, status, message: short(message) }));
  if (run.timedOut) return all('failed', `timeout: stopped after ${config.timeoutMs} ms, with its child processes`);
  if (config.resultFormat === 'exit-code') return all(run.code === 0 ? 'passed' : 'failed', run.code === 0 ? '' : `exit code ${run.code ?? 'none'}`);
  if (config.resultFormat !== 'junit') return all('failed', `format not understood: '${config.resultFormat}'`);
  if (report === undefined) return all('failed', `format not understood: no JUnit report at ${config.reportPath ?? '(no reportPath)'} (exit code ${run.code ?? 'none'})`);
  let tests;
  try {
    tests = readJUnit(report.text, report.file);
  } catch (err) {
    return all('failed', `format not understood: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (tests.length === 0) return all('failed', 'format not understood: the JUnit report holds no test');
  const named = (id: string) => tests.filter((t) => t.testCaseId === id || (t.title ?? '').includes(id));
  const anyNamed = caseIds.some((id) => named(id).length > 0);
  return caseIds.map((testCaseId) => {
    const mine = anyNamed ? named(testCaseId) : tests;
    if (mine.length === 0) return { testCaseId, status: 'failed', message: 'no test in the report names this case' };
    const failed = mine.find((t) => t.rawStatus === 'failure' || t.rawStatus === 'error');
    if (failed !== undefined) return { testCaseId, status: 'failed', message: short(`${failed.title ?? ''}: ${failed.errorContext ?? failed.rawStatus}`.trim()) };
    if (mine.every((t) => t.rawStatus === 'skipped')) return { testCaseId, status: 'skipped', message: '' };
    return { testCaseId, status: 'passed', message: '' };
  });
}

export interface AutomationRunDeps {
  taskId: string;
  client: PlatformClient;
  /** The task's worktree; default: the one the task names, else `<repo>-automation/<task>` beside the checkout. */
  worktree?: string;
  repo?: string;
  env?: NodeJS.ProcessEnv;
  write?: (line: string) => void;
  /** How often the task is read again during the run, to stop it once cancelled. Default 5 s. */
  pollMs?: number;
}

export type AutomationRunResult =
  | { recorded: true; runId: string; outcomes: CaseOutcome[]; timedOut: boolean }
  | { recorded: false; reason: string; changed: string[] };

async function must<T>(what: string, call: Promise<{ ok: true; status: number; body: T } | { ok: false; status: number | null; detail: string }>): Promise<T> {
  const out = await call;
  if (!out.ok) throw new AutomationRunRefusedError(`${what} failed — HTTP ${out.status ?? 'none'}${out.detail ? `: ${out.detail}` : ''}`, 1);
  return out.body;
}

/** `plune automate --task <id> --run`: run the confirmed command in the task worktree and record the result. */
export async function handleAutomationRun(deps: AutomationRunDeps): Promise<AutomationRunResult> {
  const { client, taskId } = deps;
  const env = deps.env ?? process.env;
  const write = deps.write ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const task = await must<AutomationTaskRef>('reading the task', client.get(`/v1/automation/tasks/${encodeURIComponent(taskId)}`));
  const state = await must<{ active: RunConfig | null }>('reading the run configuration', client.get('/v1/automation/run-config'));
  const config = state.active;
  if (config === null)
    throw new AutomationRunRefusedError('No run configuration holds for this project: an agent proposes one (PUT /v1/automation/tasks/:id/run-config) and a person allows it.');
  const missing = config.envNames.filter((n) => env[n] === undefined);
  if (missing.length > 0) throw new AutomationRunRefusedError(`Not run: the configuration needs ${missing.join(', ')}, and this machine's environment does not set them.`);

  const repo = path.resolve(deps.repo ?? process.cwd());
  const worktree = deps.worktree ?? task.worktreePath ?? taskWorktreeDefault(repo, taskId);
  if (!fs.existsSync(worktree)) throw new AutomationRunRefusedError(`No worktree of task ${taskId} at ${worktree}: write the code first (plune automate <case> --task ${taskId}).`);
  // One task per worktree: the task's own is on its branch, `automation/<task>`; another task's worktree is not this one's to run in.
  const own = `automation/${taskId}`;
  let branch: string;
  try {
    branch = gitSync(['branch', '--show-current'], { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (err) {
    if (err instanceof GitConfigRefusedError) throw new AutomationRunRefusedError(err.message);
    throw new AutomationRunRefusedError(`${worktree} is not a git worktree: task ${taskId} runs only in its own (${own}).`);
  }
  if (branch !== own)
    throw new AutomationRunRefusedError(`Not run: ${worktree} is on ${branch === '' ? 'no branch' : branch}, not on ${own}. One task works in one worktree; task ${taskId} runs only in its own.`);
  const cwd = config.workingDir === '.' ? fs.realpathSync(worktree) : resolveInWorktree(worktree, config.workingDir);
  // Inside the worktree, as every path of the configuration: the platform checks it, and so does this.
  const reportFile = config.reportPath === undefined ? undefined : resolveInWorktree(worktree, `${config.workingDir}/${config.reportPath}`);
  // A report of an earlier run must not pass for this one's.
  if (reportFile !== undefined) fs.rmSync(reportFile, { force: true });

  const before = hashTestFiles(worktree);
  const startedAt = new Date().toISOString();
  write(`Running \`${config.command}\` in ${cwd} (at most ${config.timeoutMs} ms).`);
  // A task cancelled on the platform during the run stops it, with every process under it.
  const abort = new AbortController();
  const poll = setInterval(() => {
    void client.get<AutomationTaskRef>(`/v1/automation/tasks/${encodeURIComponent(taskId)}`).then(
      (now) => {
        if (now.ok && now.body.status === 'cancelled') abort.abort();
      },
      () => {},
    );
  }, deps.pollMs ?? 5_000);
  let run: Bounded;
  try {
    run = await runBounded({ command: config.command, cwd, env: { ...env }, timeoutMs: config.timeoutMs, signal: abort.signal });
  } finally {
    clearInterval(poll);
  }
  if (run.cancelled === true) {
    const reason = `Not recorded: task ${taskId} was cancelled during the run, so the run and the processes under it were stopped.`;
    write(reason);
    return { recorded: false, reason, changed: [] };
  }
  const finishedAt = new Date().toISOString();
  const changed = changedFiles(before, hashTestFiles(worktree));
  if (changed.length > 0) {
    const reason = `Not recorded: the run changed its own test files (${changed.join(', ')}), so its result is not the result of the tests that were written.`;
    write(reason);
    return { recorded: false, reason, changed };
  }

  const report = reportFile !== undefined && fs.existsSync(reportFile) ? { text: fs.readFileSync(reportFile, 'utf8'), file: reportFile } : undefined;
  const outcomes = outcomesFor(task.caseIds, config, run, report);
  const log = maskLog(run.output, config.envNames.map((n) => env[n] ?? ''));

  const started = await must<{ run: { id: string } }>(
    'starting the run',
    client.post('/v1/runs', {
      schemaVersion: 2,
      kind: 'automated',
      title: `Automation · ${task.title}`.slice(0, 200),
      labels: [`automation-task:${taskId}`.slice(0, 64)],
      meta: { branch: `automation/${taskId}` },
    }),
  );
  const runId = started.run.id;
  const execution = { startedAt, finishedAt, durationMs: run.durationMs };
  const sent = await must<{ items: { index: number; status: string; id?: string; reason?: string }[] }>(
    'sending the results',
    client.post(`/v1/runs/${runId}/results`, {
      results: outcomes.map((o) => ({
        resultKey: `automation:${taskId}:${o.testCaseId}`,
        testCaseId: o.testCaseId,
        status: o.status,
        execution,
        ...(o.message === '' ? {} : { errorContext: o.message }),
      })),
    }),
  );
  // The whole log beside every result, so each case's page shows what ran.
  for (const item of sent.items) {
    if (item.id === undefined) {
      write(`Result ${item.index} not kept: ${item.status}${item.reason ? ` (${item.reason})` : ''}.`);
      continue;
    }
    if (log !== '') await must('attaching the log', client.upload(`/v1/results/${item.id}/files?name=automation-run.log`, Buffer.from(log, 'utf8'), 'text/plain; charset=utf-8'));
  }
  await must('finishing the run', client.post(`/v1/runs/${runId}/events`, { event: 'finish' }));
  for (const o of outcomes) write(`${o.status.padEnd(7)} ${o.testCaseId}${o.message ? ` — ${o.message}` : ''}`);
  return { recorded: true, runId, outcomes, timedOut: run.timedOut };
}
