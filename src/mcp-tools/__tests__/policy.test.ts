import { describe, expect, it } from 'vitest';
import {
  DESTRUCTIVE_TOOLS,
  MASK,
  PREVIEW_LIMITS,
  PROPOSAL_TOOLS,
  decidePermission,
  looksLikeToken,
  parsePolicy,
  patternMatches,
  previewOf,
} from '../policy.js';

describe('the permission rules', () => {
  it('asks about a write, and lets a read alone', () => {
    const decision = decidePermission('plune_cases_update', true, { rules: [] });
    expect(decision.decision).toBe('ask');
    expect(decision.reason).toContain('writes');
    expect(decidePermission('plune_get', false, { rules: [] }).decision).toBe('allow');
  });

  it('lets a tool that only proposes go without asking, and a rule can still ask or forbid it', () => {
    for (const tool of PROPOSAL_TOOLS) {
      const free = decidePermission(tool, true, { rules: [] });
      expect(free.decision).toBe('allow');
      expect(free.reason).toContain('review queue');
      expect(decidePermission(tool, true, { rules: [{ pattern: tool, decision: 'ask' }] }).decision).toBe('ask');
      expect(decidePermission(tool, true, { rules: [{ pattern: 'plune_*', decision: 'deny' }] }).decision).toBe('deny');
    }
  });

  it('holds the order deny → ask → allow', () => {
    const policy = {
      rules: [
        { pattern: 'plune_cases_update', decision: 'allow' as const },
        { pattern: 'plune_cases_update', decision: 'deny' as const },
      ],
    };
    expect(decidePermission('plune_cases_update', true, policy).decision).toBe('deny');
    const askFirst = { rules: [{ pattern: 'plune_cases_update', decision: 'ask' as const }] };
    expect(decidePermission('plune_cases_update', true, askFirst).decision).toBe('ask');
  });

  it('speaks of a family of tools by its pattern', () => {
    expect(patternMatches('plune_cases_*', 'plune_cases_update')).toBe(true);
    expect(patternMatches('plune_cases_*', 'plune_get')).toBe(false);
    expect(patternMatches('plune_get', 'plune_get')).toBe(true);
  });

  it('never lets a rule of the family cover the destructive tools', () => {
    for (const tool of DESTRUCTIVE_TOOLS) {
      const decision = decidePermission(tool, true, { rules: [{ pattern: 'plune_*', decision: 'allow' }] });
      expect(decision.decision).toBe('ask');
    }
  });

  it('lets a rule that names one destructive tool speak of it', () => {
    for (const tool of DESTRUCTIVE_TOOLS) {
      const decision = decidePermission(tool, true, { rules: [{ pattern: tool, decision: 'allow' }] });
      expect(decision.decision).toBe('allow');
    }
  });

  it('forbids a destructive tool when a rule forbids it', () => {
    const decision = decidePermission('plune_cases_update', true, { rules: [{ pattern: 'plune_cases_update', decision: 'deny' }] });
    expect(decision.decision).toBe('deny');
  });

  it.each([
    ['text that is not JSON', '{ not json', 'they are not JSON'],
    ['null', 'null', 'they hold no "rules" list'],
    ['a list on its own', '[]', 'they hold no "rules" list'],
    ['a misspelled key', '{"rule":[]}', 'they hold no "rules" list'],
    ['a rule that is null', '{"rules":[null]}', 'rule 1 has a "pattern" that names no tool: none'],
    ['a misspelled tool', '{"rules":[{"pattern":"plune_case_update","decision":"deny"}]}', 'names no tool: "plune_case_update"'],
    ['no decision', '{"rules":[{"pattern":"plune_*"}]}', 'rule 1 has a "decision" that is not deny, ask or allow: none'],
    ['another word', '{"rules":[{"pattern":"plune_*","decision":"ask"},{"pattern":"plune_*","decision":"block"}]}', 'rule 2 has a "decision" that is not deny, ask or allow: "block"'],
    ['a misspelled scope', '{"rules":[{"pattern":"plune_*","decision":"allow","scopes":"session"}]}', 'rule 1 has a key that is not pattern, decision or scope: "scopes"'],
    ['another scope', '{"rules":[{"pattern":"plune_*","decision":"deny","scope":"user"}]}', 'rule 1 has a "scope" that is not session or project: "user"'],
  ])('refuses rules that hold %s, and says what is wrong', (_what, raw, said) => {
    expect(() => parsePolicy(raw)).toThrow(said);
  });

  it('reads a file that Windows PowerShell saved with a byte order mark', () => {
    const policy = parsePolicy('\uFEFF{"rules":[{"pattern":"plune_cases_update","decision":"deny"}]}');
    expect(decidePermission('plune_cases_update', true, policy).decision).toBe('deny');
  });

  it('holds a deny and an ask of a session when nobody named the session, and leaves out its allow', () => {
    const of = (decision: string) => parsePolicy(JSON.stringify({ rules: [{ pattern: 'plune_question_ask', decision, scope: 'session' }] }));
    expect(decidePermission('plune_question_ask', true, of('deny')).decision).toBe('deny');
    expect(decidePermission('plune_question_ask', false, of('ask')).decision).toBe('ask');
    expect(decidePermission('plune_question_ask', true, of('allow')).decision).toBe('ask');
    expect(decidePermission('plune_question_ask', true, { ...of('allow'), sessionId: 's1' }).decision).toBe('allow');
  });

  it('reads the limits of the preview from the settings, not from magic numbers', () => {
    const policy = parsePolicy(JSON.stringify({ rules: [], limits: { string: 40, depth: 1, items: 2 } }));
    expect(policy.limits).toEqual({ string: 40, depth: 1, items: 2 });
    const broken = parsePolicy(JSON.stringify({ rules: [], limits: { string: 'many', depth: 0 } }));
    expect(broken.limits).toEqual({ string: PREVIEW_LIMITS.string, depth: PREVIEW_LIMITS.depth, items: PREVIEW_LIMITS.items });
  });
});

describe('the preview a person sees', () => {
  it('hides a secret in an address, in a pair of a pair and in quoted JSON', () => {
    const shown = (text: string) => previewOf(text).value;
    expect(shown('https://host/?token=abc&page=2')).toBe(`https://host/?token=${MASK}&page=2`);
    expect(shown('see: https://host/?a=1&api_key=abc')).toBe(`see: https://host/?a=1&api_key=${MASK}`);
    expect(shown('{"password":"hunter2","title":"Pay"}')).toBe(`{"password":"${MASK}","title":"Pay"}`);
    expect(shown('{"password":"pq \\"rs","title":"Pay"}')).toBe(`{"password":"${MASK}","title":"Pay"}`);
    expect(shown('password=token=abc')).toBe(`password=${MASK}`);
    expect(shown('the token: ')).toBe('the token: ');
  });

  it('hides a value under a secret key', () => {
    const preview = previewOf({ password: 'hunter2', apiKey: 'abc', title: 'Pay' });
    expect(preview.value).toEqual({ password: MASK, apiKey: MASK, title: 'Pay' });
  });

  it('hides a value that looks like a token, wherever it stands', () => {
    expect(looksLikeToken('sk-abcdefgh1234')).toBe(true);
    expect(looksLikeToken('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc')).toBe(true);
    expect(looksLikeToken('Pay now')).toBe(false);
    const preview = previewOf({ note: 'sk-abcdefgh1234', body: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc' });
    expect(preview.value).toEqual({ note: MASK, body: MASK });
  });

  it('hides a secret written inside a string: a key=value pair and a token among words (#3510)', () => {
    const preview = previewOf({
      path: '/v1/connect?user=jd&password=hunter2&mode=ro',
      note: 'db password: hunter2, api_key=abc123 for John Doe',
      header: 'Bearer abc.def.ghi',
      text: 'use sk-abcdefgh1234 then eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc to sign in',
      title: 'Pay = 10, mode: ro',
    });
    const v = preview.value as Record<string, string>;
    for (const secret of ['hunter2', 'abc123', 'abc.def.ghi', 'sk-abcdefgh1234', 'eyJhbGciOiJIUzI1NiJ9']) expect(JSON.stringify(v)).not.toContain(secret);
    expect(v['path']).toBe(`/v1/connect?user=jd&password=${MASK}&mode=ro`);
    expect(v['note']).toBe(`db password: ${MASK}, api_key=${MASK} for John Doe`);
    expect(v['text']).toBe(`use ${MASK} then ${MASK} to sign in`);
    expect(v['title']).toBe('Pay = 10, mode: ro');
  });

  it('masks a secret before it cuts: a token in the kept part of a long string is not shown (#3510)', () => {
    const preview = previewOf({ text: `token=sk-abcdefgh1234 ${'x'.repeat(500)}` });
    expect(preview.truncated).toBe(true);
    expect(JSON.stringify(preview.value)).not.toContain('sk-abcdefgh1234');
  });

  it('cuts what is too long, and says so', () => {
    const preview = previewOf({ text: 'x'.repeat(500) });
    expect(preview.truncated).toBe(true);
    expect(preview.reason).toContain('longer');
    expect(String((preview.value as { text: string }).text)).toHaveLength(201);
  });

  it('cuts a list that is too long, and a thing too deep', () => {
    const list = previewOf({ items: Array.from({ length: 50 }, (_, i) => i) });
    expect(list.truncated).toBe(true);
    const deep = previewOf({ a: { b: { c: { d: { e: 1 } } } } });
    expect(deep.truncated).toBe(true);
  });

  it('leaves a small action whole', () => {
    const preview = previewOf({ title: 'Pay', note: 'now' });
    expect(preview.truncated).toBe(false);
    expect(preview.value).toEqual({ title: 'Pay', note: 'now' });
  });
});
