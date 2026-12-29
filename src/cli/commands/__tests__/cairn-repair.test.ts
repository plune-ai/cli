import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRunImport } from '../run-import.js';
import { RunCommandError } from '../run-lifecycle.js';

/**
 * `plune run import <report> --repair repair.json` carries what Cairn's repair of a team's own suite
 * concluded into the run. The two repair.json files are what Cairn 0.16.0's `repairExistingSuite` wrote on its own
 * existing-suite fixture (one spec added for three red tests; the Playwright run and the model answer stubbed as in
 * Cairn's unit tests); only `diffFile`, a temporary path of that machine, was shortened.
 *
 * The two `repair-evidence` files came the same way from the Cairn that puts `evidence` on every cause (0.19.0), on the
 * Playwright report its own evidence tests keep, with five green tests beside the four red ones: once with a stubbed
 * diagnosis, once with no app diff to read. Only temporary paths were shortened.
 */

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../__tests__/fixtures/cairn-repair');
const THREE = path.join(FIXTURES, 'repair-three-causes.json');
const SUITE_DOWN = path.join(FIXTURES, 'repair-suite-failure.json');
const EVIDENCE = path.join(FIXTURES, 'repair-evidence.json');
const EVIDENCE_NO_DIFF = path.join(FIXTURES, 'repair-evidence-no-diff.json');

/** `tests/login.spec.ts` of Cairn's existing-suite fixture, the test Cairn proposed a rename for. Written to the run's folder, as a spec beside its report. */
const LOGIN_SPEC = `import { test, expect } from "@playwright/test";

test.describe("login", () => {
  test("signs in", async ({ page }) => {
    await test.step("open the page", async () => {
      await page.goto("/");
    });
    await test.step("submit the form", async () => {
      await page.getByLabel("Email").fill("user@example.com");
      await page.getByRole("button", { name: "Sign in" }).click();
    });
    await expect(page.getByText("Welcome")).toBeVisible();
  });
});
`;

/** The seven tests of that suite, as Playwright's JSON report gives them; `red` fail, the rest pass. */
interface ListedTest {
  file: string;
  describe?: string;
  title: string;
  line: number;
}
const TESTS: ListedTest[] = [
  { file: 'login.spec.ts', describe: 'login', title: 'signs in', line: 4 },
  { file: 'cart.spec.ts', title: 'shows the total', line: 3 },
  { file: 'checkout.spec.ts', title: 'places an order', line: 3 },
  { file: 'checkout.spec.ts', title: 'opens the menu', line: 9 },
  { file: 'checkout.spec.ts', title: 'lists the products', line: 14 },
  { file: 'checkout.spec.ts', title: 'searches', line: 19 },
  { file: 'checkout.spec.ts', title: 'shows the footer', line: 24 },
];
/** The red tests of the `repair-evidence` files. */
const SHOP: ListedTest[] = ['places an order', 'shows the total', 'applies a coupon', 'waits for the courier'].map((title, i) => ({ file: 'shop.spec.ts', title, line: 3 + i }));
const report = (red: string[], tests = TESTS): string =>
  JSON.stringify({
    config: { rootDir: dir },
    suites: [...new Set(tests.map((t) => t.file))].map((file) => {
      const spec = (t: ListedTest) => ({
        title: t.title,
        file,
        line: t.line,
        column: t.describe === undefined ? 1 : 3,
        tests: [
          {
            id: `${file}-${t.title}`,
            results: red.includes(t.title)
              ? [0, 1].map((retry) => ({ status: 'failed', retry, error: { message: 'Error: red' } }))
              : [{ status: 'passed', retry: 0 }],
          },
        ],
      });
      const here = tests.filter((t) => t.file === file);
      return {
        title: file,
        file,
        specs: here.filter((t) => t.describe === undefined).map(spec),
        suites: here.filter((t) => t.describe !== undefined).map((t) => ({ title: t.describe, file, specs: [spec(t)] })),
      };
    }),
  });

interface Asked {
  body: Record<string, unknown>;
  session: string | undefined;
}

const OLD_CAUSES = ['app-bug', 'selector', 'timing', 'data', 'environment', 'dependency', 'covered-by-overlay', 'ambiguous-locator', 'dead-click'];
const NEW_CAUSES = ['unknown', 'expectation', 'guard-blocked', 'incomplete'];

/**
 * A platform that stores every result (a repeat with the same key answers `duplicate` with the stored id) and holds one question a result.
 * It refuses a question as the real one does: a cause outside its list and a text over 500 characters are a 400 that names the field and has
 * no `code`. `causes`: the list it knows. `refuse`: what it answers to every question instead.
 */
function platform({ causes = [...OLD_CAUSES, ...NEW_CAUSES], refuse }: { causes?: string[]; refuse?: { status: number; body: unknown } } = {}) {
  const asked: Asked[] = [];
  const runs: Record<string, unknown>[] = [];
  const stored = new Map<string, string>();
  const waiting = new Set<string>();
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url).replace('https://api.test', '');
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (target === '/v1/runs') {
      runs.push(body);
      return json(201, { run: { id: 'r-1' }, joined: false });
    }
    if (target === '/v1/test-cases/resolve') {
      const keys = (body['keys'] ?? []) as { value: string }[];
      return json(200, { results: keys.map((key) => ({ key, testCaseId: `tc-${key.value}` })) });
    }
    if (target.endsWith('/results')) {
      const results = (body['results'] ?? []) as { resultKey: string }[];
      const items = results.map((r, index) => {
        const held = stored.get(r.resultKey);
        if (held !== undefined) return { index, resultKey: r.resultKey, status: 'duplicate', existingId: held };
        const id = `res-${stored.size + 1}`;
        stored.set(r.resultKey, id);
        return { index, resultKey: r.resultKey, status: 'accepted', id };
      });
      const accepted = items.filter((i) => i.status === 'accepted').length;
      return json(200, { items, counts: { accepted, duplicate: items.length - accepted, conflict: 0, rejected: 0 } });
    }
    if (target === '/v1/review-items/questions') {
      if (refuse !== undefined) return json(refuse.status, refuse.body);
      const wrong = [
        ...(causes.includes(String(body['category'])) ? [] : [`category: Invalid option: expected one of ${causes.map((c) => `"${c}"`).join('|')}`]),
        ...(String(body['text']).length <= 500 ? [] : ['text: Too big: expected string to have <=500 characters']),
        ...('test' in body ? ['(root): Unrecognized key: "test"'] : []),
      ];
      if (wrong.length > 0) return json(400, { error: `validation failed — ${wrong.join('; ')}` });
      const id = String(body['resultId']);
      if (waiting.has(id)) return json(409, { error: 'this result already has a question waiting for an answer', code: 'already_asked' });
      waiting.add(id);
      asked.push({ body, session: (init?.headers as Record<string, string>)['x-plune-session'] });
      return json(201, { id: `q-${asked.length}` });
    }
    return json(200, { run: { id: 'r-1' }, changed: true });
  }) as unknown as typeof fetch;
  return { asked, runs, fetchImpl };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let dir = '';
const lines: string[] = [];
const write = (name: string, text: string): string => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, 'utf8');
  return file;
};
const importWith = (fetchImpl: typeof fetch, repair: string, red: string[], tests = TESTS) =>
  handleRunImport({ apiUrl: 'https://api.test', token: 'tok', fetchImpl, write: (l) => void lines.push(l), key: 'nightly', file: write('report.json', report(red, tests)), repair });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-repair-'));
  lines.length = 0;
  fs.writeFileSync(path.join(dir, 'login.spec.ts'), LOGIN_SPEC, 'utf8');
  for (const marker of ['GITHUB_ACTIONS', 'GITLAB_CI', 'JENKINS_URL']) vi.stubEnv(marker, '');
  vi.stubEnv('PLUNE_FALLBACK', path.join(dir, 'pending.jsonl'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('plune run import --repair', () => {
  const RED = ['signs in', 'places an order', 'opens the menu'];

  it('CLI · run import --repair · three causes → three failure questions with the same categories, one on each red test’s result', async () => {
    const { asked, fetchImpl } = platform();
    const out = await importWith(fetchImpl, THREE, RED);

    expect(asked.map((a) => [a.body['category'], a.body['text']])).toEqual([
      ['selector', 'the button was renamed from Sign in to Log in'],
      ['app-bug', 'the order API answers 500 since the change; the diff does not explain it'],
      ['timing', 'the menu button is still hidden when the test clicks it'],
    ]);
    expect(asked.every((a) => a.body['template'] === 'failure' && a.session === 'cairn-repair-r-1')).toBe(true);
    // Two attempts each, one question each.
    expect(new Set(asked.map((a) => a.body['resultId'])).size).toBe(3);
    const [rename, bug, timing] = asked.map((a) => a.body['actions'] as { kind: string; code?: string; title?: string }[]);
    expect(rename!.map((a) => a.kind)).toEqual(['accept-fix', 'quarantine']);
    expect(rename![0]!.code).toContain(`page.getByRole("button", { name: "Log in" }).click()`);
    expect(rename![0]!.code).toMatch(/^test\("signs in"/);
    expect(rename![0]!.code).not.toContain('Sign in');
    expect(bug).toEqual([{ kind: 'quarantine' }, { kind: 'file-bug', title: 'places an order: the order API answers 500 since the change; the diff does not explain it' }]);
    expect(timing).toEqual([{ kind: 'quarantine' }]);
    expect(out.repair).toEqual({ asked: 3, already: 0, refused: [], notAsked: [] });
    expect(lines).toContain('Cairn repair: 3 failure question(s) asked, 0 already waiting, 0 refused, 0 test(s) not asked about.');
    expect(lines).toContain('A person answers in Plune. To wait for the answers here: plune questions wait --run r-1');
  });

  it('CLI · run import --repair · the run’s meta.repair carries the budget, and the quarantined count when Cairn holds tests', async () => {
    const { runs, fetchImpl } = platform();
    await importWith(fetchImpl, THREE, RED);
    expect((runs[0]!['meta'] as Record<string, unknown>)['repair']).toEqual({ used: 1, max: 1 });

    const held = JSON.parse(fs.readFileSync(THREE, 'utf8')) as Record<string, unknown>;
    const second = platform();
    await importWith(second.fetchImpl, write('held.json', JSON.stringify({ ...held, quarantined: ['opens the menu'] })), RED);
    expect((second.runs[0]!['meta'] as Record<string, unknown>)['repair']).toEqual({ used: 1, max: 1, quarantined: 1 });
  });

  it('CLI · run import --repair · a suite Cairn found down → one question for the run, on the first red test, not one per test', async () => {
    const { asked, runs, fetchImpl } = platform();
    const out = await importWith(fetchImpl, SUITE_DOWN, ['signs in', 'shows the total', 'places an order', 'opens the menu', 'lists the products']);

    expect(asked).toHaveLength(1);
    const reason = '5 of 7 tests failed (≥ 50 %): likely the app is down or the environment is broken — no per-test repair';
    expect(asked[0]!.body).toMatchObject({ template: 'failure', category: 'environment', text: reason, actions: [{ kind: 'file-bug', title: reason }] });
    expect(out.repair?.asked).toBe(1);
    expect((runs[0]!['meta'] as Record<string, unknown>)['repair']).toEqual({ used: 0, max: 1 });
  });

  it('CLI · run import --repair · the same report and repair.json again → no new question, each counted as already waiting', async () => {
    const { asked, fetchImpl } = platform();
    await importWith(fetchImpl, THREE, RED);
    lines.length = 0;
    const again = await importWith(fetchImpl, THREE, RED);

    expect(asked).toHaveLength(3);
    expect(again.repair).toEqual({ asked: 0, already: 3, refused: [], notAsked: [] });
    expect(lines).toContain('Cairn repair: 0 failure question(s) asked, 3 already waiting, 0 refused, 0 test(s) not asked about.');
    expect(lines.filter((l) => l.includes('plune questions wait --run r-1'))).toHaveLength(1);
  });

  it('CLI · run import --repair · a test with no known cause, or with no failed result in the run, is named and not asked about', async () => {
    const { asked, fetchImpl } = platform();
    const doc = JSON.parse(fs.readFileSync(THREE, 'utf8')) as { causes: { test: string; cause: string }[] };
    doc.causes[2]!.cause = 'unknown';
    const out = await importWith(fetchImpl, write('r.json', JSON.stringify(doc)), ['signs in', 'opens the menu']);

    expect(asked.map((a) => a.body['category'])).toEqual(['selector']);
    lines.length = 0;
    await importWith(platform().fetchImpl, write('none.json', JSON.stringify({ ...doc, causes: [] })), ['signs in']);
    expect(lines.join('\n')).not.toContain('plune questions wait');
    expect(out.repair?.notAsked).toEqual(['places an order: no single failed result of this test in the run', 'opens the menu: no known cause']);
  });

  const importShop = (fetchImpl: typeof fetch, repair: string) => importWith(fetchImpl, repair, SHOP.map((t) => t.title), SHOP);
  const kinds = (a: Asked): string[] => (a.body['actions'] as { kind: string }[]).map((x) => x.kind);
  /** The real entry of a red test with no known cause, once for each of these tests, changed by `change`. */
  const unknowns = (titles: string[], change: (evidence: { failedStep?: string; error?: string; tried: string[] }) => object = (e) => e): string => {
    const doc = JSON.parse(fs.readFileSync(EVIDENCE_NO_DIFF, 'utf8')) as { causes: { test: string; cause: string; evidence: { tried: string[] } }[] };
    const one = doc.causes.find((c) => c.cause === 'unknown')!;
    return write('unknowns.json', JSON.stringify({ ...doc, causes: titles.map((test) => ({ ...one, test, evidence: change(one.evidence) })) }));
  };

  it('CLI · run import --repair · an unknown cause with evidence → a question that says how far the test got, the error and what was tried', async () => {
    const { asked, fetchImpl } = platform();
    const out = await importShop(fetchImpl, EVIDENCE_NO_DIFF);

    const question = asked.find((a) => a.body['category'] === 'unknown')!;
    expect(question.body['text']).toBe(
      'Last passed step: open the cart. Failed step: read the total › format the sum. Error: expect(received).toBe(expected) // Object.is equality. ' +
        'The repair: not diagnosed: git diff HEAD~1..HEAD in /work/app: warning: Not a git repository. Use --no-index to compare two paths outside a working tree',
    );
    expect(question.body['actions']).toEqual([
      { kind: 'quarantine' },
      { kind: 'file-bug', title: 'shows the total: expect(received).toBe(expected) // Object.is equality' },
    ]);
    expect(out.repair).toEqual({ asked: 4, already: 0, refused: [], notAsked: [] });
  });

  it('CLI · run import --repair · guard-blocked, expectation and incomplete reach the platform by the same names, each with quarantine', async () => {
    const { asked, fetchImpl } = platform();
    await importShop(fetchImpl, EVIDENCE);

    expect(asked.map((a) => [a.body['category'], a.body['text'], kinds(a)])).toEqual([
      ['guard-blocked', 'the validation sends no order, so the receipt never comes', ['quarantine']],
      ['expectation', 'the cart always says 12 and the test expects 10', ['quarantine']],
      ['incomplete', 'the diff does not touch coupons', ['quarantine']],
      ['timing', 'the diff does not touch the courier', ['quarantine']],
    ]);
  });

  it('CLI · run import --repair · the same report without evidence → the unknown cause is named and not asked about, as before', async () => {
    const { asked, fetchImpl } = platform();
    const out = await importWith(fetchImpl, unknowns(['signs in'], () => undefined as never), ['signs in']);

    expect(asked).toEqual([]);
    expect(out.repair).toEqual({ asked: 0, already: 0, refused: [], notAsked: ['signs in: no known cause'] });
  });

  it('CLI · run import --repair · six unknown causes → five questions, and the sixth is named with the limit', async () => {
    const six = TESTS.slice(0, 6).map((t) => t.title);
    const { asked, fetchImpl } = platform();
    const out = await importWith(fetchImpl, unknowns(six), six);

    expect(asked).toHaveLength(5);
    expect(out.repair).toEqual({ asked: 5, already: 0, refused: [], notAsked: ['searches: no more than 5 questions about unknown causes in one import'] });
    expect(lines).toContain('Cairn repair: 5 failure question(s) asked, 0 already waiting, 0 refused, 1 test(s) not asked about.');
  });

  it('CLI · run import --repair · a platform that does not know the new causes yet → those tests are not asked about, the others are, and the import goes on', async () => {
    const { asked, fetchImpl } = platform({ causes: OLD_CAUSES });
    const out = await importShop(fetchImpl, EVIDENCE_NO_DIFF);

    expect(asked.map((a) => a.body['category'])).toEqual(['timing']);
    expect(out.repair).toEqual({
      asked: 1,
      already: 0,
      refused: [],
      notAsked: ['places an order (guard-blocked)', 'shows the total (unknown)', 'applies a coupon (incomplete)'].map((t) => `${t}: this Plune does not know this cause yet`),
    });
    expect(lines).toContain('Cairn repair: 1 failure question(s) asked, 0 already waiting, 0 refused, 3 test(s) not asked about.');
    expect(lines).toContain('  not asked: shows the total (unknown): this Plune does not know this cause yet');
  });

  it.each([
    ['another field', { error: 'validation failed — actions.0: file-bug names the title of a new bug or the bugId of one the project has - one of the two' }],
    ['a refusal with a code', { error: 'validation failed — category: not for this case', code: 'action_not_for_case' }],
    ['no reason', {}],
  ])('CLI · run import --repair · a 400 about %s stays a refusal with its reason, for a new cause too', async (_what, body) => {
    const { fetchImpl } = platform({ refuse: { status: 400, body } });
    const out = await importWith(fetchImpl, unknowns(['signs in']), ['signs in']);

    expect(out.repair?.notAsked).toEqual([]);
    expect(out.repair?.refused).toEqual([`res-2: 400${'error' in body ? ` — ${body.error}` : ''}`]);
  });

  it('CLI · run import --repair · a 400 about the category of a cause every platform knows stays a refusal', async () => {
    const { fetchImpl } = platform({ causes: [] });
    const out = await importWith(fetchImpl, THREE, ['signs in']);
    expect(out.repair?.refused).toEqual([expect.stringContaining('400 — validation failed — category: ')]);
  });

  it('CLI · run import --repair · secrets are hidden in the text and the bug title before they are cut, and a long text stays within 500 characters', async () => {
    const key = `ghp_${'a1B2'.repeat(9)}`;
    // The cut falls inside the key, wherever a part of the text is cut: a key cut first would no longer look like one.
    for (const pad of [60, 100, 110, 130, 145, 160, 185]) {
      const { asked, fetchImpl } = platform();
      const text = `${'y'.repeat(pad)} ${key} ${'z'.repeat(200)}`;
      await importWith(fetchImpl, unknowns(['signs in'], () => ({ lastPassedStep: text, failedStep: text, error: `Error: ${text}`, tried: [text] })), ['signs in']);
      const sent = JSON.stringify(asked[0]!.body);
      expect(sent).not.toContain('ghp_');
      expect(String(asked[0]!.body['text']).length).toBeLessThanOrEqual(500);
    }
  });

  it('CLI · run import --repair · a token in Cairn’s diagnosis, and the import’s own, are hidden in the question', async () => {
    const { asked, fetchImpl } = platform();
    const doc = JSON.parse(fs.readFileSync(THREE, 'utf8')) as { verdicts: { test: string; diagnosis: string }[] };
    doc.verdicts[1]!.diagnosis = 'the order API refuses Bearer abcdef0123456789 and own-plune-token';
    await handleRunImport({ apiUrl: 'https://api.test', token: 'own-plune-token', fetchImpl, write: () => {}, file: write('report.json', report(RED)), repair: write('secret.json', JSON.stringify(doc)) });
    expect(asked[1]!.body['text']).toBe('the order API refuses Bearer ‹credential› and [redacted]');
    expect(JSON.stringify(asked.map((a) => a.body))).not.toMatch(/abcdef0123456789|own-plune-token/);
  });

  it('CLI · run import --repair · a file that is not Cairn’s repair report refuses the import before anything is sent', async () => {
    const { runs, fetchImpl } = platform();
    await expect(importWith(fetchImpl, write('nope.json', '{"causes": []}'), RED)).rejects.toBeInstanceOf(RunCommandError);
    expect(runs).toHaveLength(0);
  });
});

/** What `cairn automate --validate` wrote in `receipt.json` (0.19.0): the counts, one entry per test, and the tests it held back. */
const RECEIPT = {
  schemaVersion: 1,
  verdict: 'failed',
  planned: 8,
  passed: 4,
  failed: 3,
  incomplete: 1,
  failures: { assertion: 1, timeout: 2 },
  weakPasses: { onRetry: 1, withoutReadBack: 2 },
  tests: [
    { test: 'signs in', status: 'passed' },
    { test: 'places an order', status: 'failed', failureClass: 'timeout' },
  ],
  heldBack: ['opens the menu'],
};
const COUNTS = { verdict: 'failed', planned: 8, passed: 4, failed: 3, incomplete: 1, failures: { assertion: 1, timeout: 2 }, weakPasses: { onRetry: 1, withoutReadBack: 2 } };

describe('plune run import --receipt', () => {
  const metaOf = (run: Record<string, unknown> | undefined) => run!['meta'] as Record<string, unknown>;
  const send = async (files: { receipt?: unknown; repair?: unknown }, file?: string) => {
    const { runs, asked, fetchImpl } = platform();
    await handleRunImport({
      apiUrl: 'https://api.test',
      token: 'tok',
      fetchImpl,
      write: (l) => void lines.push(l),
      file: file ?? write('report.json', report(['signs in'])),
      ...(files.receipt !== undefined ? { receipt: write('receipt.json', JSON.stringify(files.receipt)) } : {}),
      ...(files.repair !== undefined ? { repair: write('repair.json', JSON.stringify(files.repair)) } : {}),
    });
    return { meta: metaOf(runs[0]), asked };
  };
  /** Cairn's repair of `signs in`, applied and run again: `status` is what its evidence says of the second run. */
  const repaired = (status: string | undefined, over: Record<string, unknown> = {}) => {
    const doc = JSON.parse(fs.readFileSync(THREE, 'utf8')) as { causes: { test: string }[] };
    const tried = ['diagnosis against the app diff: drift', 'rename written, login.spec.ts:10: "Sign in" → "Log in"', ...(status === undefined ? [] : [`ran again after the rename: ${status}`])];
    return { ...doc, applied: true, replayed: true, causes: doc.causes.map((c) => (c.test === 'signs in' ? { ...c, evidence: { tried } } : c)), ...over };
  };

  it('CLI · run import --receipt · receipt.json → meta.receipt with the counts only, no test, no version, no unknown key', async () => {
    const { meta } = await send({ receipt: { ...RECEIPT, somethingNew: 7, weakPasses: { ...RECEIPT.weakPasses, somethingNew: 7 } } });
    expect(meta['receipt']).toEqual(COUNTS);
    expect(meta).not.toHaveProperty('usage');
    expect(JSON.stringify(meta)).not.toMatch(/signs in|opens the menu/);
  });

  it('CLI · run import --receipt · a failure class Plune does not know is added to other', async () => {
    const { meta } = await send({ receipt: { ...RECEIPT, failures: { assertion: 1, other: 1, crash: 2, constructor: 1 } } });
    expect((meta['receipt'] as { failures: unknown }).failures).toEqual({ assertion: 1, other: 4 });
  });

  it('CLI · run import --receipt · the receipt key of report.json, with its model cost as meta.usage', async () => {
    const { meta } = await send({ receipt: { schemaVersion: 1, testCases: [{ title: 'x' }], receipt: COUNTS, cost: { perRole: [], totalTokens: 1200, totalCostUsd: 0.034 } } });
    expect(meta['receipt']).toEqual(COUNTS);
    expect(meta['usage']).toEqual({ costUsd: 0.034, tokens: 1200 });
  });

  it('CLI · run import --receipt · an unknown price sends the tokens and no costUsd; no tokens counted sends no usage', async () => {
    const withCost = (totalTokens: number, totalCostUsd: number | null) => send({ receipt: { receipt: COUNTS, cost: { perRole: [], totalTokens, totalCostUsd } } });
    expect((await withCost(1200, null)).meta['usage']).toEqual({ tokens: 1200 });
    expect((await withCost(0, 0)).meta).not.toHaveProperty('usage');
  });

  it('CLI · run import --receipt · the usage an e2e report states stays', async () => {
    const e2e = {
      schemaVersion: 'report-1',
      run: {
        usage: { modelTokens: 10, estimatedCostUsd: 0.5 },
        results: [{ test: { id: 't', title: 'signs in', file: 'a.e2e.ts', target: 'web' }, selected: true, status: 'passed', attempts: [{ attempt: 1, status: 'passed', startedAt: '2026-12-01T10:00:00.000Z', durationMs: 5 }] }],
      },
    };
    const { meta } = await send({ receipt: { receipt: COUNTS, cost: { totalTokens: 1200, totalCostUsd: 0.034 } } }, write('e2e.json', JSON.stringify(e2e)));
    expect(meta['usage']).toEqual({ costUsd: 0.5, tokens: 10 });
  });

  it.each([
    ['no receipt in a report.json', { schemaVersion: 1, testCases: [] }],
    ['a verdict that is none of the three', { ...RECEIPT, verdict: 'green' }],
    ['a count that is not a whole number', { ...RECEIPT, passed: 1.5 }],
    ['a count missing', { ...RECEIPT, planned: undefined }],
    ['a count over the limit of the platform', { ...RECEIPT, planned: 100_001 }],
    ['no weakPasses', { ...RECEIPT, weakPasses: undefined }],
    ['an optional count that is not one', { ...RECEIPT, weakPasses: { onRetry: 0, withoutAssertion: null } }],
    ['a failure class with no count', { ...RECEIPT, failures: { crash: 'two' } }],
  ])('CLI · run import --receipt · %s refuses the import before anything is sent', async (_what, receipt) => {
    const { runs, fetchImpl } = platform();
    const sent = handleRunImport({ apiUrl: 'https://api.test', token: 'tok', fetchImpl, write: () => {}, file: write('report.json', report([])), receipt: write('r.json', JSON.stringify(receipt)) });
    await expect(sent).rejects.toBeInstanceOf(RunCommandError);
    expect(runs).toHaveLength(0);
  });

  it('CLI · run import --receipt --repair · heals: one proposed test however many renames; no re-run → no confirmed', async () => {
    const doc = JSON.parse(fs.readFileSync(THREE, 'utf8')) as { renames: { line: number }[] };
    const { meta } = await send({ receipt: RECEIPT, repair: { ...doc, renames: [...doc.renames, { ...doc.renames[0], line: 12 }] } });
    expect(meta['receipt']).toEqual({ ...COUNTS, heals: { proposed: 1 } });
  });

  it('CLI · run import --receipt --repair · a renamed test that both files show passed when run again is confirmed; one that failed is not', async () => {
    expect((await send({ receipt: RECEIPT, repair: repaired('passed') })).meta['receipt']).toMatchObject({ heals: { proposed: 1, confirmed: 1 } });
    const red = { ...RECEIPT, tests: [{ test: 'signs in', status: 'failed' }] };
    expect((await send({ receipt: red, repair: repaired('failed') })).meta['receipt']).toMatchObject({ heals: { proposed: 1, confirmed: 0 } });
  });

  it.each([
    ['the repair says no re-run', RECEIPT, repaired('passed', { replayed: false })],
    ['the repair says nothing of the second run', RECEIPT, repaired(undefined)],
    ['the receipt does not name the test', { ...RECEIPT, tests: [] }, repaired('passed')],
    ['the two files disagree', RECEIPT, repaired('failed')],
  ])('CLI · run import --receipt --repair · %s → proposed only', async (_what, receipt, repair) => {
    expect(((await send({ receipt, repair })).meta['receipt'] as { heals: unknown }).heals).toEqual({ proposed: 1 });
  });

  it('CLI · run import --receipt --repair · a repair with no list of renames says nothing about heals', async () => {
    expect((await send({ receipt: RECEIPT, repair: repaired('passed', { renames: undefined }) })).meta['receipt']).toEqual(COUNTS);
  });

  it('CLI · run import --repair · accept-fix carries the sha256 of the code the import gives the case, and none once the file holds the fix', async () => {
    const actionOf = (asked: Asked[]) => (asked[0]!.body['actions'] as { kind: string; code: string; baseHash?: string }[])[0]!;
    const base = LOGIN_SPEC.slice(LOGIN_SPEC.indexOf('test("signs in"'), LOGIN_SPEC.lastIndexOf(');\n});') + 1);
    // Windows line ends in the file: the case holds LF, and so does the hash.
    fs.writeFileSync(path.join(dir, 'login.spec.ts'), LOGIN_SPEC.replace(/\n/g, '\r\n'), 'utf8');
    const proposed = actionOf((await send({ repair: JSON.parse(fs.readFileSync(THREE, 'utf8')) })).asked);
    expect(proposed).toMatchObject({ kind: 'accept-fix', baseHash: createHash('sha256').update(base).digest('hex') });
    const written = actionOf((await send({ repair: repaired('passed') })).asked);
    expect(written.kind).toBe('accept-fix');
    expect(written).not.toHaveProperty('baseHash');
  });

  it('CLI · run import --repair · the result of the second run is in the question, however long the diagnosis is', async () => {
    const short = (await send({ repair: repaired('passed') })).asked[0]!.body['text'];
    expect(short).toBe('the button was renamed from Sign in to Log in. Ran again after the rename: passed');
    const long = String((await send({ repair: repaired('failed', { verdicts: [{ test: 'signs in', diagnosis: 'y'.repeat(900) }] }) })).asked[0]!.body['text']);
    expect(long).toHaveLength(500);
    expect(long).toMatch(/y…\. Ran again after the rename: failed$/);
    const evidence = String((await send({ repair: repaired('passed', { verdicts: [] }) })).asked[0]!.body['text']);
    expect(evidence.match(/ran again/gi)).toHaveLength(1);
  });
});
