// The executor behind every tool: how a call becomes HTTP against the platform, and what the caller is
// told back. A fake fetch stands in for the platform and answers the way the routes on master do.

import { describe, expect, it } from 'vitest';
import { PLUNE_TOOLS, createPluneToolExecutor, pluneTool, type PluneToolExecutor } from '../index.js';
import { fakeFetch, platformAnswer } from '../../mcp/__tests__/fixtures/platform.js';
import { allowAll } from '../../mcp/__tests__/fixtures/policy.js';

interface Seen {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}

type Responder = (req: Seen) => { status: number; body?: unknown } | undefined;

function fakePlatform(responder: Responder = () => undefined) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const req: Seen = {
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    seen.push(req);
    const answer = responder(req) ?? { status: 200, body: {} };
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { seen, fetchImpl };
}

function executor(responder?: Responder, extra: { scope?: 'read' | 'write'; disabledTools?: readonly string[] } = {}) {
  const platform = fakePlatform(responder);
  const exec = createPluneToolExecutor({
    token: 'plt_test',
    apiUrl: 'https://api.test',
    projectId: 'proj-1',
    fetchImpl: platform.fetchImpl,
    policy: allowAll,
    ...extra,
  });
  return { ...platform, exec };
}

async function ok(exec: PluneToolExecutor, name: string, input: unknown) {
  const out = await exec.execute(name, input);
  if (!out.ok) throw new Error(`${name} failed: ${out.error.code} ${out.error.message}`);
  // What the executor hands back is what the contract promises.
  pluneTool(name).output.parse(out.data);
  return out.data;
}

const MISSION = {
  id: 'm1',
  projectId: 'proj-1',
  name: 'Checkout',
  summary: '',
  url: null,
  state: 'draft',
  documentation: 'unknown',
  createdBy: 'u1',
  createdAt: '2026-11-07T00:00:00Z',
  updatedAt: '2026-11-07T00:00:00Z',
  sources: [],
};

describe('every request', () => {
  it('carries the token, the project and ONE X-Plune-Session per executor', async () => {
    const { exec, seen } = executor((r) => (r.url.pathname === '/v1/missions/m1' ? { status: 200, body: MISSION } : undefined));
    await ok(exec, 'plune_mission_get', { missionId: 'm1' });
    await ok(exec, 'plune_mission_get', { missionId: 'm1' });
    expect(seen).toHaveLength(2);
    for (const r of seen) {
      expect(r.headers['authorization']).toBe('Bearer plt_test');
      expect(r.headers['x-plune-project']).toBe('proj-1');
      expect(r.headers['x-plune-session']).toBe(exec.sessionId);
    }
    expect(exec.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(exec.sessionId.length).toBeLessThanOrEqual(128);
  });

  it('gives two executors two sessions', () => {
    expect(executor().exec.sessionId).not.toBe(executor().exec.sessionId);
  });
});

describe('a token with only the read scope', () => {
  it('is refused every write tool before any request when the scope is known', async () => {
    const { exec, seen } = executor(undefined, { scope: 'read' });
    const out = await exec.execute('plune_mission_create', { name: 'Checkout' });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.code).toBe('read_only_token');
    expect(out.error.message).toMatch(/read scope/);
    expect(seen).toHaveLength(0);
  });

  it('still reads', async () => {
    const { exec } = executor((r) => (r.url.pathname === '/v1/missions/m1' ? { status: 200, body: MISSION } : undefined), { scope: 'read' });
    await ok(exec, 'plune_mission_get', { missionId: 'm1' });
  });

  it('surfaces the server 403 clearly, then refuses further writes without asking again', async () => {
    const { exec, seen } = executor((r) => (r.method !== 'GET' ? { status: 403, body: { error: 'read-only token' } } : undefined));
    const first = await exec.execute('plune_question_ask', { template: 'plain', text: 'Is there a staging host?' });
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.error.status).toBe(403);
    expect(first.error.code).toBe('read_only_token');
    expect(first.error.message).toMatch(/read scope/);
    expect(exec.scope()).toBe('read');
    const second = await exec.execute('plune_mission_create', { name: 'Checkout' });
    expect(second.ok).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it('cannot write through the escape hatch either', async () => {
    const { exec, seen } = executor(undefined, { scope: 'read' });
    const out = await exec.execute('plune_api_request', { method: 'POST', path: '/v1/suites', body: { name: 'x' } });
    expect(out.ok).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it('hides the write tools from discovery', async () => {
    const { exec } = executor(undefined, { scope: 'read' });
    const data = await ok(exec, 'plune_discover_tools', {});
    const names = (data['available'] as { name: string }[]).map((t) => t.name);
    expect(names).not.toContain('plune_cases_update');
    expect(exec.visibleTools()).not.toContain('plune_mission_create');
    expect(exec.visibleTools()).toContain('plune_mission_get');
  });
});

describe('dry_run', () => {
  it('describes the request and sends nothing', async () => {
    const { exec, seen } = executor();
    const data = await ok(exec, 'plune_mission_create', { name: 'Checkout', dry_run: true });
    expect(seen).toHaveLength(0);
    expect(data).toMatchObject({ dryRun: true, request: { method: 'POST', path: '/v1/missions', body: { name: 'Checkout' } } });
  });

  it('sends nothing for a batch either, and counts what it would send', async () => {
    const { exec, seen } = executor();
    const data = await ok(exec, 'plune_cases_update', { cases: [{ id: 'a', changes: { title: 'A' } }, { id: 'b', changes: { title: 'B' } }], dry_run: true });
    expect(seen).toHaveLength(0);
    expect(data).toMatchObject({ dryRun: true, requested: 2, applied: 0 });
  });
});

describe('mission tools', () => {
  it('creates, reads and updates a mission', async () => {
    const { exec, seen } = executor((r) => ({ status: r.method === 'POST' ? 201 : 200, body: MISSION }));
    expect(await ok(exec, 'plune_mission_create', { name: 'Checkout', url: 'https://shop.example' })).toMatchObject({ dryRun: false, result: { id: 'm1' } });
    await ok(exec, 'plune_mission_update', { missionId: 'm1', state: 'active' });
    expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['POST /v1/missions', 'PATCH /v1/missions/m1']);
    expect(seen[1]?.body).toEqual({ state: 'active' });
  });

  it('adds a link source and a file source through their two routes', async () => {
    const { exec, seen } = executor(() => ({ status: 201, body: { id: 's1', kind: 'url', ref: 'https://docs.example', title: null, version: null, addedBy: 'u1', createdAt: 'now' } }));
    await ok(exec, 'plune_source_add', { missionId: 'm1', kind: 'url', ref: 'https://docs.example' });
    await ok(exec, 'plune_source_add', { missionId: 'm1', kind: 'file', name: 'README.md', text: '# Shop' });
    expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['POST /v1/missions/m1/sources', 'POST /v1/missions/m1/files']);
    expect(seen[1]?.body).toEqual({ name: 'README.md', text: '# Shop' });
  });

  it('asks a question and lists only questions, narrowed to a mission', async () => {
    const q = (id: string, missionId: string) => ({ id, kind: 'question', state: 'pending', question: { template: 'plain', text: 'Why?', missionId } });
    const { exec, seen } = executor((r) =>
      r.method === 'POST' ? { status: 201, body: q('q1', 'm1') } : { status: 200, body: { items: [q('q1', 'm1'), q('q2', 'm2')], nextCursor: null } },
    );
    await ok(exec, 'plune_question_ask', { template: 'plain', text: 'Why?', missionId: 'm1' });
    const listed = await ok(exec, 'plune_question_list', { missionId: 'm1' });
    expect(seen[0]?.url.pathname).toBe('/v1/review-items/questions');
    expect(seen[1]?.url.searchParams.get('kind')).toBe('question');
    expect((listed['questions'] as { id: string }[]).map((x) => x.id)).toEqual(['q1']);
  });

  const CONSENT = {
    template: 'consent',
    action: 'Pay for one order',
    host: 'https://shop.example.com',
    requests: ['POST /orders'],
    data: 'the test card from the documentation of the payment provider',
    effect: 'One paid order appears on the stand',
  };

  it('asks to allow one action, and says who a question is for, in the body the platform takes', async () => {
    const { exec, seen } = executor(() => ({ status: 201, body: { id: 'q1', state: 'pending' } }));
    const consent = { ...CONSENT, uses: 2, expiresInHours: 8, addressee: { label: 'tester', userId: 'u1' } };
    await ok(exec, 'plune_question_ask', consent);
    await ok(exec, 'plune_question_ask', { template: 'plain', text: 'Which flow?', addressee: { label: 'product-owner' } });
    await ok(exec, 'plune_question_ask', { ...CONSENT, data: '' });
    expect(seen.map((r) => r.body)).toEqual([consent, { template: 'plain', text: 'Which flow?', addressee: { label: 'product-owner' } }, { ...CONSENT, data: '' }]);
  });

  it.each([
    ['a text beside it', { text: 'May I?' }, 'text'],
    ['options', { options: ['yes'] }, 'options'],
    ['no host', { host: undefined }, 'host'],
    ['no data, which is said even when there is none', { data: undefined }, 'data'],
    ['no requests', { requests: [] }, 'requests'],
    ['eleven requests', { requests: Array.from({ length: 11 }, (_, i) => `POST /orders/${i}`) }, 'requests'],
    ['the same request twice', { requests: ['POST /orders', 'POST /orders'] }, 'requests'],
    ['twenty-one uses', { uses: 21 }, 'uses'],
    ['a week and an hour', { expiresInHours: 169 }, 'expiresInHours'],
    ['an action of 501 characters', { action: 'x'.repeat(501) }, 'action'],
    ['an addressee outside the list', { addressee: { label: 'manager' } }, 'addressee'],
  ])('refuses a consent question with %s before any request, naming the field', async (_name, over, field) => {
    const { exec, seen } = executor();
    const out = await exec.execute('plune_question_ask', { ...CONSENT, ...over });
    expect(out).toMatchObject({ ok: false, error: { code: 'invalid_input', message: expect.stringContaining(field) } });
    expect(seen).toEqual([]);
  });

  it('refuses the fields of a consent question on another template, and a plain question without a text', async () => {
    const { exec, seen } = executor();
    expect(await exec.execute('plune_question_ask', { template: 'plain', text: 'Why?', host: 'https://shop.example.com' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('host') } });
    expect(await exec.execute('plune_question_ask', { template: 'plain' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('text') } });
    expect(seen).toEqual([]);
  });

  it.each([
    [400, { error: 'validation failed — host: must be an origin such as https://shop.example.com, with no path and no wildcard' }],
    [400, { error: 'the addressee must be a member of the project who may answer a question' }],
    [400, { error: '`data` looks like a secret or a card number - name the test data in words', code: 'secret_in_permit' }],
    [409, { error: 'this question was asked in the last 30 days: q1 waits for an answer - read it instead of asking again', code: 'question_repeated' }],
  ])('passes on the platform refusal of a consent question in its own words (%i %j)', async (status, body) => {
    const { exec } = executor(() => ({ status, body }));
    const out = await exec.execute('plune_question_ask', { ...CONSENT, addressee: { label: 'tester', userId: 'u9' } });
    expect(out).toMatchObject({ ok: false, error: { status, message: expect.stringContaining(body.error) } });
    expect(JSON.stringify(out)).not.toContain('older');
  });

  const CHANGE = {
    template: 'requirement',
    text: 'The checkout keeps a cart for 14 days, and the requirement says 7. Is 14 right?',
    proposal: { kind: 'update', requirementId: 'REQ-214', text: 'A cart is kept for 14 days after the last change.' },
  };
  const CREATE = { kind: 'create', title: 'An order has at most 50 items', text: 'An order over 50 items is refused.', type: 'user_story' };

  it('proposes a change of a requirement as a question, in the body the platform takes, and writes nothing else', async () => {
    const { exec, seen } = executor(() => ({ status: 201, body: { id: 'q1', state: 'pending' } }));
    const asked = [
      { ...CHANGE, missionId: 'm1', addressee: { label: 'product-owner' } },
      { ...CHANGE, proposal: CREATE },
      { ...CHANGE, proposal: { kind: 'none' } },
      // 16 384 bytes, the most the platform takes, in two-byte letters.
      { ...CHANGE, proposal: { ...CHANGE.proposal, text: 'є'.repeat(8_192) } },
    ];
    for (const input of asked) await ok(exec, 'plune_question_ask', input);
    expect(seen.map((r) => [r.method, r.url.pathname])).toEqual(asked.map(() => ['POST', '/v1/review-items/questions']));
    expect(seen.map((r) => r.body)).toEqual(asked);
  });

  it.each([
    ['no proposal', { proposal: undefined }, 'proposal'],
    ['no text', { text: undefined }, 'text'],
    ['options', { options: ['yes'] }, 'options'],
    ['a kind outside the list', { proposal: { kind: 'delete', requirementId: 'REQ-214' } }, 'proposal.kind'],
    ['an update of no requirement', { proposal: { kind: 'update', text: 'New words' } }, 'proposal.requirementId'],
    ['an update with a title', { proposal: { ...CHANGE.proposal, title: 'New' } }, 'title'],
    ['an update with blank words', { proposal: { ...CHANGE.proposal, text: ' \n' } }, 'proposal.text'],
    ['words over 16 384 bytes', { proposal: { ...CHANGE.proposal, text: 'є'.repeat(8_193) } }, 'proposal.text'],
    ['a new one without a type', { proposal: { ...CREATE, type: undefined } }, 'proposal.type'],
    ['a new one with a title of 201 characters', { proposal: { ...CREATE, title: 'x'.repeat(201) } }, 'proposal.title'],
    ['a new one with an id', { proposal: { ...CREATE, requirementId: 'REQ-1' } }, 'requirementId'],
    ['words where nothing is proposed', { proposal: { kind: 'none', text: 'New words' } }, 'text'],
  ])('refuses a requirement question with %s before any request, naming the field', async (_name, over, field) => {
    const { exec, seen } = executor();
    const out = await exec.execute('plune_question_ask', { ...CHANGE, ...over });
    expect(out).toMatchObject({ ok: false, error: { code: 'invalid_input', message: expect.stringContaining(field) } });
    expect(seen).toEqual([]);
  });

  it('refuses a proposal on another template', async () => {
    const { exec, seen } = executor();
    const out = await exec.execute('plune_question_ask', { template: 'plain', text: 'Why?', proposal: CHANGE.proposal });
    expect(out).toMatchObject({ ok: false, error: { message: expect.stringContaining('proposal: not a field of the plain template') } });
    expect(seen).toEqual([]);
  });

  it.each([
    [404, { error: "requirement 'REQ-214' not found" }, 'kind create'],
    [409, { error: 'requirement REQ-214 is archived: restore it before asking to change it', code: 'requirement_archived' }, 'Ask a person to restore it'],
    [409, { error: 'requirement REQ-214 says this already', code: 'nothing_to_change' }, 'Do not ask again'],
  ])('a refused change says why and what to do next (%i %j)', async (status, body, next) => {
    const { exec } = executor(() => ({ status, body }));
    const out = await exec.execute('plune_question_ask', CHANGE);
    expect(out).toMatchObject({ ok: false, error: { status, message: expect.stringContaining(body.error), details: body } });
    expect(out).toMatchObject({ ok: false, error: { message: expect.stringContaining(next) } });
    expect(JSON.stringify(out)).not.toContain('older');
  });

  it.each([
    [CONSENT, "validation failed — template: Invalid discriminator value. Expected 'plain' | 'access' | 'failure'", 'older than the consent question'],
    [CHANGE, 'validation failed — template: Invalid input', 'older than the requirement question'],
    [{ template: 'plain', text: 'Why?', addressee: { label: 'tester' } }, 'validation failed — (root): Unrecognized key: "addressee"', 'older than the addressee'],
  ])('says it when the platform is older than the question (%#)', async (input, error, older) => {
    const { exec } = executor(() => ({ status: 400, body: { error } }));
    const out = await exec.execute('plune_question_ask', input);
    expect(out).toMatchObject({ ok: false, error: { status: 400, message: expect.stringContaining(`This Plune is ${older}`) } });
  });

  it('an unknown mission is not taken for an unknown requirement', async () => {
    const { exec } = executor(() => ({ status: 404, body: { error: 'mission not found' } }));
    const out = await exec.execute('plune_question_ask', { ...CHANGE, missionId: 'm9' });
    expect(out).toMatchObject({ ok: false, error: { status: 404, message: expect.stringMatching(/mission not found$/) } });
  });

  it('reads what a person decided on a proposed change, and the wording of their own from the entry', async () => {
    const answered = (id: string, answer: Record<string, unknown>) => ({ id, kind: 'question', state: 'approved', question: { template: 'requirement', text: 'Is 14 right?', proposal: { kind: 'update', requirementId: 'r1', textGiven: true } }, answer: { by: 'u1', at: '2026-01-10T10:00:00.000Z', textGiven: false, ...answer } });
    const items = [answered('q1', { decision: 'accept', editedGiven: true, outcome: { requirementId: 'r1' } }), answered('q2', { decision: 'reject' })];
    const whole = { ...items[0], answer: { decision: 'accept', edited: { text: 'A cart is kept for 10 days.' }, outcome: { requirementId: 'r1' } } };
    const { exec } = executor((r) => ({ status: 200, body: r.url.pathname === '/v1/review-items/q1' ? whole : { items, nextCursor: null } }));
    expect((await ok(exec, 'plune_question_list', { state: 'approved' }))['questions']).toEqual(items);
    expect((await ok(exec, 'plune_review_list', {}))['items']).toEqual(items);
    expect((await ok(exec, 'plune_get', { kind: 'review-item', id: 'q1' }))['item']).toEqual(whole);
  });

  it('narrows the queue to the proposed improvements', async () => {
    const { exec, seen } = executor(() => ({ status: 200, body: { items: [], nextCursor: null } }));
    await ok(exec, 'plune_review_list', { kinds: ['improvement'] });
    expect(seen[0]?.url.searchParams.get('kind')).toBe('improvement');
  });

  const ROWS = [
    { section: 'api', text: 'Where is the description of the payment API?', addressee: 'developer', unblocks: 'API checks of the payment step' },
    { section: 'ui', text: 'Which payment methods does the checkout show?', answer: { kind: 'source', id: 's1', note: 'Card and cash on delivery' } },
    { section: 'data-and-roles', text: 'May the tests place orders?', answer: { kind: 'rule', id: 'mr1' } },
    { section: 'unseen', text: 'Is a failed delivery retried?', answer: { kind: 'assumption', note: 'Once, the next day' } },
  ];
  const NO_ROUTE = { status: 404, body: '404 Not Found' };

  it('reads the interview checklist of a mission by the id of the mission, and proposes rows for it', async () => {
    const checklist = { missionId: 'm1', enabled: true, maxRows: 20, sections: [], rows: [{ id: 'row1', state: 'unknown' }] };
    const made = { rows: [{ id: 'row2', state: 'unknown' }], skipped: [{ index: 1, reason: 'dropped' }] };
    const { exec, seen } = executor((r) => (r.method === 'GET' ? { status: 200, body: checklist } : { status: 201, body: made }));
    expect(await ok(exec, 'plune_get', { kind: 'mission-checklist', id: 'm1' })).toEqual({ kind: 'mission-checklist', item: checklist });
    expect(await ok(exec, 'plune_checklist_propose', { missionId: 'm1', rows: ROWS, dry_run: true })).toMatchObject({ dryRun: true, request: { body: { rows: ROWS } } });
    expect((await ok(exec, 'plune_checklist_propose', { missionId: 'm1', rows: ROWS }))['result']).toEqual(made);
    expect(seen.map((r) => [r.method, r.url.pathname, r.body])).toEqual([
      ['GET', '/v1/missions/m1/checklist', undefined],
      ['POST', '/v1/missions/m1/checklist/rows', { rows: ROWS }],
    ]);
  });

  it.each([
    ['no rows', []],
    ['twenty-one rows', Array.from({ length: 21 }, (_, i) => ({ section: 'ui', text: `Question ${i}` }))],
    ['a section outside the list', [{ section: 'payments', text: 'Why?' }]],
    ['a blank question', [{ section: 'ui', text: ' ' }]],
    ['a question of 1001 characters', [{ section: 'ui', text: 'x'.repeat(1_001) }]],
    ['a state of its own', [{ section: 'ui', text: 'Why?', state: 'answered' }]],
    ['an assumption without words', [{ section: 'ui', text: 'Why?', answer: { kind: 'assumption' } }]],
    ['a source without an id', [{ section: 'ui', text: 'Why?', answer: { kind: 'source', note: 'README' } }]],
    ['a question as the answer', [{ section: 'ui', text: 'Why?', answer: { kind: 'question', id: 'q1' } }]],
  ])('refuses a checklist with %s before any request', async (_name, rows) => {
    const { exec, seen } = executor();
    expect(await exec.execute('plune_checklist_propose', { missionId: 'm1', rows })).toMatchObject({ ok: false, error: { code: 'invalid_input', message: expect.stringContaining('rows') } });
    expect(seen).toEqual([]);
  });

  it.each([
    [409, { error: 'the mission has no interview checklist: a person turns it on first', code: 'checklist_off' }, 'plune_question_ask'],
    [409, { error: 'a checklist holds at most 20 rows, and there is room for 2: nothing was added', code: 'checklist_full', room: 2 }, 'the rows that matter most'],
    [409, { error: 'another row of this checklist asks the same', code: 'row_repeated' }, 'Do not propose it again'],
    [409, { error: 'the mission is done: reopen it (state active) before changing its checklist', code: 'mission_done' }, 'Ask the person'],
    [400, { error: 'a source named as an answer is not a source of this mission', code: 'answer_unknown' }, 'plune_mission_get'],
  ])('a refused checklist says why and what to do next (%i %j)', async (status, body, next) => {
    const { exec } = executor(() => ({ status, body }));
    const out = await exec.execute('plune_checklist_propose', { missionId: 'm1', rows: ROWS });
    expect(out).toMatchObject({ ok: false, error: { status, code: body.code, message: expect.stringContaining(body.error), details: body } });
    expect(out).toMatchObject({ ok: false, error: { message: expect.stringContaining(next) } });
    expect(JSON.stringify(out)).not.toContain('older');
  });

  it.each([
    ['plune_get', { kind: 'mission-checklist', id: 'm9' }],
    ['plune_checklist_propose', { missionId: 'm9', rows: ROWS }],
  ])('%s tells a platform without checklists from an unknown mission', async (tool, input) => {
    const old = await executor(() => NO_ROUTE).exec.execute(tool, input);
    expect(old).toMatchObject({ ok: false, error: { status: 404, message: expect.stringMatching(/older than this tool.*API\. Ask what is open with plune_question_ask/) } });
    const unknown = await executor(() => ({ status: 404, body: { error: "mission 'm9' not found" } })).exec.execute(tool, input);
    expect(unknown).toMatchObject({ ok: false, error: { status: 404, message: expect.stringMatching(/mission 'm9' not found$/) } });
  });

  it('another object on a route the platform does not have is not sent to the questions', async () => {
    const out = await executor(() => NO_ROUTE).exec.execute('plune_get', { kind: 'run', id: 'r1' });
    expect(JSON.stringify(out)).not.toContain('plune_question_ask');
  });

  const IMPROVEMENT = {
    title: 'Filter the catalog in place',
    current: 'A filter opens a page of its own.',
    proposal: 'Show the filters beside the list.',
    evidence: '7 clicks and 40 s to one filtered list',
    place: 'Catalog / Filters',
    runId: 'r1',
  };

  it('proposes an improvement seen in a run, and only with the run', async () => {
    const { exec, seen } = executor(() => ({ status: 201, body: { id: 'i1', state: 'pending' } }));
    expect((await ok(exec, 'plune_improvement_propose', IMPROVEMENT))['result']).toMatchObject({ id: 'i1' });
    expect(seen.map((r) => [r.method, r.url.pathname, r.body])).toEqual([['POST', '/v1/review-items/improvements', IMPROVEMENT]]);
    expect(await ok(exec, 'plune_improvement_propose', { ...IMPROVEMENT, dry_run: true })).toMatchObject({ dryRun: true, request: { body: IMPROVEMENT } });
    for (const over of [{ runId: undefined }, { evidence: ' ' }, { title: 'x'.repeat(201) }, { proposal: 'x'.repeat(2_001) }])
      expect(await exec.execute('plune_improvement_propose', { ...IMPROVEMENT, ...over })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(seen).toHaveLength(1);
  });

  it('an unknown run and a platform without improvements are told apart', async () => {
    const unknown = executor(() => ({ status: 404, body: { error: "run 'r1' not found" } }));
    const a = await unknown.exec.execute('plune_improvement_propose', IMPROVEMENT);
    expect(a).toMatchObject({ ok: false, error: { status: 404, message: expect.stringContaining("run 'r1' not found") } });
    expect(JSON.stringify(a)).not.toContain('older');
    const old = executor(() => ({ status: 404, body: '404 Not Found' }));
    expect(await old.exec.execute('plune_improvement_propose', IMPROVEMENT)).toMatchObject({ ok: false, error: { status: 404, message: expect.stringContaining('older than this tool') } });
  });

  it('reads the answers after a moment, also from a platform that does not know the filter', async () => {
    const q = (id: string, state: string, updatedAt: string) => ({ id, kind: 'question', state, updatedAt, question: { template: 'plain', text: 'Why?' } });
    const { exec, seen } = executor(() => ({
      status: 200,
      body: {
        items: [
          q('answered', 'approved', '2026-01-10T10:00:01.000Z'),
          q('rejected', 'rejected', '2026-01-10T11:00:00.000Z'),
          q('at-that-moment', 'approved', '2026-01-10T10:00:00.000Z'),
          q('waiting', 'pending', '2026-01-10T11:00:00.000Z'),
        ],
        nextCursor: 'more',
      },
    }));
    const listed = await ok(exec, 'plune_question_list', { answeredSince: '2026-01-10T12:00:00+02:00' });
    expect(seen[0]?.url.searchParams.get('answeredSince')).toBe('2026-01-10T12:00:00+02:00');
    expect((listed['questions'] as { id: string }[]).map((x) => x.id)).toEqual(['answered', 'rejected']);
    expect(listed['nextCursor']).toBe('more');
    expect(await exec.execute('plune_question_list', { answeredSince: 'yesterday' })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    await ok(exec, 'plune_question_list', {});
    expect(seen[1]?.url.searchParams.has('answeredSince')).toBe(false);
  });

  it('proposes a strategy and requests a report', async () => {
    const { exec, seen } = executor(() => ({ status: 201, body: { id: 'r1', kind: 'strategy', state: 'pending' } }));
    const item = (text: string) => ({ text, assumption: true as const });
    await ok(exec, 'plune_strategy_propose', {
      missionId: 'm1',
      content: {
        objectives: [item('Checkout works')],
        scope: { in: [item('Cart')], out: [item('Admin')] },
        approach: [item('Risk-based')],
        profile: { levels: ['system'], characteristics: ['security'], techniques: ['boundary-value'], split: { api: 50, ui: 30, manual: 20 }, notes: [item('Web shop')] },
        risks: [{ ...item('Payment fails'), likelihood: 'medium', impact: 'high' }],
        entryCriteria: [item('Staging is up')],
        exitCriteria: [item('No open high risk')],
      },
    });
    await ok(exec, 'plune_report_request', { missionId: 'm1' });
    expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['POST /v1/missions/m1/strategy', 'POST /v1/missions/m1/report']);
    expect(seen[1]?.body).toEqual({});
  });

  it("without a mission it proposes the project's test plan, product map included, and hands back who may approve it", async () => {
    const approval = { session: true, roles: ['owner', 'manager', 'member'], authorMayApprove: true, approvalsRequired: 0, path: '/projects/proj-1/review/r2', url: null, text: 'Who may approve it.' };
    const { exec, seen } = executor(() => ({ status: 201, body: { id: 'r2', kind: 'strategy', state: 'pending', approval } }));
    const item = (text: string) => ({ text, assumption: true as const });
    const content = {
      objectives: [item('Checkout works')],
      scope: { in: [item('Cart')], out: [item('Admin')] },
      productMap: [{ ...item('The cart screen'), kind: 'screen', roles: [{ name: 'Buyer', account: 'buyer@example.com' }], risk: 'high' }],
      approach: [item('Risk-based')],
      profile: { levels: ['system'], characteristics: ['security'], techniques: ['boundary-value'], split: { api: 50, ui: 30, manual: 20 }, notes: [item('Web shop')] },
      risks: [{ ...item('Payment fails'), likelihood: 'medium', impact: 'high' }],
      entryCriteria: [item('Staging is up')],
      exitCriteria: [item('No open high risk')],
    };
    const data = await ok(exec, 'plune_strategy_propose', { content });
    expect((data['result'] as Record<string, unknown>)['approval']).toEqual(approval);
    await ok(exec, 'plune_strategy_propose', { projectId: 'proj-2', content });
    expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['POST /v1/projects/proj-1/test-plan', 'POST /v1/projects/proj-2/test-plan']);
    expect(seen[0]?.body).toEqual(content);
    // A dry run has no check-only route for the project's plan: the planned request, nothing sent.
    expect(await ok(exec, 'plune_strategy_propose', { content, dry_run: true })).toMatchObject({ dryRun: true, request: { method: 'POST', path: '/v1/projects/proj-1/test-plan' } });
    expect(seen).toHaveLength(2);
    // A role named twice in one area is refused before sending.
    const twice = await exec.execute('plune_strategy_propose', { content: { ...content, productMap: [{ ...content.productMap[0], roles: [{ name: 'Buyer' }, { name: 'buyer' }] }] } });
    expect(twice.ok).toBe(false);
  });

  it('refuses a strategy split that does not add up to 100 before sending', async () => {
    const out = await executor().exec.execute('plune_strategy_propose', { missionId: 'm1', content: { split: 1 } });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.code).toBe('invalid_input');
  });
});

describe('a strategy that does not pass its checks', () => {
  const twoBases = { text: 'Checkout works', assumption: true as const, waitingOn: 'q1' };
  const content = {
    objectives: [twoBases],
    scope: { in: [{ text: 'Cart', assumption: true as const }], out: [{ text: 'Admin', assumption: true as const }] },
    approach: [{ text: 'Risk-based', assumption: true as const }],
    profile: { levels: ['system'], characteristics: ['security'], techniques: ['boundary-value'], split: { api: 50, ui: 30, manual: 20 }, notes: [{ text: 'Web shop', assumption: true as const }] },
    risks: [{ text: 'Payment fails', assumption: true as const, likelihood: 'medium', impact: 'high' }],
    entryCriteria: [{ text: 'Staging is up', assumption: true as const }],
    exitCriteria: [{ text: 'No open high risk', assumption: true as const }],
  };
  const finding = { rule: 'one-basis', path: 'objectives[0]', message: 'has two bases: assumption and waitingOn' };
  const lint = { error: 'the strategy does not pass its checks', code: 'strategy_lint', findings: [finding] };
  const platform: Responder = (r) => (r.url.pathname.endsWith('/strategy') || r.url.pathname.endsWith('/strategy/check') ? { status: 400, body: lint } : undefined);

  it('the refusal names each finding in its message and keeps them in details', async () => {
    const { exec } = executor(platform);
    const out = await exec.execute('plune_strategy_propose', { missionId: 'm1', content });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.code).toBe('strategy_lint');
    expect(out.error.message).toContain('one-basis');
    expect(out.error.message).toContain('objectives[0]');
    expect(out.error.message).toContain('has two bases');
    expect((out.error.details as { findings: unknown[] }).findings).toEqual([finding]);
  });

  it('any tool keeps the structured details of its 4xx answer in the message', async () => {
    const { exec } = executor(() => ({ status: 400, body: { error: 'nope', code: 'bad', details: ['first problem', { path: 'a.b', message: 'second' }] } }));
    const out = await exec.execute('plune_mission_create', { name: 'x', summary: 'y' });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error.message).toContain('first problem');
      expect(out.error.message).toContain('a.b');
    }
  });

  it('a dry run asks the platform to check and returns the same finding, writing nothing', async () => {
    const { exec, seen } = executor(platform);
    const out = await exec.execute('plune_strategy_propose', { missionId: 'm1', content, dry_run: true });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.message).toContain('one-basis');
    expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['POST /v1/missions/m1/strategy/check']);
  });

  it('a dry run that passes says it was checked', async () => {
    const { exec, seen } = executor((r) => (r.url.pathname.endsWith('/check') ? { status: 200, body: { findings: [] } } : undefined));
    const data = await ok(exec, 'plune_strategy_propose', { missionId: 'm1', content, dry_run: true });
    expect(data).toMatchObject({ dryRun: true, checked: true, findings: [] });
    expect(seen).toHaveLength(1);
  });

  it('a dry run against a platform without the check falls back to the planned request', async () => {
    // An old platform has no such route: its answer is the bare 404 of an unknown path, with no code.
    const { exec } = executor((r) => (r.url.pathname.endsWith('/check') ? { status: 404 } : undefined));
    const data = await ok(exec, 'plune_strategy_propose', { missionId: 'm1', content, dry_run: true });
    expect(data).toMatchObject({ dryRun: true, checked: false });
    expect(data['request']).toMatchObject({ method: 'POST', path: '/v1/missions/m1/strategy' });
  });

  it('a mission that is not there is the answer, not a reason to fall back', async () => {
    const { exec } = executor((r) => (r.url.pathname.endsWith('/check') ? { status: 404, body: { error: "mission 'm1' not found", code: 'mission_not_found' } } : undefined));
    const out = await exec.execute('plune_strategy_propose', { missionId: 'm1', content, dry_run: true });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ status: 404, code: 'mission_not_found' });
  });

  it('a 403 that is not the read-only refusal is the answer, not a reason to fall back', async () => {
    const { exec } = executor((r) => (r.url.pathname.endsWith('/check') ? { status: 403, body: { error: 'session_required', code: 'session_required' } } : undefined));
    const out = await exec.execute('plune_strategy_propose', { missionId: 'm1', content, dry_run: true });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ status: 403, code: 'session_required' });
  });
});

describe('plune_cases_search', () => {
  // The stub platform answers a search with no limit with every matching case (48 recorded cases of the demo project).
  const stub = () => {
    const platform = fakeFetch(platformAnswer);
    return { ...platform, exec: createPluneToolExecutor({ token: 'plt_test', apiUrl: 'https://api.test', projectId: 'proj-1', fetchImpl: platform.fetchImpl, policy: allowAll }) };
  };

  it('asks for a page of 20 when no limit is given, so one answer stays small and the next page is a cursor away', async () => {
    const { exec, calls } = stub();
    const data = (await ok(exec, 'plune_cases_search', {})) as { testCases: unknown[]; matching: number; nextCursor: string | null };
    expect(calls[0]!.url.searchParams.get('limit')).toBe('20');
    expect(data.testCases).toHaveLength(20);
    expect(data.matching).toBe(48);
    expect(data.nextCursor).not.toBeNull();
    // Estimated tokens (characters / 4, as the budget counts): 7.7k for the whole project, ~3.2k for a page of 20.
    expect(Math.ceil(JSON.stringify(data).length / 4)).toBeLessThan(3600);
  });

  it('still sends the limit the caller gave', async () => {
    const { exec, calls } = stub();
    const data = (await ok(exec, 'plune_cases_search', { limit: 100 })) as { testCases: unknown[] };
    expect(calls[0]!.url.searchParams.get('limit')).toBe('100');
    expect(data.testCases).toHaveLength(48);
  });
});

describe('executors that live for one request', () => {
  it('CLI · mcp tools · two executors of one session give two run ids', async () => {
    const one = { title: 'Cart keeps items', steps: ['Add an item', 'Reload'], expected: 'The item is still there' };
    const ids: string[] = [];
    for (let n = 0; n < 2; n++) {
      const platform = fakePlatform(() => ({ status: 201, body: { runId: 'run-x', linked: 0, proposed: 1, skipped: 0 } }));
      const exec = createPluneToolExecutor({ token: 'plt_test', apiUrl: 'https://api.test', projectId: 'proj-1', fetchImpl: platform.fetchImpl, sessionId: 'same-session', policy: allowAll });
      await exec.execute('plune_case_propose', { target: 'https://shop.example', cases: [one] });
      ids.push((platform.seen[0]?.body as { run: { runId: string } }).run.runId);
    }
    expect(ids[0]).toContain('same-session');
    expect(ids[1]).not.toBe(ids[0]);
  });

  it('CLI · mcp tools · the stdio executor still previews a deletion with a confirm', async () => {
    const { exec, seen } = executor();
    const r = await exec.execute('plune_api_request', { method: 'DELETE', path: '/v1/test-cases/tc-1' });
    expect(JSON.stringify(r)).toContain('"confirm"');
    expect(seen).toHaveLength(0);
  });
});

describe('plune_case_propose', () => {
  const one ={ title: 'Cart keeps items', steps: ['Add an item', 'Reload'], expected: 'The item is still there' };

  it('queues up to 100 proposals through the ingest, a fresh run id each call, and says how many were proposed', async () => {
    const { exec, seen } = executor((r) => ({ status: 201, body: { runId: 'run-x', linked: 0, proposed: (r.body as { cases: unknown[] }).cases.length, skipped: 0 } }));
    const data = await ok(exec, 'plune_case_propose', { target: 'https://shop.example', cases: [one, one] });
    await ok(exec, 'plune_case_propose', { target: 'https://shop.example', cases: [one] });
    expect(seen[0]?.url.pathname).toBe('/v1/ingest/cairn');
    const body = seen[0]?.body as { schemaVersion: number; run: { runId: string; mode: string; target: string }; cases: { stableId: string; execution: string }[] };
    expect(body.schemaVersion).toBe(1);
    expect(body.run).toMatchObject({ mode: 'design', target: 'https://shop.example' });
    expect(body.run.runId).toContain(exec.sessionId);
    expect((seen[1]?.body as { run: { runId: string } }).run.runId).not.toBe(body.run.runId);
    expect(body.cases[0]).toMatchObject({ execution: 'manual' });
    expect(body.cases[0]?.stableId).toMatch(/^[0-9a-f]{16,}$/);
    expect(data).toMatchObject({ dryRun: false, requested: 2, applied: 2 });
  });

  it('ties the proposals to a mission and returns the ids of the queue entries', async () => {
    const { exec, seen } = executor((r) =>
      r.url.pathname === '/v1/ingest/cairn'
        ? { status: 201, body: { runId: 'run-x', linked: 0, proposed: 2, skipped: 0, itemIds: ['q1', 'q2'] } }
        : { status: 200, body: { items: [{ id: 'q1' }, { id: 'q2' }], nextCursor: null } },
    );
    const data = await ok(exec, 'plune_case_propose', { target: 'Checkout', missionId: 'm1', cases: [one, { ...one, title: 'Other' }] });
    expect((seen[0]?.body as { run: { missionId: string } }).run.missionId).toBe('m1');
    expect(data['itemIds']).toEqual(['q1', 'q2']);
    const listed = await ok(exec, 'plune_review_list', { missionId: 'm1' });
    expect(seen[1]?.url.searchParams.get('missionId')).toBe('m1');
    expect((listed['items'] as { id: string }[]).map((i) => i.id)).toEqual(data['itemIds']);
  });

  it('works against a platform that ignores the mission and answers no ids', async () => {
    const { exec, seen } = executor(() => ({ status: 201, body: { runId: 'run-x', linked: 0, proposed: 1, skipped: 0 } }));
    const data = await ok(exec, 'plune_case_propose', { target: 'Checkout', missionId: 'm1', cases: [one] });
    expect(data).toMatchObject({ applied: 1 });
    expect(data['itemIds']).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  it('sends no missionId when none is given', async () => {
    const { exec, seen } = executor(() => ({ status: 201, body: { proposed: 1 } }));
    await ok(exec, 'plune_case_propose', { target: 'Checkout', cases: [one] });
    expect((seen[0]?.body as { run: object }).run).not.toHaveProperty('missionId');
  });

  it('sends the suite a case names, and no suiteId for a case without one', async () => {
    const { exec, seen } = executor(() => ({ status: 201, body: { proposed: 2 } }));
    await ok(exec, 'plune_case_propose', { target: 'Checkout', cases: [{ ...one, suiteId: 'suite-1' }, { ...one, title: 'Other' }] });
    const cases = (seen[0]?.body as { cases: Record<string, unknown>[] }).cases;
    expect(cases[0]).toMatchObject({ suiteId: 'suite-1' });
    expect(cases[1]).not.toHaveProperty('suiteId');
  });
});

describe('plune_cases_generate — cases from pasted text', () => {
  const text = 'A shopper adds an item to the cart, reloads the page and still sees the item with its price and quantity kept.';
  const RUN = {
    id: 'gen-1',
    state: 'queued',
    inputKind: 'pasted-text',
    maxCases: 8,
    language: 'en',
    fetched: { title: 4, text: text.length },
    redactions: 0,
    produced: 0,
    skipped: 0,
    cost: { inputTokens: null, outputTokens: null, costUsd: null },
    requestedBy: 'u1',
    createdAt: '2026-11-09T10:00:00.000Z',
    startedAt: null,
    finishedAt: null,
  };

  it('posts exactly the body the platform takes, under the project, and hands back the run with its id', async () => {
    const { exec, seen } = executor(() => ({ status: 202, body: RUN }));
    const data = await ok(exec, 'plune_cases_generate', { input: { kind: 'pasted-text', text, title: 'Cart' }, maxCases: 5, language: 'en', confirmDuplicates: true });
    expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['POST /v1/projects/proj-1/case-generations']);
    expect(seen[0]?.body).toEqual({ input: { kind: 'pasted-text', text, title: 'Cart' }, maxCases: 5, language: 'en', confirmDuplicates: true });
    expect(data).toMatchObject({ dryRun: false, result: { id: 'gen-1', state: 'queued' } });
  });

  it('sends no field the caller left out, and none of its own (projectId, dry_run)', async () => {
    const { exec, seen } = executor(() => ({ status: 202, body: RUN }));
    await ok(exec, 'plune_cases_generate', { projectId: 'proj-2', input: { kind: 'pasted-text', text } });
    expect(seen[0]?.url.pathname).toBe('/v1/projects/proj-2/case-generations');
    expect(seen[0]?.body).toEqual({ input: { kind: 'pasted-text', text } });
  });

  it('dry_run describes the request and sends nothing', async () => {
    const { exec, seen } = executor();
    const data = await ok(exec, 'plune_cases_generate', { input: { kind: 'pasted-text', text }, dry_run: true });
    expect(seen).toHaveLength(0);
    expect(data).toEqual({ dryRun: true, request: { method: 'POST', path: '/v1/projects/proj-1/case-generations', body: { input: { kind: 'pasted-text', text } } } });
  });

  it('refuses a Jira ticket before any request', async () => {
    const { exec, seen } = executor();
    const out = await exec.execute('plune_cases_generate', { input: { kind: 'jira-ticket', key: 'PROJ-123' } });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.code).toBe('invalid_input');
    expect(seen).toHaveLength(0);
  });

  it('asks for a project when the server was started without one', async () => {
    const platform = fakePlatform();
    const exec = createPluneToolExecutor({ token: 't', apiUrl: 'https://api.test', fetchImpl: platform.fetchImpl, policy: allowAll });
    const out = await exec.execute('plune_cases_generate', { input: { kind: 'pasted-text', text } });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('projectId') });
    expect(platform.seen).toHaveLength(0);
  });

  it.each([
    [409, { error: 'cases or proposals from this text already exist — send confirmDuplicates: true to generate anyway', code: 'duplicate_source', duplicates: [] }],
    [422, { error: 'the text has fewer than 20 words — too little to write cases from', code: 'ticket_too_empty', minWords: 20 }],
    [422, { error: 'the text is 12001 characters; at most 12000 go to the model — shorten it', code: 'text_too_long', limit: 12_000 }],
    [429, { error: 'rate limit exceeded — you can start another case generation in 20 minutes', code: 'member_limit' }],
    [503, { error: 'AI platform not configured — contact your operator', code: 'platform_not_configured' }],
    [409, { error: 'no AI provider is connected for this project', code: 'ai_not_connected' }],
    [409, { error: 'AI is disabled for this project', code: 'ai_disabled' }],
  ])('passes the platform refusal %i through with its error and code', async (status, body) => {
    const { exec } = executor(() => ({ status, body }));
    const out = await exec.execute('plune_cases_generate', { input: { kind: 'pasted-text', text } });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toMatchObject({ status, code: body.code, details: body });
    expect(out.error.message).toContain(body.error);
  });

  it('tells a refusal by the plan limit from a refusal by permission (#2988)', async () => {
    const quota = { error: 'Test cases limit reached — at most 500 per project.', quota: { kind: 'cases', limit: 500, used: 500, remaining: 0, resetsAt: null } };
    const forbidden = { error: 'only an owner can do this', code: 'forbidden' };
    const refusal = async (status: number, body: unknown) => {
      const out = await executor(() => ({ status, body })).exec.execute('plune_cases_generate', { input: { kind: 'pasted-text', text } });
      if (out.ok) throw new Error('expected a refusal');
      return out.error;
    };
    const byLimit = await refusal(429, quota);
    const byRight = await refusal(403, forbidden);
    expect(byLimit).toMatchObject({ status: 429, code: 'quota_exceeded', details: quota });
    expect(byLimit.message).toBe(`Plune refused (429 quota_exceeded): a plan limit is reached, not a missing permission — ${quota.error}`);
    expect(byRight).toMatchObject({ status: 403, code: 'forbidden' });
    expect(byRight.message).toBe(`Plune refused (403 forbidden): the token or its user lacks the permission, not a plan limit — ${forbidden.error}`);
  });

  it('reads where a run stands, with its counters and cost', async () => {
    const done = { ...RUN, state: 'done', produced: 6, skipped: 1, cost: { inputTokens: 900, outputTokens: 1200, costUsd: 0.004 } };
    const { exec, seen } = executor(() => ({ status: 200, body: done }), { scope: 'read' });
    const data = await ok(exec, 'plune_cases_generation_get', { generationId: 'gen-1' });
    expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['GET /v1/projects/proj-1/case-generations/gen-1']);
    expect(data).toEqual({ generation: done });
  });
});

describe('batch writes report how many were applied', () => {
  it('updates cases one by one and counts the refusals', async () => {
    const { exec, seen } = executor((r) => (r.url.pathname.endsWith('/b') ? { status: 404, body: { error: "test case 'b' not found" } } : { status: 200, body: { id: 'a' } }));
    const data = await ok(exec, 'plune_cases_update', { cases: [{ id: 'a', changes: { title: 'A' } }, { id: 'b', changes: { title: 'B' } }] });
    expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['PATCH /v1/test-cases/a', 'PATCH /v1/test-cases/b']);
    expect(data).toMatchObject({ requested: 2, applied: 1 });
    expect((data['results'] as { ok: boolean; status: number }[])[1]).toMatchObject({ ok: false, status: 404 });
  });

  it('a token moving a case in_review → active gets the reason per case, not a silent pass', async () => {
    const error = 'an agent cannot move a case from in_review to active — allowed from in_review: in_review';
    const { exec } = executor(() => ({ status: 400, body: { error } }));
    const data = await ok(exec, 'plune_cases_update', { cases: [{ id: 'a', changes: { state: 'active' } }] });
    expect(data).toMatchObject({ requested: 1, applied: 0 });
    expect((data['results'] as { ok: boolean; error: string }[])[0]).toMatchObject({ ok: false, status: 400, error: expect.stringContaining(error) });
  });

  it('writes results into a run in one request and reads the counts back', async () => {
    const { exec, seen } = executor(() => ({ status: 200, body: { items: [], counts: { accepted: 2, duplicate: 0, conflict: 0, rejected: 1 } } }));
    const data = await ok(exec, 'plune_results_write', { runId: 'r1', results: [{ a: 1 }, { a: 2 }, { a: 3 }] });
    expect(seen[0]?.url.pathname).toBe('/v1/runs/r1/results');
    expect(seen[0]?.body).toEqual({ results: [{ a: 1 }, { a: 2 }, { a: 3 }] });
    expect(data).toMatchObject({ requested: 3, applied: 2 });
  });
});

describe('plune_review_decide — preview, then confirm', () => {
  it('passes the server preview through, then repeats with ?confirm', async () => {
    const { exec, seen } = executor((r) =>
      r.url.searchParams.get('confirm') === null
        ? { status: 200, body: { preview: { action: 'review-items/decide', total: 2, sample: ['i1', 'i2'], confirm: 'tok', expiresInSeconds: 300 } } }
        : { status: 200, body: { applied: 2, casesCreated: 2, skipped: [], duplicates: [] } },
    );
    const first = await ok(exec, 'plune_review_decide', { itemIds: ['i1', 'i2'], verdict: 'approved' });
    expect(first).toMatchObject({ applied: 0, preview: { confirm: 'tok', total: 2 } });
    const second = await ok(exec, 'plune_review_decide', { itemIds: ['i1', 'i2'], verdict: 'approved', confirm: 'tok' });
    expect(second).toMatchObject({ requested: 2, applied: 2 });
    expect(seen[0]?.body).toEqual({ itemIds: ['i1', 'i2'], state: 'approved' });
    expect(seen[1]?.url.searchParams.get('confirm')).toBe('tok');
  });

  it('takes at most 100 items', () => {
    expect(pluneTool('plune_review_decide').input.safeParse({ itemIds: Array(101).fill('i'), verdict: 'approved' }).success).toBe(false);
  });
});

describe('plune_api_request — the escape hatch keeps every guard', () => {
  it('previews any DELETE first and sends nothing', async () => {
    const { exec, seen } = executor();
    const data = await ok(exec, 'plune_api_request', { method: 'DELETE', path: '/v1/test-cases/c1' });
    expect(seen).toHaveLength(0);
    expect(data).toMatchObject({ preview: { method: 'DELETE', path: '/v1/test-cases/c1' } });
  });

  it('sends the confirmed DELETE with the session, and surfaces 403 agent_cannot_delete', async () => {
    const { exec, seen } = executor((r) =>
      r.method === 'DELETE' && r.headers['x-plune-session'] ? { status: 403, body: { error: 'an agent cannot delete - a person does it from the dashboard', code: 'agent_cannot_delete' } } : undefined,
    );
    const preview = await ok(exec, 'plune_api_request', { method: 'DELETE', path: '/v1/test-cases/c1' });
    const confirm = (preview['preview'] as { confirm: string }).confirm;
    const out = await exec.execute('plune_api_request', { method: 'DELETE', path: '/v1/test-cases/c1', confirm });
    expect(seen).toHaveLength(1);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error).toMatchObject({ status: 403, code: 'agent_cannot_delete' });
      expect(out.error.message).toMatch(/person/);
    }
  });

  it('returns the same refusal as HTTP for a bulk delete: 403 bulk_delete_needs_person', async () => {
    const refusal = { error: 'an agent cannot delete in bulk — a person does it from the dashboard', code: 'bulk_delete_needs_person' };
    const { exec, seen } = executor((r) => (r.url.pathname === '/v1/test-cases/bulk' && r.headers['x-plune-session'] ? { status: 403, body: refusal } : undefined));
    const call = { method: 'POST', path: '/v1/test-cases/bulk', body: { ids: ['a', 'b'], action: { kind: 'delete' } } };
    const preview = await ok(exec, 'plune_api_request', call);
    expect(seen).toHaveLength(0);
    const out = await exec.execute('plune_api_request', { ...call, confirm: (preview['preview'] as { confirm: string }).confirm });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ status: 403, code: 'bulk_delete_needs_person', message: expect.stringContaining(refusal.error) });
  });

  // The platform answers a bulk call 200 even when the token may not make the move (in_review → active is a person's).
  const IN_REVIEW_REFUSAL = 'an agent cannot move a case from in_review to active — allowed from in_review: in_review';
  const activate = { method: 'POST', path: '/v1/test-cases/bulk', body: { ids: ['a', 'b'], action: { kind: 'state', state: 'active' } } };

  it('bulk: nothing done is an error that names every refused case with its reason, not a 200 success', async () => {
    const body = { done: [], refused: [{ id: 'a', error: IN_REVIEW_REFUSAL }, { id: 'b', error: IN_REVIEW_REFUSAL }], allRefused: true };
    const { exec } = executor((r) => (r.url.pathname === '/v1/test-cases/bulk' ? { status: 200, body } : undefined));
    const out = await exec.execute('plune_api_request', activate);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error).toMatchObject({ status: 200, code: 'all_refused', details: body });
      expect(out.error.message).toBe(`Nothing was done: Plune refused every item (2).\n- a: ${IN_REVIEW_REFUSAL}\n- b: ${IN_REVIEW_REFUSAL}`);
    }
  });

  it('bulk: a partial refusal stays a success and names each refused case with its reason', async () => {
    const body = { done: ['a'], refused: [{ id: 'b', error: IN_REVIEW_REFUSAL }] };
    const { exec } = executor((r) => (r.url.pathname === '/v1/test-cases/bulk' ? { status: 200, body } : undefined));
    const data = await ok(exec, 'plune_api_request', activate);
    expect(data).toEqual({ status: 200, body, refused: [`- b: ${IN_REVIEW_REFUSAL}`] });
  });

  it('refuses a confirm value it never issued, or one issued for another request', async () => {
    const { exec, seen } = executor();
    const preview = await ok(exec, 'plune_api_request', { method: 'DELETE', path: '/v1/test-cases/c1' });
    const confirm = (preview['preview'] as { confirm: string }).confirm;
    const other = await exec.execute('plune_api_request', { method: 'DELETE', path: '/v1/test-cases/c2', confirm });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.error.code).toBe('confirm_invalid');
    const forged = await exec.execute('plune_api_request', { method: 'DELETE', path: '/v1/test-cases/c1', confirm: 'made-up' });
    expect(forged.ok).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it('stays on the configured host: only /v1 paths, nothing absolute', async () => {
    const { exec, seen } = executor();
    for (const path of ['https://evil.example/v1/runs', '//evil.example/v1/runs', '/v1/../admin', '/health', 'v1/runs']) {
      const out = await exec.execute('plune_api_request', { method: 'GET', path });
      expect(out.ok, path).toBe(false);
    }
    expect(seen).toHaveLength(0);
  });

  it('passes a GET through and returns status and body', async () => {
    const { exec, seen } = executor(() => ({ status: 200, body: { suites: [] } }));
    const data = await ok(exec, 'plune_api_request', { method: 'GET', path: '/v1/suites', query: { a: 'b' } });
    expect(seen[0]?.url.toString()).toBe('https://api.test/v1/suites?a=b');
    expect(data).toMatchObject({ status: 200, body: { suites: [] } });
  });
});

describe('plune_discover_tools (AC-02)', () => {
  it('lists the hidden tools, and reveals the asked ones for the rest of the session', async () => {
    const { exec } = executor();
    const before = exec.visibleTools();
    expect(before).not.toContain('plune_cases_update');
    const listing = await ok(exec, 'plune_discover_tools', {});
    expect((listing['available'] as { name: string }[]).map((t) => t.name)).toContain('plune_cases_update');
    expect(exec.visibleTools()).toEqual(before);
    const revealed = await ok(exec, 'plune_discover_tools', { names: ['plune_cases_update'] });
    expect(revealed['revealed']).toEqual(['plune_cases_update']);
    expect(exec.visibleTools()).toContain('plune_cases_update');
    // And it stays.
    await ok(exec, 'plune_discover_tools', {});
    expect(exec.visibleTools()).toContain('plune_cases_update');
  });

  it('finds tools by words of their task', async () => {
    const data = await ok(executor().exec, 'plune_discover_tools', { query: 'results run' });
    expect((data['available'] as { name: string }[]).map((t) => t.name)).toContain('plune_results_write');
  });

  it('refuses an unknown name', async () => {
    const out = await executor().exec.execute('plune_discover_tools', { names: ['plune_nope'] });
    expect(out.ok).toBe(false);
  });
});

describe('tools that are switched off (disabledTools)', () => {
  const SWITCHED_OFF = (name: string) => `\`${name}\` is switched off for this connection. Ask the person who connected Plune to switch it on.`;
  const hidden = PLUNE_TOOLS.filter((t) => t.visibility !== 'core').map((t) => t.name);

  it('CLI · mcp tools · a tool that is off is refused by its name before any request, a dry run and input that does not fit included', async () => {
    const { exec, seen } = executor(undefined, { disabledTools: ['plune_mission_create'] });
    for (const input of [{ name: 'Checkout' }, { name: 'Checkout', dry_run: true }, { name: '' }]) {
      const out = await exec.execute('plune_mission_create', input);
      expect(out).toEqual({ ok: false, error: { code: 'tool_disabled', message: SWITCHED_OFF('plune_mission_create') } });
    }
    expect(seen).toHaveLength(0);
    expect(exec.visibleTools()).not.toContain('plune_mission_create');
    // The tools left on work as before.
    await ok(exec, 'plune_mission_update', { missionId: 'm1', state: 'active', dry_run: true });
  });

  it('CLI · mcp tools · discover_tools neither lists nor reveals a tool that is off', async () => {
    const { exec } = executor(undefined, { disabledTools: ['plune_cases_update'] });
    const listing = await ok(exec, 'plune_discover_tools', {});
    const available = (listing['available'] as { name: string }[]).map((t) => t.name);
    expect(available).not.toContain('plune_cases_update');
    expect(available).toContain('plune_results_write');
    const out = await exec.execute('plune_discover_tools', { names: ['plune_results_write', 'plune_cases_update'] });
    expect(out).toEqual({ ok: false, error: { code: 'tool_disabled', message: SWITCHED_OFF('plune_cases_update') } });
    // Nothing of a refused call is switched on.
    expect(exec.visibleTools()).not.toContain('plune_results_write');
    expect(exec.visibleTools()).not.toContain('plune_cases_update');
  });

  it('CLI · mcp tools · discover_tools leaves the list once every hidden tool is off', () => {
    expect(executor(undefined, { disabledTools: hidden.slice(1) }).exec.visibleTools()).toContain('plune_discover_tools');
    expect(executor(undefined, { disabledTools: hidden }).exec.visibleTools()).not.toContain('plune_discover_tools');
  });

  it('CLI · mcp tools · with the read scope: a writer that is also off answers tool_disabled, a reader that is off is refused too', async () => {
    const { exec, seen } = executor(undefined, { scope: 'read', disabledTools: ['plune_mission_create', 'plune_mission_get'] });
    for (const [name, input] of [['plune_mission_create', { name: 'Checkout' }], ['plune_mission_get', { missionId: 'm1' }]] as const) {
      const out = await exec.execute(name, input);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.error.code).toBe('tool_disabled');
    }
    const writer = await exec.execute('plune_mission_update', { missionId: 'm1', state: 'active' });
    expect(writer.ok).toBe(false);
    if (!writer.ok) expect(writer.error.code).toBe('read_only_token');
    expect(seen).toHaveLength(0);
    expect(exec.visibleTools()).not.toContain('plune_mission_get');
    expect(exec.visibleTools()).toContain('plune_get');
  });

  it('CLI · mcp tools · a name that is no tool is ignored', async () => {
    const { exec } = executor(undefined, { disabledTools: ['plune_from_another_version'] });
    expect(exec.visibleTools()).toEqual(executor().exec.visibleTools());
    await ok(exec, 'plune_mission_create', { name: 'Checkout', dry_run: true });
    const out = await exec.execute('plune_from_another_version', {});
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.code).toBe('unknown_tool');
  });
});

describe('errors', () => {
  it('names a rejected token and where to get one', async () => {
    const out = await executor(() => ({ status: 401, body: { error: 'invalid or revoked token' } })).exec.execute('plune_mission_get', { missionId: 'm1' });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatchObject({ status: 401, code: 'token_rejected' });
    // A host that serves the tools itself gives no hint, and the message says nothing about addresses.
    if (!out.ok) expect(out.error.message).toBe('Plune rejected the token (401): invalid or revoked token. Run `plune login` or set PLUNE_TOKEN to a live token.');
  });

  it('ends a rejected token with the hint of the host that gave one', async () => {
    const platform = fakePlatform(() => ({ status: 401, body: { error: 'invalid or revoked token' } }));
    const exec = createPluneToolExecutor({ token: 't', apiUrl: 'https://api.test', fetchImpl: platform.fetchImpl, tokenRejectedHint: 'Ask at the door.', policy: allowAll });
    const out = await exec.execute('plune_mission_get', { missionId: 'm1' });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.message).toBe('Plune rejected the token (401): invalid or revoked token. Run `plune login` or set PLUNE_TOKEN to a live token. Ask at the door.');
  });

  it('says the platform is unreachable on a network failure', async () => {
    const exec = createPluneToolExecutor({ token: 't', apiUrl: 'https://api.test', fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, policy: allowAll });
    const out = await exec.execute('plune_mission_get', { missionId: 'm1' });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.code).toBe('network');
  });

  it('refuses an unknown tool and a malformed input without a request', async () => {
    const { exec, seen } = executor();
    expect((await exec.execute('plune_nope', {})).ok).toBe(false);
    const bad = await exec.execute('plune_mission_create', { name: '' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('invalid_input');
    expect(seen).toHaveLength(0);
  });
});

describe('plune_project_context', () => {
  it('returns the structure of the project in one call', async () => {
    const { exec } = executor((r) => {
      switch (r.url.pathname) {
        case '/v1/projects':
          return { status: 200, body: { projects: [{ id: 'proj-1', name: 'Shop' }] } };
        case '/v1/suites':
          return { status: 200, body: { suites: [{ id: 's1', name: 'Cart', children: [] }] } };
        case '/v1/test-cases':
          return { status: 200, body: { testCases: [], total: 41, matching: 41, nextCursor: null } };
        case '/v1/missions':
          return { status: 200, body: { missions: [{ ...MISSION, sources: 0 }] } };
        case '/v1/review-items':
          return { status: 200, body: { items: [{ id: 'i1' }, { id: 'i2' }], nextCursor: 'more' } };
        default:
          return { status: 404, body: { error: 'nope' } };
      }
    });
    const data = await ok(exec, 'plune_project_context', {});
    expect(data).toMatchObject({ projectId: 'proj-1', cases: { total: 41 }, reviewQueue: { pending: 2, more: true } });
    expect((data['missions'] as unknown[]).length).toBe(1);
    expect(data['memoryRules']).toEqual([]);
  });

  const rule = (id: string, inForce: boolean) => ({
    id,
    text: `rule ${id}`,
    source: { kind: 'answer', id: `ri-${id}` },
    reviewItemId: `ri-${id}`,
    acceptedBy: 'u1',
    acceptedAt: '2026-11-10T09:00:00.000Z',
    inForce,
    ...(inForce ? {} : { retiredBy: 'u1', retiredAt: '2026-11-11T09:00:00.000Z' }),
  });

  it('hands the agent only the memory rules in force, read in the project of the server', async () => {
    const { exec, seen } = executor((r) =>
      r.url.pathname === '/v1/memory/rules' ? { status: 200, body: { rules: [rule('r1', true), rule('r2', false), { id: 'r3' }] } } : undefined,
    );
    const data = await ok(exec, 'plune_project_context', {});
    expect(data['memoryRules']).toEqual([{ id: 'r1', text: 'rule r1' }]);
    const asked = seen.find((s) => s.url.pathname === '/v1/memory/rules')!;
    expect(asked.url.searchParams.get('state')).toBe('in_force');
    expect(asked.headers['x-plune-project']).toBe('proj-1');
    expect(asked.headers['authorization']).toBe('Bearer plt_test');
  });

  it('reads no rules from a platform without project memory, and any other refusal of the rules fails the call', async () => {
    const missing = executor((r) => (r.url.pathname === '/v1/memory/rules' ? { status: 404, body: { error: 'not found' } } : undefined));
    expect((await ok(missing.exec, 'plune_project_context', {}))['memoryRules']).toEqual([]);

    const broken = executor((r) => (r.url.pathname === '/v1/memory/rules' ? { status: 500, body: { error: 'boom' } } : undefined));
    const out = await broken.exec.execute('plune_project_context', {});
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.status).toBe(500);
  });
});
