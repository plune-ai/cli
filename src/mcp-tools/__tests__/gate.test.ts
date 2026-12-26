// The gate of an MCP call: what a call may do without a person, what it may do after one has seen it,
// and what it may not do at all. The platform is a fake fetch: every test says what reached it and what did not.

import { describe, expect, it } from 'vitest';
import { createPluneToolExecutor, type PermissionAuditEntry, type PluneToolExecutor } from '../index.js';
import { fakeFetch, platformAnswer } from '../../mcp/__tests__/fixtures/platform.js';
import { FIXTURE_MISSION_ID } from '../../mcp-testing/__tests__/plune-budget.fixtures.js';

const MISSION = { name: 'Checkout', summary: 'The checkout of the shop' };

function executor(
  policy?: { rules: { pattern: string; decision: 'deny' | 'ask' | 'allow' }[] },
  audit?: (entry: PermissionAuditEntry) => void,
  askPerson?: (question: string) => Promise<boolean | undefined>,
): { exec: PluneToolExecutor; platform: ReturnType<typeof fakeFetch> } {
  const platform = fakeFetch(platformAnswer);
  const exec = createPluneToolExecutor({
    token: 'plt_test',
    apiUrl: 'https://api.test',
    fetchImpl: platform.fetchImpl,
    ...(policy === undefined ? {} : { policy }),
    ...(audit === undefined ? {} : { audit }),
    ...(askPerson === undefined ? {} : { askPerson }),
  });
  return { exec, platform };
}

describe('the gate of a call', () => {
  it('asks about a write, and sends nothing until the person agrees', async () => {
    const { exec, platform } = executor();
    const asked = await exec.execute('plune_mission_create', MISSION);
    // The ask is not the output of the tool, so it comes back as a tool error with the value to repeat it with.
    expect(asked.ok).toBe(false);
    if (asked.ok) return;
    expect(asked.error.code).toBe('needs_confirmation');
    expect(asked.error.message).toContain('writes');
    const details = asked.error.details as { reason: string; confirm: string; preview: unknown };
    expect(details.reason).toContain('writes');
    expect(platform.calls).toHaveLength(0);

    const done = await exec.execute('plune_mission_create', { ...MISSION, confirm: details.confirm });
    expect(done.ok).toBe(true);
    expect(platform.calls).toHaveLength(1);
    expect(platform.calls[0]?.method).toBe('POST');
  });

  it('lets a read alone, without asking', async () => {
    const { exec, platform } = executor();
    const read = await exec.execute('plune_mission_get', { missionId: FIXTURE_MISSION_ID });
    expect(read.ok).toBe(true);
    expect(platform.calls).toHaveLength(1);
  });

  it('forbids what a rule forbids, and sends nothing', async () => {
    const { exec, platform } = executor({ rules: [{ pattern: 'plune_mission_create', decision: 'deny' }] });
    const out = await exec.execute('plune_mission_create', MISSION);
    expect(out.ok).toBe(false);
    expect(out.ok === false && out.error.code).toBe('permission_denied');
    expect(platform.calls).toHaveLength(0);
  });

  it('asks about what a rule asks about, even a read', async () => {
    const { exec, platform } = executor({ rules: [{ pattern: 'plune_mission_get', decision: 'ask' }] });
    const out = await exec.execute('plune_mission_get', { missionId: FIXTURE_MISSION_ID });
    expect(out.ok).toBe(false);
    expect(out.ok === false && out.error.code).toBe('needs_confirmation');
    expect(platform.calls).toHaveLength(0);
  });

  it('refuses a confirm value of another call', async () => {
    const { exec } = executor();
    const asked = await exec.execute('plune_mission_create', MISSION);
    const confirm = (asked.ok === false ? (asked.error.details as { confirm: string }).confirm : '');
    const other = await exec.execute('plune_mission_create', { ...MISSION, name: 'Payments', confirm });
    expect(other.ok).toBe(false);
    expect(other.ok === false && other.error.code).toBe('confirm_invalid');
  });

  it('a policy that cannot decide is a refusal, not a call that goes through', async () => {
    const platform = fakeFetch(platformAnswer);
    const broken = {
      get rules(): never {
        throw new Error('the rules are not readable');
      },
    };
    const exec = createPluneToolExecutor({
      token: 'plt_test',
      apiUrl: 'https://api.test',
      fetchImpl: platform.fetchImpl,
      policy: broken as unknown as { rules: [] },
    });
    const out = await exec.execute('plune_mission_create', MISSION);
    expect(out.ok).toBe(false);
    expect(out.ok === false && out.error.code).toBe('permission_denied');
    expect(platform.calls).toHaveLength(0);
  });

  it('never lets a rule of the family cover a tool that overwrites or removes something', async () => {
    const calls: [string, Record<string, unknown>][] = [
      ['plune_mission_update', { missionId: FIXTURE_MISSION_ID, state: 'active' }],
      ['plune_cases_update', { cases: [{ id: 'case-1', changes: { title: 'New' } }] }],
      ['plune_api_request', { method: 'GET', path: '/v1/missions' }],
    ];
    for (const [tool, args] of calls) {
      const { exec, platform } = executor({ rules: [{ pattern: 'plune_*', decision: 'allow' }] });
      const out = await exec.execute(tool, args);
      expect(out.ok).toBe(false);
      expect(out.ok === false && out.error.code).toBe('needs_confirmation');
      expect(platform.calls).toHaveLength(0);
    }
  });

  it('lets a rule that names one tool speak of that tool', async () => {
    const { exec, platform } = executor({ rules: [{ pattern: 'plune_mission_update', decision: 'allow' }] });
    const out = await exec.execute('plune_mission_update', { missionId: FIXTURE_MISSION_ID, state: 'active' });
    expect(out.ok).toBe(true);
    expect(platform.calls).toHaveLength(1);
  });

  it('asks once more about a destructive tool that has a confirmation of its own, but not twice about the same action', async () => {
    // The escape hatch previews a deletion and mints a confirm value of its own. The gate asks about the tool, the
    // tool asks about the deletion: two questions, two answers, and the deletion is sent only after both.
    const { exec, platform } = executor();
    const call = { method: 'DELETE', path: '/v1/test-cases/case-1' };
    const asked = await exec.execute('plune_api_request', call);
    expect(asked.ok).toBe(false);
    const gate = (asked.ok === false ? (asked.error.details as { confirm: string }).confirm : '');
    expect(gate).not.toBe('');
    expect(platform.calls).toHaveLength(0);

    const preview = await exec.execute('plune_api_request', { ...call, confirm: gate });
    expect(preview.ok).toBe(true);
    expect((preview.data as { preview: { confirm: string } }).preview).toBeDefined();
    expect(platform.calls).toHaveLength(0);

    const toolConfirm = (preview.data as { preview: { confirm: string } }).preview.confirm;
    const sent = await exec.execute('plune_api_request', { ...call, confirm: toolConfirm });
    // The deletion is sent - and the platform refuses it to an agent, as it always does.
    expect(platform.calls).toHaveLength(1);
    expect(platform.calls[0]?.method).toBe('DELETE');
    expect(sent.ok === false && sent.error.code).toBe('agent_cannot_delete');
  });
});

describe('a person the client can ask', () => {
  it('sends the call the person agreed to, and gives the model no confirm value', async () => {
    const asked: string[] = [];
    const { exec, platform } = executor(undefined, undefined, async (q) => (asked.push(q), true));
    const out = await exec.execute('plune_mission_create', { ...MISSION, name: 'Check\u202Eout\n::x' });
    expect(out.ok).toBe(true);
    expect(platform.calls).toHaveLength(1);
    // What hides or turns the text is written out, and a line break stays inside its string.
    expect(asked).toEqual([expect.stringContaining('"name": "Check\\u{202e}out\\n::x"')]);
    expect(asked[0]).toContain('may the agent run plune_mission_create?');
    // One agreement, one call.
    await exec.execute('plune_mission_create', { ...MISSION, name: 'Check\u202Eout\n::x' });
    expect(asked).toHaveLength(2);
  });

  it('sends nothing when the person does not agree, and writes the refusal down', async () => {
    const audit: PermissionAuditEntry[] = [];
    const { exec, platform } = executor(undefined, (e) => void audit.push(e), async () => false);
    const out = await exec.execute('plune_mission_create', MISSION);
    expect(out).toMatchObject({ ok: false, error: { code: 'permission_denied', message: expect.stringContaining('did not agree') } });
    expect(JSON.stringify(out)).not.toContain('plune_perm_');
    expect(platform.calls).toHaveLength(0);
    expect(audit.map((e) => e.status)).toEqual(['asked', 'denied']);
  });

  it('falls back to the confirm value when the client cannot ask', async () => {
    const { exec } = executor(undefined, undefined, async () => undefined);
    const out = await exec.execute('plune_mission_create', MISSION);
    expect(out.ok === false && out.error.code).toBe('needs_confirmation');
  });

  it('asks once about a deletion the tool previews itself, and again about the next one', async () => {
    let asked = 0;
    const { exec } = executor(undefined, undefined, async () => (asked++, true));
    const call = { method: 'DELETE', path: '/v1/test-cases/case-1' };
    const preview = await exec.execute('plune_api_request', call);
    const confirm = (preview.ok ? (preview.data as { preview: { confirm: string } }) : { preview: { confirm: '' } }).preview.confirm;
    await exec.execute('plune_api_request', { ...call, confirm });
    expect(asked).toBe(1);
    await exec.execute('plune_api_request', call);
    expect(asked).toBe(2);
  });
});

it('one confirm value lets one call through: the same call is asked about again', async () => {
  const { exec, platform } = executor();
  const asked = await exec.execute('plune_mission_create', MISSION);
  const confirm = asked.ok ? '' : (asked.error.details as { confirm: string }).confirm;
  await exec.execute('plune_mission_create', { ...MISSION, confirm });
  const again = await exec.execute('plune_mission_create', MISSION);
  expect(again.ok === false && again.error.code).toBe('needs_confirmation');
  expect(platform.calls).toHaveLength(1);
});

describe('what the person sees', () => {
  it('hides what is a secret, wherever it stands', async () => {
    const { exec } = executor();
    const asked = await exec.execute('plune_api_request', {
      method: 'POST',
      path: '/v1/missions',
      body: { name: 'Checkout', password: 'hunter2', note: 'sk-abcdefgh1234', jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc' },
    });
    expect(asked.ok).toBe(false);
    const preview = (asked.ok === false ? (asked.error.details as { preview: Record<string, unknown> }).preview : {}) as Record<string, unknown>;
    const body = preview['body'] as Record<string, unknown>;
    expect(body['password']).toBe('•••');
    expect(body['note']).toBe('•••');
    expect(body['jwt']).toBe('•••');
    expect(body['name']).toBe('Checkout');
  });

  it('offers no confirm value when the preview is cut, and says why', async () => {
    const { exec, platform } = executor();
    const asked = await exec.execute('plune_api_request', {
      method: 'POST',
      path: '/v1/missions',
      body: { name: 'Checkout', summary: 'x'.repeat(4000) },
    });
    expect(asked.ok).toBe(false);
    if (asked.ok) return;
    expect(asked.error.code).toBe('needs_confirmation');
    expect(asked.error.message).toContain('cut');
    const details = asked.error.details as { reason: string; confirm?: string; truncated?: boolean };
    expect(details.confirm).toBeUndefined();
    expect(details.truncated).toBe(true);
    expect(platform.calls).toHaveLength(0);
  });
});

describe('a tool that only proposes', () => {
  it('sends a whole plan with no rule and no confirm: the review queue is where the person agrees (#507)', async () => {
    const { exec, platform } = executor();
    const basis = { text: 'Checkout works', assumption: true as const };
    const content = {
      objectives: [basis],
      scope: { in: [{ text: 'Cart', assumption: true as const }], out: [{ text: 'Admin', assumption: true as const }] },
      approach: [basis],
      profile: { levels: ['system'], characteristics: ['security'], techniques: ['boundary-value'], split: { api: 50, ui: 30, manual: 20 }, notes: [basis] },
      risks: [{ ...basis, likelihood: 'medium', impact: 'high' }],
      entryCriteria: [basis],
      exitCriteria: [basis],
    };
    const out = await exec.execute('plune_strategy_propose', { missionId: FIXTURE_MISSION_ID, content });
    expect(out.ok).toBe(true);
    expect(platform.calls.some((call) => call.method === 'POST' && call.url.pathname.endsWith('/strategy'))).toBe(true);
  });

  it('still asks when a rule asks about it', async () => {
    const { exec, platform } = executor({ rules: [{ pattern: 'plune_case_propose', decision: 'ask' }] });
    const out = await exec.execute('plune_case_propose', { target: 'https://shop.example', cases: [{ title: 'Pay by card', steps: ['Open the cart'], expected: 'The card is charged' }] });
    expect(out.ok === false && out.error.code).toBe('needs_confirmation');
    expect(platform.calls).toHaveLength(0);
  });
});

describe('the audit of the decisions', () => {
  it('names the server, the tool, the decision, the status and the time - and nothing else', async () => {
    const entries: PermissionAuditEntry[] = [];
    const { exec } = executor(undefined, (entry) => entries.push(entry));
    await exec.execute('plune_mission_create', MISSION);
    await exec.execute('plune_mission_get', { missionId: FIXTURE_MISSION_ID });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ server: 'plune', tool: 'plune_mission_create', decision: 'ask', status: 'asked' });
    expect(entries[1]).toMatchObject({ server: 'plune', tool: 'plune_mission_get', decision: 'allow', status: 'allowed' });
    for (const entry of entries) {
      expect(typeof entry.durationMs).toBe('number');
      expect(Object.keys(entry).sort()).toEqual(['decision', 'durationMs', 'server', 'status', 'tool']);
      expect(JSON.stringify(entry)).not.toContain('Checkout');
    }
  });

  it('does not write a token into the journal', async () => {
    const entries: PermissionAuditEntry[] = [];
    const { exec } = executor(undefined, (entry) => entries.push(entry));
    await exec.execute('plune_api_request', {
      method: 'POST',
      path: '/v1/missions',
      body: { name: 'Checkout', token: 'sk-abcdefgh1234' },
    });
    expect(JSON.stringify(entries)).not.toContain('sk-abcdefgh1234');
  });
});
