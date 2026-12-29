import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
 */

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../__tests__/fixtures/cairn-repair');
const THREE = path.join(FIXTURES, 'repair-three-causes.json');
const SUITE_DOWN = path.join(FIXTURES, 'repair-suite-failure.json');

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
const TESTS = [
  { file: 'login.spec.ts', describe: 'login', title: 'signs in', line: 4 },
  { file: 'cart.spec.ts', title: 'shows the total', line: 3 },
  { file: 'checkout.spec.ts', title: 'places an order', line: 3 },
  { file: 'checkout.spec.ts', title: 'opens the menu', line: 9 },
  { file: 'checkout.spec.ts', title: 'lists the products', line: 14 },
  { file: 'checkout.spec.ts', title: 'searches', line: 19 },
  { file: 'checkout.spec.ts', title: 'shows the footer', line: 24 },
];
const report = (red: string[]): string =>
  JSON.stringify({
    config: { rootDir: dir },
    suites: [...new Set(TESTS.map((t) => t.file))].map((file) => {
      const spec = (t: (typeof TESTS)[number]) => ({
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
      const here = TESTS.filter((t) => t.file === file);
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

/** A platform that stores every result (a repeat with the same key answers `duplicate` with the stored id) and holds one question a result. */
function platform() {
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
const importWith = (fetchImpl: typeof fetch, repair: string, red: string[]) =>
  handleRunImport({ apiUrl: 'https://api.test', token: 'tok', fetchImpl, write: (l) => void lines.push(l), key: 'nightly', file: write('report.json', report(red)), repair });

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

  it('CLI · run import --repair · a file that is not Cairn’s repair report refuses the import before anything is sent', async () => {
    const { runs, fetchImpl } = platform();
    await expect(importWith(fetchImpl, write('nope.json', '{"causes": []}'), RED)).rejects.toBeInstanceOf(RunCommandError);
    expect(runs).toHaveLength(0);
  });
});
