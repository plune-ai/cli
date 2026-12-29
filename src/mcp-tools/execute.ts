import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import {
  createPluneApi,
  PluneApiError,
  PluneCallCancelled,
  PluneNetworkError,
  type ApiRequest,
  type ApiResponse,
} from './client.js';
import { PLUNE_TOOLS, defaultVisibleTools, isPluneToolName, offeredTo, pluneTool, type PluneToolName } from './contract.js';
import {
  PREVIEW_LIMITS,
  decidePermission,
  previewOf,
  type PermissionDecision,
  type PermissionOutcome,
  type PermissionPolicy,
} from './policy.js';
import { fileSource, linkSource } from './schemas.js';

/**
 * Runs a tool of the contract against the platform's HTTP API. Transport-free: the MCP server wraps it, and so can the
 * platform's built-in agent. One executor is one agent session — one `X-Plune-Session`, one set of revealed tools, one
 * set of issued confirm values.
 */

export type TokenScope = 'read' | 'write';

export interface ToolError {
  status?: number;
  code: string;
  message: string;
  details?: unknown;
}

export type ToolOutcome = { ok: true; data: Record<string, unknown> } | { ok: false; error: ToolError };

export interface PluneToolExecutorOptions {
  token: string;
  apiUrl: string;
  projectId?: string | undefined;
  /** Defaults to a fresh UUID: one session per executor. */
  sessionId?: string | undefined;
  /** The token's scope when it is known. `read` refuses every write before a request is made. */
  scope?: TokenScope | undefined;
  /**
   * Tools switched off for this caller, by name: none is shown, found by discover_tools or run, and a call to one by
   * its name is refused with `tool_disabled` before any request. A name that is no tool is ignored (a host may hold a
   * name from an older or newer tool set). It hides the tool, not the API route behind it: `plune_api_request` still
   * reaches every route the token may use.
   */
  disabledTools?: readonly string[] | undefined;
  /**
   * Hidden tools listed from the start, as if discover_tools had switched them on. A fixed tool list holds them anyway.
   * A tool that is off, or a writer for a read token, stays out. A name that is no tool is ignored.
   */
  enabledTools?: readonly string[] | undefined;
  fetchImpl?: typeof fetch | undefined;
  userAgent?: string | undefined;
  /**
   * Sentences added to the message of a rejected token (401). The host writes them, because only the host knows what
   * its person can do next: `plune mcp serve` names the address and how to reach another one, a host that serves the
   * tools itself gives none.
   */
  tokenRejectedHint?: string | undefined;
  now?: (() => number) | undefined;
  /**
   * The client's tool list never changes, so it holds every tool the token is offered from the start, and
   * discover_tools switches nothing on. MCP 2026-07-28 asks this of tools/list.
   */
  fixedToolList?: boolean | undefined;
  /**
   * This executor answers one request and is gone (a server over HTTP builds one per request), so nothing it keeps can be
   * read by the next call: a deletion preview gives its reason at once and mints no `confirm` nobody could redeem.
   */
  oneRequest?: boolean | undefined;
  /**
   * The rules of what may be done without a person. Without them every write is asked about - the rules
   * only ever widen what a tool may do on its own, and only the tools that only read are free.
   */
  policy?: PermissionPolicy | undefined;
  /**
   * Puts a call the rules ask about before the person themselves, past the model: `true` when they agree, `false` when
   * they do not or give no answer, `undefined` when the client has no way to ask. Only then does the model get a
   * `confirm` value, which it could send back on its own.
   */
  askPerson?: ((question: string, signal: AbortSignal | undefined) => Promise<boolean | undefined>) | undefined;
  /**
   * The signal of the request this call belongs to. Cancelling that request stops this call and leaves
   * every other call of the session alone.
   */
  signal?: AbortSignal | undefined;
  /**
   * What the server is called, and where the decision of every call is written: the server, the tool, the
   * decision, the status and how long it took - never the arguments, never a token.
   */
  audit?: ((entry: PermissionAuditEntry) => void | Promise<void>) | undefined;
  /** The name of the server, as the audit names it. */
  serverName?: string | undefined;
}

/** What a decision is recorded as: the server, the tool, the decision, the status and the time it took. */
export interface PermissionAuditEntry {
  server: string;
  tool: string;
  decision: PermissionDecision;
  status: 'allowed' | 'asked' | 'denied' | 'failed' | 'cancelled';
  durationMs: number;
}

export interface PluneToolExecutor {
  readonly sessionId: string;
  /** The token's scope as known now: given, or learned from the platform's 403. */
  scope(): TokenScope | undefined;
  /** The tools a client should be shown now. */
  visibleTools(): PluneToolName[];
  execute(name: string, input: unknown, signal?: AbortSignal): Promise<ToolOutcome>;
}

/** A preview as text a person reads: what does not show, or turns the reading order, is written as its code. */
const plainJson = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(/[\p{Cf}\u007f-\u009f\u2028\u2029]/gu, (c) => `\\u{${(c.codePointAt(0) as number).toString(16)}}`);

/** Whether a tool answered with a preview and its confirm value instead of doing the work; the escape hatch keeps the platform's under `body`. */
const holdsPreview = (data: Record<string, unknown>): boolean =>
  [data, asRecord(data['body'])].some((d) => typeof asRecord(d['preview'])['confirm'] === 'string');

/** How long a confirm value of the escape hatch lives — the platform's own five minutes. */
export const CONFIRM_TTL_MS = 5 * 60 * 1000;

/**
 * What a confirm value of the gate starts with. The tools have a confirm value of their own (the preview of a
 * deletion), so the two live in one field but not in one world: the prefix tells them apart.
 */
export const PERMISSION_CONFIRM_PREFIX = 'plune_perm_';

const READ_ONLY_REFUSAL = 'read-only token';

const NO_PROJECT = 'projectId is needed: the server was started without a project (--project or PLUNE_PROJECT). plune_project_context lists the projects.';

const readScopeMessage = (what: string) =>
  `This token has the read scope, so ${what}. Use a token with the write scope (Plune → Account → API tokens) and restart the server.`;

const switchedOffMessage = (name: string) =>
  `\`${name}\` is switched off for this connection. Ask the person who connected Plune to switch it on.`;

const fail = (code: string, message: string, extra: Omit<ToolError, 'code' | 'message'> = {}): ToolOutcome => ({
  ok: false,
  error: { code, message, ...extra },
});

/**
 * The platform's structured details of a 4xx answer (`findings` of a refused strategy, `details` of other routes), one line each,
 * so the agent reads them in the message itself and not only in `details`.
 */
function detailLines(body: unknown): string {
  const b = asRecord(body);
  const lines = [...asArray(b['findings']), ...asArray(b['details'])].map((d) => {
    if (typeof d === 'string') return `- ${d}`;
    const f = asRecord(d);
    const where = [f['rule'], f['path']].filter((x) => typeof x === 'string').join(' at ');
    const said = typeof f['message'] === 'string' ? f['message'] : where === '' ? JSON.stringify(d) : '';
    return `- ${[where, said].filter(Boolean).join(': ')}`;
  });
  return lines.length === 0 ? '' : '\n' + lines.join('\n');
}

/** A route the platform does not have answers without an `error` of its own; a missing object is named. */
const noSuchRoute = (err: PluneApiError): boolean => err.status === 404 && typeof asRecord(err.body)['error'] !== 'string';

function errorOf(err: unknown, tokenRejectedHint?: string): ToolError {
  if (err instanceof PluneApiError) {
    if (err.status === 401)
      return { status: 401, code: 'token_rejected', message: `Plune rejected the token (401): ${err.message}. Run \`plune login\` or set PLUNE_TOKEN to a live token.${tokenRejectedHint === undefined ? '' : ` ${tokenRejectedHint}`}` };
    if (err.status === 403 && err.message === READ_ONLY_REFUSAL)
      return { status: 403, code: 'read_only_token', message: `Plune refused (403): ${readScopeMessage('it cannot write')}` };
    // #2988: a quota 429 carries a `quota` object and no code; a 403 is a missing right. The agent is told which, in words:
    // waiting or another token does not lift a plan limit, and a larger plan does not grant a permission.
    const quota = err.status === 429 && asRecord(err.body)['quota'] !== undefined;
    const code = err.code ?? (quota ? 'quota_exceeded' : `http_${err.status}`);
    if (noSuchRoute(err))
      return { status: 404, code, message: `Plune has no such route (404 ${code}): the server is older than this tool, or the path is not one of its API.`, details: err.body };
    const why = quota ? 'a plan limit is reached, not a missing permission — ' : err.status === 403 ? 'the token or its user lacks the permission, not a plan limit — ' : '';
    return { status: err.status, code, message: `Plune refused (${err.status} ${code}): ${why}${err.message}${detailLines(err.body)}`, details: err.body };
  }
  if (err instanceof PluneNetworkError) return { code: 'network', message: `${err.message}. Check PLUNE_API_URL and the network.` };
  // A cancelled call is not a failure of the platform: it was stopped on purpose, by the client that asked for it.
  if (err instanceof PluneCallCancelled) return { code: 'cancelled', message: 'The call was cancelled.' };
  throw err;
}

/** What to do about a refusal of the interview checklist, by the platform's code. */
const CHECKLIST_NEXT: Readonly<Record<string, string>> = {
  checklist_off: 'Only a person turns it on, in Plune; until then ask what is open with plune_question_ask.',
  checklist_full: 'Send again only the rows that matter most, as many as there is room for, and name the rest to the person, who can drop rows.',
  row_repeated: 'Do not propose it again: read the row there is with plune_get, kind mission-checklist.',
  mission_done: 'Ask the person whether to reopen the mission or to start another; change nothing before that.',
  answer_unknown: 'plune_mission_get lists the sources and plune_project_context the memory rules in force: name one of those ids, or leave answer out.',
};

const afterRefusedChecklist = (err: PluneApiError): string | undefined =>
  noSuchRoute(err) ? 'Ask what is open with plune_question_ask instead.' : CHECKLIST_NEXT[err.code ?? ''];

/** What to do about a question the platform refused, where its own words do not say it. */
function afterRefusedQuestion(err: PluneApiError, template: string): string | undefined {
  // A platform from before a template or `addressee` refuses it as it refuses a typo.
  if (err.status === 400 && /template: Invalid/.test(err.message)) return `This Plune is older than the ${template} question: ask a plain question instead.`;
  if (err.status === 400 && /Unrecognized key.*addressee/.test(err.message)) return 'This Plune is older than the addressee: ask without it.';
  // Not a mission that is not there, which is a 404 too.
  if (err.status === 404 && err.message.startsWith("requirement '")) return 'Check the id or the key; for a requirement the project does not have, propose it with kind create.';
  if (err.code === 'requirement_archived') return 'Ask a person to restore it, or propose a new one with kind create.';
  if (err.code === 'nothing_to_change') return 'Do not ask again: the requirement has this text, so work from it.';
  return undefined;
}

/** Runs a call; a refusal that `nextOf` knows ends with what to do next. */
async function orNext(work: Promise<Record<string, unknown>>, nextOf: (err: PluneApiError) => string | undefined): Promise<Record<string, unknown> | ToolOutcome> {
  try {
    return await work;
  } catch (err) {
    const next = err instanceof PluneApiError ? nextOf(err) : undefined;
    if (next === undefined) throw err;
    const { message, ...rest } = errorOf(err);
    return { ok: false, error: { ...rest, message: `${message.replace(/\.$/, '')}. ${next}` } };
  }
}

const zodMessage = (error: z.ZodError) =>
  error.issues.map((i) => `${i.path.join('.') || '(input)'}: ${i.message}`).join('; ');

const path = (template: string, ...ids: string[]) => {
  let i = 0;
  return template.replace(/:[a-z]+/gi, () => encodeURIComponent(ids[i++] ?? '').replace(/^\.\.?$/, '-'));
};

const withoutUndefined = <T extends Record<string, unknown>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** One field of an object, taken out of it; the rest is the object itself. */
const omit = (o: Record<string, unknown>, key: string): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (k !== key) out[k] = v;
  return out;
};

const asRecord = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const cursorOf = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * The refused items of a `{ done, refused: [{ id, error }] }` answer (a bulk route), one line each with the platform's reason.
 * An answer of another shape has none.
 */
function refusedLines(body: unknown): string[] {
  const b = asRecord(body);
  if (!Array.isArray(b['done'])) return [];
  return asArray(b['refused'])
    .map(asRecord)
    .filter((r) => typeof r['id'] === 'string' && typeof r['error'] === 'string')
    .map((r) => `- ${r['id'] as string}: ${r['error'] as string}`);
}

/** A deletion, by method or by what the body asks for — the escape hatch previews it before anything is sent. */
function isDeletion(req: ApiRequest): boolean {
  if (req.method === 'DELETE') return true;
  if (asRecord(asRecord(req.body)['action'])['kind'] === 'delete') return true;
  return /\/(bulk-delete|purge|empty)$/.test(req.path);
}

/** The escape hatch writes unless it reads: GET, and the one POST that only reads. */
const rawWrites = (method: string, p: string) => method !== 'GET' && !(method === 'POST' && p === '/v1/test-cases/resolve');

/** A path under /v1 on the configured host: no scheme, no host, no dot segments, no encoded ones either. */
function safePath(apiUrl: string, raw: string): string | undefined {
  if (!/^\/v1\/[^\\\s]*$/.test(raw) || raw.startsWith('//') || raw.includes('?') || raw.includes('#')) return undefined;
  if (raw.split('/').some((s) => s === '.' || s === '..' || /^%2e/i.test(s))) return undefined;
  const base = new URL(apiUrl);
  const url = new URL(raw, base);
  return url.origin === base.origin && url.pathname.startsWith('/v1/') ? raw : undefined;
}

export function createPluneToolExecutor(opts: PluneToolExecutorOptions): PluneToolExecutor {
  const sessionId = opts.sessionId ?? randomUUID();
  const now = opts.now ?? Date.now;
  // The signal of the call in flight: one executor serves many calls, and a cancellation belongs to one of them.
  const signals = new AsyncLocalStorage<AbortSignal | undefined>();
  const request = createPluneApi({ ...opts, sessionId, signal: () => signals.getStore() });
  let scope: TokenScope | undefined = opts.scope;
  const disabled = opts.disabledTools ?? [];
  const revealed = new Set<PluneToolName>((opts.enabledTools ?? []).filter(isPluneToolName));
  const confirms = new Map<string, { fingerprint: string; expires: number }>();

  const visibleTools = (): PluneToolName[] => {
    // MCP 2026-07-28: tools/list «MUST NOT vary per-connection or as a side effect of other requests on the connection»,
    // but «MAY vary by the authorization presented on the request»
    // (https://modelcontextprotocol.io/specification/2026-07-28/server/tools). A list that can never grow therefore holds,
    // from the start, every tool this token is offered: the scope and the tools switched off decide, nothing else.
    if (opts.fixedToolList === true) return PLUNE_TOOLS.filter((t) => offeredTo(t, scope, disabled)).map((t) => t.name);
    const core = defaultVisibleTools(scope, disabled);
    const extra = [...revealed].filter((n) => !disabled.includes(n) && !(scope === 'read' && pluneTool(n).write) && !core.includes(n));
    return [...core, ...extra];
  };

  /** One request; a 403 «read-only token» is remembered, so the next write is refused without asking. */
  async function call(req: ApiRequest): Promise<ApiResponse> {
    try {
      return await request(req);
    } catch (err) {
      if (err instanceof PluneApiError && err.status === 403 && err.message === READ_ONLY_REFUSAL) scope = 'read';
      throw err;
    }
  }

  const planned = (req: ApiRequest) => withoutUndefined({ method: req.method, path: req.path, query: req.query, body: req.body });

  async function write(req: ApiRequest, dry: boolean | undefined): Promise<Record<string, unknown>> {
    if (dry === true) return { dryRun: true, request: planned(req) };
    const res = await call(req);
    return { dryRun: false, result: asRecord(res.body) };
  }

  /** Each request on its own: a refusal is that item's answer and the rest go on (AC-03). A dead token stops the batch. */
  async function batch(reqs: ApiRequest[], dry: boolean | undefined, idOf: (body: unknown, i: number) => string | undefined) {
    if (dry === true) return { dryRun: true, requested: reqs.length, applied: 0, requests: reqs.map(planned) };
    const results: Record<string, unknown>[] = [];
    for (const [i, req] of reqs.entries()) {
      try {
        const res = await call(req);
        results.push(withoutUndefined({ ok: true, status: res.status, id: idOf(res.body, i) }));
      } catch (err) {
        const e = errorOf(err, opts.tokenRejectedHint);
        if (e.code === 'token_rejected' || e.code === 'read_only_token' || e.code === 'network') throw err;
        results.push(withoutUndefined({ ok: false, status: e.status, error: e.message, code: e.code }));
      }
    }
    return { dryRun: false, requested: reqs.length, applied: results.filter((r) => r['ok'] === true).length, results };
  }

  const fingerprint = (req: ApiRequest) => JSON.stringify([req.method, req.path, req.query ?? {}, req.body ?? null]);
  /**
   * The call a confirm value belongs to: its tool and its arguments. The confirm value itself is not part of it -
   * the same action asked about twice is the same action, whatever value confirmed it.
   */
  const fingerprintOfArgs = (tool: string, args: Record<string, unknown>) => {
    const { confirm: _ignored, ...rest } = args;
    return JSON.stringify([tool, Object.keys(rest).sort().map((k) => [k, rest[k]])]);
  };

  /** The asks of this session: a confirm value, the call it belongs to, and when it stops being one. */
  const asks = new Map<string, { tool: string; fingerprint: string; expires: number }>();

  /**
   * The calls a person has agreed to and that have not been done yet: the tool answered with a preview and a confirm
   * value of its own (a deletion), so the same call comes once more, and the gate must not ask about it again. Used
   * up by that one call: an agreement to an action is not an agreement to repeat it.
   */
  const approved = new Map<string, number>();

  /** The decision of a call, written where the host keeps it. A failure to write is logged and changes nothing. */
  async function record(entry: PermissionAuditEntry): Promise<void> {
    if (opts.audit === undefined) return;
    try {
      await opts.audit(entry);
    } catch (err) {
      console.error('could not record the decision of a tool call', err);
    }
  }

  type Handler = (input: Record<string, unknown>) => Promise<Record<string, unknown> | ToolOutcome>;
  const str = (v: unknown) => v as string;

  const handlers: Record<PluneToolName, Handler> = {
    async plune_project_context() {
      const [projects, suites, cases, missions, queue, memory] = await Promise.all([
        call({ method: 'GET', path: '/v1/projects' }),
        call({ method: 'GET', path: '/v1/suites' }),
        call({ method: 'GET', path: '/v1/test-cases', query: { limit: '1', stability: '0' } }),
        call({ method: 'GET', path: '/v1/missions' }),
        call({ method: 'GET', path: '/v1/review-items', query: { state: 'pending', limit: '100' } }),
        // A platform that keeps no project memory yet answers 404: no rules, and the rest of the context still stands.
        call({ method: 'GET', path: '/v1/memory/rules', query: { state: 'in_force' } }).catch((err: unknown) => {
          if (err instanceof PluneApiError && err.status === 404) return { status: 404, body: { rules: [] } };
          throw err;
        }),
      ]);
      // Only a rule in force: accepted by a person and not retired. Candidates wait in the queue and never come from this route.
      const memoryRules = asArray(asRecord(memory.body)['rules'])
        .map(asRecord)
        .filter((r) => r['inForce'] === true && typeof r['id'] === 'string' && typeof r['text'] === 'string')
        .map((r) => ({ id: str(r['id']), text: str(r['text']) }));
      const projectList = asArray(asRecord(projects.body)['projects']);
      const only = projectList.length === 1 ? asRecord(projectList[0])['id'] : undefined;
      const projectId = opts.projectId ?? (typeof only === 'string' ? only : null);
      const total = asRecord(cases.body)['total'];
      return {
        projectId,
        projects: projectList,
        suites: asArray(asRecord(suites.body)['suites']),
        cases: { total: typeof total === 'number' ? total : 0 },
        missions: asArray(asRecord(missions.body)['missions']),
        reviewQueue: { pending: asArray(asRecord(queue.body)['items']).length, more: cursorOf(asRecord(queue.body)['nextCursor']) !== null },
        memoryRules,
      };
    },

    async plune_get(i) {
      const route = { 'test-case': '/v1/test-cases/:id', run: '/v1/runs/:id', 'review-item': '/v1/review-items/:id', 'mission-checklist': '/v1/missions/:id/checklist' }[str(i['kind']) as 'run'];
      const read = call({ method: 'GET', path: path(route, str(i['id'])) }).then((res) => ({ kind: str(i['kind']), item: asRecord(res.body) }));
      return orNext(read, (err) => (i['kind'] === 'mission-checklist' ? afterRefusedChecklist(err) : undefined));
    },

    async plune_cases_search(i) {
      const query = withoutUndefined({
        ...(i['filters'] as Record<string, string | string[]> | undefined),
        // A full case weighs ~160 estimated tokens, so the platform's own page of up to 200 filled a model's context
        // in one answer; 20 a page, the rest a cursor away, unless the caller asks for more.
        limit: String(i['limit'] ?? 20),
        cursor: i['cursor'] as string | undefined,
        stability: '0',
      }) as Record<string, string | string[]>;
      const body = asRecord((await call({ method: 'GET', path: '/v1/test-cases', query })).body);
      return withoutUndefined({
        testCases: asArray(body['testCases']),
        total: typeof body['total'] === 'number' ? body['total'] : undefined,
        matching: typeof body['matching'] === 'number' ? body['matching'] : undefined,
        nextCursor: cursorOf(body['nextCursor']),
      });
    },

    async plune_review_list(i) {
      const kinds = i['kinds'] as string[] | undefined;
      const query = withoutUndefined({
        state: i['state'] as string | undefined,
        kind: kinds?.join(','),
        missionId: i['missionId'] as string | undefined,
        limit: i['limit'] === undefined ? undefined : String(i['limit']),
        cursor: i['cursor'] as string | undefined,
      }) as Record<string, string>;
      const body = asRecord((await call({ method: 'GET', path: '/v1/review-items', query })).body);
      return { items: asArray(body['items']), nextCursor: cursorOf(body['nextCursor']) };
    },

    async plune_review_decide(i) {
      const itemIds = i['itemIds'] as string[];
      const res = await call({
        method: 'POST',
        path: '/v1/review-items/decisions',
        ...(i['confirm'] === undefined ? {} : { query: { confirm: str(i['confirm']) } }),
        body: withoutUndefined({ itemIds, state: i['verdict'], rejectionCategory: i['rejectionCategory'], note: i['note'] }),
      });
      const body = asRecord(res.body);
      if (body['preview'] !== undefined) return { requested: itemIds.length, applied: 0, preview: asRecord(body['preview']) };
      const applied = body['applied'];
      return { requested: itemIds.length, applied: typeof applied === 'number' ? applied : 0, report: body };
    },

    async plune_case_propose(i) {
      const cases = (i['cases'] as Record<string, unknown>[]).map((c) => {
        const steps = c['steps'] as string[];
        const stableId = createHash('sha256').update([c['title'], ...steps, c['expected']].join('\n')).digest('hex').slice(0, 32);
        return withoutUndefined({ stableId, execution: 'manual', ...c });
      });
      const req: ApiRequest = {
        method: 'POST',
        path: '/v1/ingest/cairn',
        body: {
          schemaVersion: 1,
          run: withoutUndefined({ runId: `mcp-${sessionId}-${randomUUID().slice(0, 8)}`, mode: 'design', target: str(i['target']), missionId: i['missionId'] as string | undefined }),
          cases,
        },
      };
      if (i['dry_run'] === true) return { dryRun: true, requested: cases.length, applied: 0, requests: [planned(req)] };
      const summary = asRecord((await call(req)).body);
      const proposed = summary['proposed'];
      // An older platform names no entries (and ignores the mission): then there is nothing to return.
      const ids = asArray(summary['itemIds']).filter((x): x is string => typeof x === 'string');
      return { dryRun: false, requested: cases.length, applied: typeof proposed === 'number' ? proposed : 0, ...(ids.length > 0 ? { itemIds: ids } : {}), report: summary };
    },

    async plune_cases_generate(i) {
      const { dry_run, projectId, ...body } = i;
      const project = (projectId as string | undefined) ?? opts.projectId;
      if (project === undefined) return fail('invalid_input', NO_PROJECT);
      return write({ method: 'POST', path: path('/v1/projects/:id/case-generations', project), body: withoutUndefined(body) }, dry_run as boolean | undefined);
    },

    async plune_cases_generation_get(i) {
      const project = (i['projectId'] as string | undefined) ?? opts.projectId;
      if (project === undefined) return fail('invalid_input', NO_PROJECT);
      const res = await call({ method: 'GET', path: path('/v1/projects/:id/case-generations/:generationId', project, str(i['generationId'])) });
      return { generation: asRecord(res.body) };
    },

    async plune_mission_create(i) {
      const { dry_run, ...body } = i;
      return write({ method: 'POST', path: '/v1/missions', body: withoutUndefined(body) }, dry_run as boolean | undefined);
    },

    async plune_mission_get(i) {
      const res = await call({ method: 'GET', path: path('/v1/missions/:id', str(i['missionId'])) });
      return { mission: asRecord(res.body) };
    },

    async plune_mission_update(i) {
      const { dry_run, missionId, ...body } = i;
      return write({ method: 'PATCH', path: path('/v1/missions/:id', str(missionId)), body: withoutUndefined(body) }, dry_run as boolean | undefined);
    },

    async plune_source_add(i) {
      const parsed = (i['kind'] === 'file' ? fileSource : linkSource).safeParse(withoutUndefined(i));
      if (!parsed.success) return fail('invalid_input', `The input does not fit: ${zodMessage(parsed.error)}`);
      const { dry_run, missionId, kind, ...rest } = parsed.data as Record<string, unknown>;
      const req: ApiRequest =
        kind === 'file'
          ? { method: 'POST', path: path('/v1/missions/:id/files', str(missionId)), body: withoutUndefined(rest) }
          : { method: 'POST', path: path('/v1/missions/:id/sources', str(missionId)), body: withoutUndefined({ kind, ...rest }) };
      return write(req, dry_run as boolean | undefined);
    },

    async plune_question_ask(i) {
      const { dry_run, ...body } = i;
      const asked = write({ method: 'POST', path: '/v1/review-items/questions', body: withoutUndefined(body) }, dry_run as boolean | undefined);
      return orNext(asked, (err) => afterRefusedQuestion(err, str(body['template'])));
    },

    async plune_question_list(i) {
      const query = withoutUndefined({
        kind: 'question',
        state: i['state'] as string | undefined,
        answeredSince: i['answeredSince'] as string | undefined,
        limit: i['limit'] === undefined ? undefined : String(i['limit']),
        cursor: i['cursor'] as string | undefined,
      }) as Record<string, string>;
      const body = asRecord((await call({ method: 'GET', path: '/v1/review-items', query })).body);
      const missionId = i['missionId'];
      const since = i['answeredSince'] === undefined ? undefined : Date.parse(str(i['answeredSince']));
      // A platform older than the filter ignores the field and answers with every question, so the filter is applied here too.
      const settledSince = (item: Record<string, unknown>): boolean =>
        since === undefined || ((item['state'] === 'approved' || item['state'] === 'rejected') && Date.parse(str(item['updatedAt'])) > since);
      const questions = asArray(body['items']).filter(
        (item) => (missionId === undefined || asRecord(asRecord(item)['question'])['missionId'] === missionId) && settledSince(asRecord(item)),
      );
      return { questions, nextCursor: cursorOf(body['nextCursor']) };
    },

    async plune_strategy_propose(i) {
      if (i['missionId'] === undefined) {
        // The project's test plan: the platform has no check-only route for it, so a dry run is the planned request.
        const project = (i['projectId'] as string | undefined) ?? opts.projectId;
        if (project === undefined) return fail('invalid_input', NO_PROJECT);
        return write({ method: 'POST', path: path('/v1/projects/:id/test-plan', project), body: i['content'] }, i['dry_run'] as boolean | undefined);
      }
      const req: ApiRequest = { method: 'POST', path: path('/v1/missions/:id/strategy', str(i['missionId'])), body: i['content'] };
      if (i['dry_run'] === true) {
        // The platform's own checks, writing nothing. A platform without the route answers a bare 404 (a mission that is not there says `mission_not_found`), and a read token is refused: the planned request is all there is.
        try {
          const res = await call({ ...req, path: `${req.path}/check` });
          return { dryRun: true, checked: true, findings: asArray(asRecord(res.body)['findings']), request: planned(req) };
        } catch (err) {
          if (!(err instanceof PluneApiError && ((err.status === 404 && err.code !== 'mission_not_found') || (err.status === 403 && err.message === READ_ONLY_REFUSAL)))) throw err;
          return { dryRun: true, checked: false, request: planned(req) };
        }
      }
      return write({ method: 'POST', path: path('/v1/missions/:id/strategy', str(i['missionId'])), body: i['content'] }, i['dry_run'] as boolean | undefined);
    },

    async plune_report_request(i) {
      return write({ method: 'POST', path: path('/v1/missions/:id/report', str(i['missionId'])), body: {} }, i['dry_run'] as boolean | undefined);
    },

    async plune_discover_tools(i) {
      const names = (i['names'] as string[] | undefined) ?? [];
      const unknown = names.filter((n) => !isPluneToolName(n));
      if (unknown.length > 0) return fail('invalid_input', `No such tool: ${unknown.join(', ')}. Call this tool without names to see what there is.`);
      const off = names.filter((n) => disabled.includes(n));
      if (off.length > 0) return fail('tool_disabled', off.map(switchedOffMessage).join(' '));
      const refused = names.filter((n) => scope === 'read' && pluneTool(n).write);
      if (refused.length > 0) return fail('read_only_token', readScopeMessage(`${refused.join(', ')} cannot be switched on`));
      const fixed = opts.fixedToolList === true;
      if (!fixed) for (const n of names as PluneToolName[]) revealed.add(n);
      const words = ((i['query'] as string | undefined) ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const visible = visibleTools();
      const available = PLUNE_TOOLS.filter((t) => !visible.includes(t.name) && !disabled.includes(t.name) && !(scope === 'read' && t.write))
        .filter((t) => words.every((w) => `${t.name} ${t.title} ${t.description}`.toLowerCase().includes(w)))
        .map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          write: t.write,
        }));
      if (!fixed) return { revealed: names, available, visible };
      // A fixed list holds every tool the token is offered from the start (visibleTools), so nothing is left to switch on.
      return { revealed: [], available, visible, note: 'The tool list of this connection is fixed and already holds every tool this token may use: call the one you need by its name.' };
    },

    async plune_cases_update(i) {
      const cases = i['cases'] as { id: string; changes: Record<string, unknown> }[];
      return batch(
        cases.map((c) => ({ method: 'PATCH', path: path('/v1/test-cases/:id', c.id), body: c.changes })),
        i['dry_run'] as boolean | undefined,
        (_b, n) => cases[n]?.id,
      );
    },

    async plune_run_create(i) {
      return write({ method: 'POST', path: '/v1/runs', body: i['run'] }, i['dry_run'] as boolean | undefined);
    },

    async plune_results_write(i) {
      const results = i['results'] as unknown[];
      const req: ApiRequest = {
        method: 'POST',
        path: path('/v1/runs/:id/results', str(i['runId'])),
        body: withoutUndefined({ results, combination: i['combination'], configuration: i['configuration'] }),
      };
      if (i['dry_run'] === true) return { dryRun: true, requested: results.length, applied: 0, requests: [planned(req)] };
      const report = asRecord((await call(req)).body);
      const accepted = asRecord(report['counts'])['accepted'];
      return { dryRun: false, requested: results.length, applied: typeof accepted === 'number' ? accepted : 0, report };
    },

    async plune_endpoint_propose(i) {
      return batch(
        (i['endpoints'] as Record<string, unknown>[]).map((e) => ({ method: 'POST', path: '/v1/review-items/endpoints', body: withoutUndefined(e) })),
        i['dry_run'] as boolean | undefined,
        (b) => asRecord(b)['id'] as string | undefined,
      );
    },

    async plune_checklist_propose(i) {
      const req: ApiRequest = { method: 'POST', path: path('/v1/missions/:id/checklist/rows', str(i['missionId'])), body: { rows: i['rows'] } };
      return orNext(write(req, i['dry_run'] as boolean | undefined), afterRefusedChecklist);
    },

    async plune_improvement_propose(i) {
      const { dry_run, ...body } = i;
      return write({ method: 'POST', path: '/v1/review-items/improvements', body }, dry_run as boolean | undefined);
    },

    async plune_api_request(i) {
      const method = str(i['method']);
      const p = safePath(opts.apiUrl, str(i['path']));
      if (p === undefined) return fail('invalid_input', `path must be a path under /v1 on ${new URL(opts.apiUrl).origin}, e.g. /v1/suites — no host, no dot segments, no query (use query)`);
      const query = i['query'] as Record<string, string> | undefined;
      const req: ApiRequest = withoutUndefined({ method, path: p, query, body: i['body'] }) as ApiRequest;
      if (i['dry_run'] === true) return { dryRun: true, request: planned(req) };
      const confirm = i['confirm'] as string | undefined;
      if (isDeletion(req)) {
        const t = now();
        for (const [k, v] of confirms) if (v.expires <= t) confirms.delete(k);
        if (confirm === undefined && opts.oneRequest === true)
          return fail('agent_cannot_delete', 'Nothing was sent, and it will not be: the platform refuses an agent any deletion. A person deletes in the app.');
        if (confirm === undefined) {
          const value = randomBytes(24).toString('base64url');
          confirms.set(value, { fingerprint: fingerprint(req), expires: t + CONFIRM_TTL_MS });
          return {
            preview: {
              action: 'delete',
              method,
              path: p,
              confirm: value,
              expiresInSeconds: CONFIRM_TTL_MS / 1000,
              note: 'Nothing was sent. Repeat the same call with confirm to send it. The platform refuses an agent any deletion (agent_cannot_delete, bulk_delete_needs_person): a person deletes from the dashboard.',
            },
          };
        }
        const held = confirms.get(confirm);
        confirms.delete(confirm);
        if (held === undefined || held.fingerprint !== fingerprint(req))
          return fail('confirm_invalid', 'confirm is unknown, expired, used, or for another request — repeat the call without it to get a new preview');
      } else if (confirm !== undefined) {
        req.query = { ...query, confirm };
      }
      const res = await call(req);
      // A bulk route answers 200 even when it refused every item. Nothing done is an error here, with each reason in the
      // message, so it never reads as a success; a partial refusal names each refused item beside the answer.
      const refused = refusedLines(res.body);
      if (refused.length > 0 && asArray(asRecord(res.body)['done']).length === 0)
        return fail('all_refused', `Nothing was done: Plune refused every item (${refused.length}).\n${refused.join('\n')}`, { status: res.status, details: res.body });
      return refused.length > 0 ? { status: res.status, body: res.body, refused } : { status: res.status, body: res.body };
    },
  };

  return {
    sessionId,
    scope: () => scope,
    visibleTools,
    async execute(name, input, signal?: AbortSignal) {
      return signals.run(signal, async () => {
        const handler = isPluneToolName(name) ? handlers[name] : undefined;
        if (handler === undefined) return fail('unknown_tool', `No such tool: ${name}.`);
        // Off is not read-only: a dry run is refused too, and before the input is read, so input that does not fit gets the same answer.
        if (disabled.includes(name)) return fail('tool_disabled', switchedOffMessage(name));
        const tool = pluneTool(name as PluneToolName);
        // The confirm value of a preview is not part of the tool's own arguments in every case: the gate's value is
        // taken out before the arguments are read, the tool's own value is left in place for the tool.
        const raw = (input ?? {}) as Record<string, unknown>;
        const given = typeof raw['confirm'] === 'string' ? (raw['confirm'] as string) : undefined;
        const mine = given !== undefined && given.startsWith(PERMISSION_CONFIRM_PREFIX);
        const confirmValue = mine ? given : undefined;
        const rest = mine ? omit(raw, 'confirm') : raw;
        const parsed = tool.input.safeParse(rest);
        if (!parsed.success) return fail('invalid_input', `The input does not fit: ${zodMessage(parsed.error)}`);
        const args = parsed.data as Record<string, unknown>;
        const writes = name === 'plune_api_request' ? rawWrites(str(args['method']), str(args['path'])) : tool.write;
        if (writes && scope === 'read' && args['dry_run'] !== true)
          return fail('read_only_token', readScopeMessage(`${name} is refused before any request`));

        const started = now();
        // The gate. A call that was previewed and comes back with its confirm value is the one the person
        // agreed to; a call that needs a person is answered with a preview and a confirm value, and nothing is sent
        // until the same call comes back with that value; a call that is forbidden is never sent at all.
        const fingerprint = fingerprintOfArgs(name, args);
        const confirmed = confirmValue === undefined ? undefined : asks.get(confirmValue);
        let agreed = false;
        for (const [key, expires] of approved) if (expires <= now()) approved.delete(key);
        if (confirmed !== undefined && confirmed.expires > now() && confirmValue !== undefined) {
          asks.delete(confirmValue);
          if (confirmed.tool !== name || confirmed.fingerprint !== fingerprint)
            return fail('confirm_invalid', 'The confirm value belongs to another call — preview the action again.');
          agreed = true;
        } else if (!approved.delete(fingerprint)) {
          // The person has not agreed to this action yet: the rules decide, and a write without a rule is asked about.
          // A policy that cannot decide is a refusal, not a call that goes through: the gate never lets a call by
          // because it could not read its own rules.
          let decision: PermissionOutcome;
          try {
            decision = decidePermission(name, writes, opts.policy ?? { rules: [], sessionId });
          } catch (err) {
            await record({
              server: opts.serverName ?? 'plune',
              tool: name,
              decision: 'deny',
              status: 'denied',
              durationMs: now() - started,
            });
            return fail(
              'permission_denied',
              `${name} is not allowed: the permission rules could not be read (${err instanceof Error ? err.message : 'unknown error'}).`,
            );
          }
          if (decision.decision === 'deny') {
            await record({
              server: opts.serverName ?? 'plune',
              tool: name,
              decision: 'deny',
              status: 'denied',
              durationMs: now() - started,
            });
            return fail('permission_denied', `${name} is not allowed: ${decision.reason}.`);
          }
          if (decision.decision === 'ask') {
            // The preview is what the person sees, so it is masked and cut. A cut preview is not a preview: the
            // person cannot agree to half of an action, so no confirm value is minted and the reason is named.
            const preview = previewOf(args, opts.policy?.limits ?? PREVIEW_LIMITS);
            await record({
              server: opts.serverName ?? 'plune',
              tool: name,
              decision: 'ask',
              status: 'asked',
              durationMs: now() - started,
            });
            // The answer of the gate is not the output of the tool: the tool's schema cannot carry it, and the
            // protocol asks a server not to answer a call with a structured content that does not fit. So the ask
            // comes back as a tool error, and the error carries the preview and the value to repeat the call with.
            if (preview.truncated)
              return {
                ok: false,
                error: {
                  code: 'needs_confirmation',
                  message:
                    `${name} was not sent: ${preview.reason ?? 'the action is too long to be shown whole'}, so the preview is cut and cannot be confirmed here. A person has to do it.`,
                  details: {
                    tool: name,
                    reason: decision.reason,
                    preview: preview.value,
                    truncated: true,
                  },
                },
              };
            // A server that is gone after one request cannot hold a confirm value for the next one.
            if (opts.oneRequest === true)
              return {
                ok: false,
                error: {
                  code: 'needs_confirmation',
                  message: `${name} was not sent: ${decision.reason} — this connection holds no confirmation, so a person has to do it.`,
                  details: {
                    tool: name,
                    reason: decision.reason,
                    preview: preview.value,
                  },
                },
              };
            const answer = await opts.askPerson?.(`Plune: may the agent run ${name}?\n${plainJson(preview.value)}`, signal);
            if (answer === false) {
              await record({
                server: opts.serverName ?? 'plune',
                tool: name,
                decision: 'deny',
                status: 'denied',
                durationMs: now() - started,
              });
              return fail('permission_denied', `${name} was not sent: the person was asked and did not agree.`);
            }
            if (answer === undefined) {
              const confirm = `${PERMISSION_CONFIRM_PREFIX}${randomBytes(24).toString('base64url')}`;
              asks.set(confirm, {
                tool: name,
                fingerprint,
                expires: now() + CONFIRM_TTL_MS,
              });
              return {
                ok: false,
                error: {
                  code: 'needs_confirmation',
                  message: `${name} was not sent: ${decision.reason}. Repeat the same call with confirm: ${confirm} to do it.`,
                  details: {
                    tool: name,
                    reason: decision.reason,
                    preview: preview.value,
                    confirm,
                    expiresInSeconds: CONFIRM_TTL_MS / 1000,
                  },
                },
              };
            }
            agreed = true;
          }
        }

        try {
          const out = await handler(args);
          const outcome: ToolOutcome =
            'ok' in out && typeof out['ok'] === 'boolean' && ('error' in out || 'data' in out)
              ? (out as ToolOutcome)
              : { ok: true, data: out };
          if (agreed && outcome.ok && holdsPreview(outcome.data)) approved.set(fingerprint, now() + CONFIRM_TTL_MS);
          await record({
            server: opts.serverName ?? 'plune',
            tool: name,
            decision: 'allow',
            status: outcome.ok ? 'allowed' : 'failed',
            durationMs: now() - started,
          });
          return outcome;
        } catch (err) {
          const cancelled = err instanceof PluneCallCancelled;
          await record({
            server: opts.serverName ?? 'plune',
            tool: name,
            decision: 'allow',
            status: cancelled ? 'cancelled' : 'failed',
            durationMs: now() - started,
          });
          return { ok: false, error: errorOf(err, opts.tokenRejectedHint) };
        }
      });
    },
  };
}
