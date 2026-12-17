import { readFileSync } from 'node:fs';
import { resolveApiUrl } from '../api-url.js';
import { loadToken } from '../credentials.js';
import { parseRetryAfter } from '../../reporter-core/client.js';
import { printable } from '../../reporter-core/failure-detail.js';
import type { ImportFormat } from '../../importers/index.js';
import type { KeyRef } from '../../reporter-core/types.js';
import { readImportReport } from './run-import.js';
import { RunCommandError } from './run-lifecycle.js';
import { NotLoggedInError, SyncFileError, SyncHttpError, SyncNetworkError, TokenRejectedError } from './sync.js';

/**
 * `plune run import <report> --check` and `plune cases link <report>`: a suite that already has tests gets its
 * cases keyed to them, so the import of its report finds every test and nothing goes to the review queue.
 *
 * The key of a test is never built here. Both commands read the report with the import's own reader
 * (`readImportReport`), so the key they look up is the key `run import` will send — for JUnit the path-title
 * `classname#name`. A file of cases names a test by that key, and a key the report does not hold is refused.
 *
 * The one rule this file exists for: a lookup that did not answer is not «no case has this key». A 403 from a
 * proxy, a 429 or a 500 on `POST /v1/test-cases/resolve` stops the command before anything is written; read as
 * «not found», it creates a second case for every test that already has one.
 */

export interface CaseKeysDeps {
  apiUrl?: string;
  loadToken?: () => string | null;
  fetchImpl?: typeof fetch;
  /** Sent on every request: a proxy in front of the platform can refuse a client that names none. */
  userAgent?: string;
  write?: (line: string) => void;
  /** The pause before a throttled request is sent again; a test passes one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
}

/** How many times one request waits out a throttle before the command stops. */
const THROTTLE_RETRIES = 5;

/** A test of the report, by the key the import sends for it. */
export interface ReportTest {
  key: KeyRef;
  title: string;
  specRef?: string;
}

/** The platform answered something other than what the step needs. (exit 1, like any HTTP failure) */
export class PlatformAnswerError extends SyncHttpError {
  constructor(
    status: number,
    what: string,
    detail: string,
    readonly body?: unknown,
  ) {
    super(status, detail);
    this.name = 'PlatformAnswerError';
    this.message = `plune: ${what} answered HTTP ${status}${detail === '' ? '' : ` (${detail})`}. Stopped: nothing more was written.`;
  }
}

/** Ids and keys come from the platform and the report: printed without control characters. */
const show = (s: string): string => printable(s);

function bodyError(body: unknown): string {
  // A proxy answers in text (Cloudflare: `error code: 1010`), and that text is the reason.
  if (typeof body === 'string') return printable(body.trim().slice(0, 200));
  const error = body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  return typeof error === 'string' ? error : '';
}

type Request = <T>(method: string, path: string, body?: unknown) => Promise<{ status: number; body: T }>;

/** One request to the platform with the caller's token. Every answer outside 2xx throws; the caller decides which it can take. */
function platform(deps: CaseKeysDeps): Request {
  const apiUrl = resolveApiUrl(deps.apiUrl);
  const token = (deps.loadToken ?? loadToken)();
  if (token === null) throw new NotLoggedInError();
  const doFetch = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': deps.userAgent ?? 'plune-cli' };
  return async <T>(method: string, path: string, body?: unknown) => {
    for (let attempt = 0; ; attempt++) {
      const answer = await once<T>(method, path, body);
      // A throttle (a 429 with Retry-After and no `quota` object) frees within the minute: wait and send again.
      // A quota, or a 429 that names no wait, stops at once: waiting frees nothing.
      if (answer.wait === null || attempt >= THROTTLE_RETRIES) return answer.done();
      await sleep(answer.wait);
    }
  };

  async function once<T>(method: string, path: string, body?: unknown) {
    let res: Response;
    try {
      res = await doFetch(`${apiUrl}${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
      });
    } catch {
      throw new SyncNetworkError(apiUrl);
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text === '' ? undefined : JSON.parse(text);
    } catch {
      parsed = text;
    }
    const status = res.status;
    const quota = parsed !== null && typeof parsed === 'object' && 'quota' in parsed;
    const wait = status === 429 && !quota ? parseRetryAfter(res.headers.get('retry-after')) : null;
    const done = (): { status: number; body: T } => {
      if (status === 401) throw new TokenRejectedError(apiUrl);
      if (status < 200 || status > 299) throw new PlatformAnswerError(status, `${method} ${path}`, bodyError(parsed), parsed);
      return { status, body: parsed as T };
    };
    return { wait, done };
  }
}

/** The report's tests, one per key: a test that ran twice (a retry) is one case. */
export function reportTests(file: string, format?: ImportFormat): ReportTest[] {
  const { results } = readImportReport(file, format);
  if (results.length === 0) throw new RunCommandError(`No test cases in ${file} — it parsed, but there is nothing in it.`);
  const byKey = new Map<string, ReportTest>();
  for (const r of results) {
    const key = r.keys[0];
    if (key === undefined || byKey.has(key.value)) continue;
    byKey.set(key.value, { key, title: r.title ?? key.value, ...(r.specRef !== undefined ? { specRef: r.specRef } : {}) });
  }
  return [...byKey.values()];
}

/** The platform's batch, as it caps it. */
const RESOLVE_CHUNK = 500;

/**
 * The case each key finds, `null` for none. Throws on any answer that is not a full list: the caller writes
 * nothing it decided from a lookup that did not happen.
 */
export async function resolveKeys(request: Request, keys: KeyRef[]): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  for (let i = 0; i < keys.length; i += RESOLVE_CHUNK) {
    const part = keys.slice(i, i + RESOLVE_CHUNK);
    const { status, body } = await request<{ results?: { key?: KeyRef; testCaseId?: unknown }[] }>('POST', '/v1/test-cases/resolve', { keys: part });
    const rows = body?.results;
    if (!Array.isArray(rows) || rows.length !== part.length) {
      throw new PlatformAnswerError(status, 'POST /v1/test-cases/resolve', 'the answer has no result for every key');
    }
    rows.forEach((row, n) => {
      const id = row?.testCaseId;
      if (id !== null && typeof id !== 'string') throw new PlatformAnswerError(status, 'POST /v1/test-cases/resolve', 'a result has no testCaseId');
      found.set(part[n]!.value, id);
    });
  }
  return found;
}

export interface CheckRow {
  key: string;
  title: string;
  caseId: string | null;
}

/** `run import --check`: which tests of the report find a case. Reads only. */
export async function handleKeysCheck(options: CaseKeysDeps & { file: string; format?: ImportFormat }): Promise<{ rows: CheckRow[]; found: number; missing: number }> {
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const tests = reportTests(options.file, options.format);
  const found = await resolveKeys(platform(options), tests.map((t) => t.key));
  const rows = tests.map((t) => ({ key: t.key.value, title: t.title, caseId: found.get(t.key.value) ?? null }));
  for (const r of rows) write(r.caseId === null ? `not found  ${show(r.key)}` : `found      ${show(r.key)}  -> case ${show(r.caseId)}`);
  const hits = rows.filter((r) => r.caseId !== null).length;
  write(`${rows.length} test(s) in the report: ${hits} find a case, ${rows.length - hits} do not. Nothing was written.`);
  return { rows, found: hits, missing: rows.length - hits };
}

/** One case of the `--from` file: the test by its key, and what a person reads about it. */
export interface LinkEntry {
  key: string;
  /** Defaults to the report's name of the test. */
  title?: string;
  description?: string;
  steps?: { action: string; expected?: string }[];
  expected?: string;
  /** A case that already describes this test: the key is added to it instead of creating one. */
  caseId?: string;
}

export type LinkOutcome =
  | { key: string; action: 'linked'; caseId: string }
  | { key: string; action: 'fill'; caseId: string }
  | { key: string; action: 'create'; title: string; caseId?: string }
  | { key: string; action: 'add-key'; caseId: string }
  | { key: string; action: 'owned'; caseId: string; inBin: boolean }
  | { key: string; action: 'refused'; reason: string };

function readEntries(from: string): LinkEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(from, 'utf8'));
  } catch {
    throw new SyncFileError(`Cannot read ${printable(from)} as JSON: a list of { "key", "description", "title"?, "caseId"? }.`);
  }
  if (!Array.isArray(raw) || raw.some((e) => e === null || typeof e !== 'object' || typeof (e as { key?: unknown }).key !== 'string')) {
    throw new SyncFileError(`${printable(from)} must be a JSON list of objects, each with a "key" string.`);
  }
  return raw as LinkEntry[];
}

const sameKey = (a: KeyRef, b: KeyRef): boolean => a.kind === b.kind && a.value === b.value;

/**
 * `plune cases link <report> --from <file>`: for each case of the file, find the case its test's key finds; none —
 * create one with the key (or add the key to the `caseId` the entry names, merged into the keys it has); found —
 * leave it alone, except a case with no description, which gets the file's. A title or a description a case has is
 * never rewritten: it may be a person's by now.
 * Without `yes` it only says what it would do — the lookup still runs, so the plan is the real one.
 */
export async function handleCasesLink(
  options: CaseKeysDeps & { file: string; from: string; format?: ImportFormat; yes?: boolean },
): Promise<{ outcomes: LinkOutcome[]; written: boolean }> {
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const tests = new Map(reportTests(options.file, options.format).map((t) => [t.key.value, t]));
  const entries = readEntries(options.from);
  // Before any request: a key the report does not hold was typed, not read, and would never match an import.
  const strangers = entries.filter((e) => !tests.has(e.key)).map((e) => e.key);
  if (strangers.length > 0) {
    throw new SyncFileError(
      `${strangers.length} key(s) in ${printable(options.from)} are not tests of ${printable(options.file)} — take keys from "plune run import <report> --check":\n` +
        strangers.map((k) => `  ${show(k)}`).join('\n'),
    );
  }
  const request = platform(options);
  const found = await resolveKeys(request, entries.map((e) => tests.get(e.key)!.key));

  const outcomes: LinkOutcome[] = [];
  for (const e of entries) outcomes.push(await plan(e));
  async function plan(e: LinkEntry): Promise<LinkOutcome> {
    const test = tests.get(e.key)!;
    const hit = found.get(e.key) ?? null;
    if (hit !== null) {
      if (e.caseId !== undefined && e.caseId !== hit) return { key: e.key, action: 'refused', reason: `the key already belongs to case ${hit}, not ${e.caseId}` };
      // A case a report import made carries no description: that one is filled. Any text there may be a person's.
      if (typeof e.description === 'string' && e.description.trim() !== '') {
        const { body } = await request<{ description?: unknown }>('GET', `/v1/test-cases/${encodeURIComponent(hit)}`);
        if (typeof body?.description !== 'string' || body.description.trim() === '') return { key: e.key, action: 'fill', caseId: hit };
      }
      return { key: e.key, action: 'linked', caseId: hit };
    }
    if (e.caseId !== undefined) return { key: e.key, action: 'add-key', caseId: e.caseId };
    if (typeof e.description !== 'string' || e.description.trim() === '') return { key: e.key, action: 'refused', reason: 'no description to create the case with' };
    if (test.specRef === undefined) return { key: e.key, action: 'refused', reason: 'the report gives no file or class for this test, and an automated case needs one' };
    return { key: e.key, action: 'create', title: e.title ?? test.title };
  }

  if (options.yes === true) {
    for (const [i, o] of outcomes.entries()) {
      const e = entries[i]!;
      const key = tests.get(e.key)!.key;
      try {
        if (o.action === 'create') {
          const test = tests.get(e.key)!;
          const { body } = await request<{ id?: unknown }>('POST', '/v1/test-cases', {
            type: 'automated',
            title: o.title,
            description: e.description,
            specRef: test.specRef,
            externalKeys: [key],
            ...(Array.isArray(e.steps) ? { steps: e.steps } : {}),
            ...(typeof e.expected === 'string' ? { expected: e.expected } : {}),
          });
          if (typeof body?.id === 'string') o.caseId = body.id;
        } else if (o.action === 'fill') {
          await request('PATCH', `/v1/test-cases/${encodeURIComponent(o.caseId)}`, { description: e.description });
        } else if (o.action === 'add-key') {
          const { body } = await request<{ externalKeys?: KeyRef[] }>('GET', `/v1/test-cases/${encodeURIComponent(o.caseId)}`);
          const held = Array.isArray(body?.externalKeys) ? body.externalKeys : [];
          // PATCH replaces the whole list: the keys the case has go back with the new one.
          if (!held.some((k) => sameKey(k, key))) {
            await request('PATCH', `/v1/test-cases/${encodeURIComponent(o.caseId)}`, { externalKeys: [...held, key] });
          }
        }
      } catch (err) {
        // A key another case holds — one in the Bin resolves to nothing, but still holds it: no second case.
        if (err instanceof PlatformAnswerError && err.status === 409) {
          const owner = (err.body as { ownerCaseId?: unknown } | undefined)?.ownerCaseId;
          if (typeof owner === 'string') {
            outcomes[i] = { key: e.key, action: 'owned', caseId: owner, inBin: !(await visible(request, owner)) };
            continue;
          }
        }
        if (err instanceof PlatformAnswerError && err.status === 404 && o.action === 'add-key') {
          outcomes[i] = { key: e.key, action: 'refused', reason: `no case ${o.caseId} in this project` };
          continue;
        }
        throw err;
      }
    }
  }

  for (const line of describeLink(outcomes, options.yes === true)) write(line);
  return { outcomes, written: options.yes === true };
}

/** Whether a case can be read: a case in the Bin is not. Any answer but 200 and 404 is an error. */
async function visible(request: Request, id: string): Promise<boolean> {
  try {
    await request('GET', `/v1/test-cases/${encodeURIComponent(id)}`);
    return true;
  } catch (err) {
    if (err instanceof PlatformAnswerError && err.status === 404) return false;
    throw err;
  }
}

function describeLink(outcomes: LinkOutcome[], wrote: boolean): string[] {
  const lines = outcomes.map((o) => {
    const key = show(o.key);
    switch (o.action) {
      case 'linked':
        return `linked     ${key}  -> case ${show(o.caseId)} (left as it is)`;
      case 'fill':
        return `${wrote ? 'filled   ' : 'fill     '}  ${key}  -> case ${show(o.caseId)} (it had no description)`;
      case 'create':
        return wrote ? `created    ${key}  -> case ${show(o.caseId ?? '?')}` : `create     ${key}  "${show(o.title)}"`;
      case 'add-key':
        return wrote ? `key added  ${key}  -> case ${show(o.caseId)}` : `add key    ${key}  -> case ${show(o.caseId)}`;
      case 'owned':
        return `owned      ${key}  -> case ${show(o.caseId)}${o.inBin ? ' (in the Bin: restore it, no second case was made)' : ' (no second case was made)'}`;
      case 'refused':
        return `refused    ${key}  ${show(o.reason)}`;
    }
  });
  const count = (a: LinkOutcome['action']) => outcomes.filter((o) => o.action === a).length;
  const head = `${count('create')} to create, ${count('add-key')} to add a key to, ${count('fill')} to describe, ${count('linked')} already linked, ${count('owned')} held by another case, ${count('refused')} refused.`;
  lines.push(
    wrote
      ? head.replace('to create', 'created').replace('to add a key to', 'given the key').replace('to describe', 'described')
      : `${head} Dry run: nothing was written - pass --yes to write.`,
  );
  return lines;
}
