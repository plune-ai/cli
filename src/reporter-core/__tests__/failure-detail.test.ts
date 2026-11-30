import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorContextFields, errorContextOf, failureOf, filesOf, repoRootOf, stepTitlesOf, webLink } from '../failure-detail.js';
import type { FailedAttempt } from '../types.js';

/**
 * The failure detail from one normalized attempt. The texts are the ones Playwright 1.63
 * wrote for a trial run (`formatError`: the message, the code frame, the stack's `at` lines), with
 * the machine's paths put under `/repo` and `D:\repo`.
 */

const ESC = '\u001b';
const TEST_FILE = '/repo/e2e/shop.spec.ts';

const TIMEOUT = `${ESC}[31mTest timeout of 1500ms exceeded.${ESC}[39m`;
const WAITING = [
  'Error: apiRequestContext.get: Request context disposed.',
  'Call log:',
  `${ESC}[2m  - → GET http://127.0.0.1:53737/total${ESC}[22m`,
  '',
  '',
  '   at helpers.ts:14',
  '',
  '  13 | export async function readTotal(request: APIRequestContext, url: string): Promise<void> {',
  '> 14 |   await request.get(url);',
  '     |                 ^',
  '  15 | }',
  '    at readTotal (/repo/e2e/helpers.ts:14:17)',
  '    at /repo/e2e/shop.spec.ts:12:13',
  '    at /repo/e2e/shop.spec.ts:11:5',
].join('\n');
const SOFT = (label: string, line: number, column: number) =>
  [
    `Error: ${label}`,
    '',
    `${ESC}[2mexpect(${ESC}[22m${ESC}[31mreceived${ESC}[39m${ESC}[2m).${ESC}[22mtoBe${ESC}[2m(${ESC}[22m${ESC}[32mexpected${ESC}[39m${ESC}[2m) // Object.is equality${ESC}[22m`,
    '',
    `> ${line} |       expect.soft(1, '${label}').toBe(2);`,
    `    at /repo/e2e/shop.spec.ts:${line}:${column}`,
    '    at /repo/e2e/shop.spec.ts:22:5',
  ].join('\n');
const FIXTURE = [
  'Error: no test account in this environment',
  '',
  '   at helpers.ts:20',
  '',
  "> 20 |     throw new Error('no test account in this environment');",
  '    at Object.account (/repo/e2e/helpers.ts:20:11)',
].join('\n');

const attempt = (over: Partial<FailedAttempt> = {}): FailedAttempt => ({
  status: 'failed',
  errors: [{ text: SOFT('the first total', 23, 41), location: { file: '/repo/e2e/shop.spec.ts', line: 23, column: 41 } }],
  steps: [],
  attachments: [],
  testFile: TEST_FILE,
  repoRoot: '/repo',
  ...over,
});

describe('failureOf — the headline (AC-01, AC-01c)', () => {
  it('is the first non-empty line of the first error, without colour codes', () => {
    const failure = failureOf(attempt({ errors: [{ text: `\n  ${ESC}[31mError: boom${ESC}[39m\nmore` }] }));
    expect(failure?.headline).toBe('Error: boom');
  });

  it('on a test timeout is the waiting action’s, and the place is the test line that called the helper (AC-01c, AC-02)', () => {
    const failure = failureOf(
      attempt({
        status: 'timedOut',
        errors: [{ text: TIMEOUT }, { text: WAITING, location: { file: '/repo/e2e/helpers.ts', line: 14, column: 17 } }],
      }),
    );
    expect(failure?.headline).toBe('Error: apiRequestContext.get: Request context disposed.');
    expect(failure?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 12, column: 13 });
  });

  it('on a test timeout with no error after it is the timeout itself', () => {
    expect(failureOf(attempt({ status: 'timedOut', errors: [{ text: TIMEOUT }] }))?.headline).toBe('Test timeout of 1500ms exceeded.');
  });

  it('is not cut — the platform bounds it after its own cleaning', () => {
    const long = `Error: ${'x'.repeat(5000)}`;
    expect(failureOf(attempt({ errors: [{ text: long }] }))?.headline).toBe(long);
  });

  // The messages are Playwright 1.63's own: a missing snapshot, a missing browser.
  it('names the repository and the home folder as the text does, never this machine’s paths (AC-05)', () => {
    const snapshot = "Error: A snapshot doesn't exist at /home/ci-user/shop/e2e/__snapshots__/cart-1.png, writing actual.";
    const failure = failureOf(attempt({ errors: [{ text: snapshot }], testFile: '/home/ci-user/shop/e2e/cart.spec.ts', repoRoot: '/home/ci-user/shop' }), '/home/ci-user');
    expect(failure?.headline).toBe("Error: A snapshot doesn't exist at e2e/__snapshots__/cart-1.png, writing actual.");

    const browser = `${ESC}[31mError: browserType.launch: Executable doesn't exist at /Users/alice/Library/Caches/ms-playwright/chromium-1187/chrome-mac/Chromium${ESC}[39m`;
    expect(failureOf(attempt({ errors: [{ text: browser }] }), '/Users/alice')?.headline).toBe(
      "Error: browserType.launch: Executable doesn't exist at ~/Library/Caches/ms-playwright/chromium-1187/chrome-mac/Chromium",
    );
    expect(failureOf(attempt({ errors: [{ text: browser }], repoRoot: undefined }), '/home/ci-user')?.headline).toBe(
      "Error: browserType.launch: Executable doesn't exist at ~/Library/Caches/ms-playwright/chromium-1187/chrome-mac/Chromium",
    );
  });

  it('is left out whole when its line is longer than the text may be — never cut', () => {
    const failure = failureOf(attempt({ errors: [{ text: `Error: ${'x'.repeat(512 * 1024)}\n    at /repo/e2e/shop.spec.ts:4:2` }] }), '/home/ci-user');
    expect(failure).not.toHaveProperty('headline');
    expect(failure?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 4, column: 2 });
    // Measured as the batch carries it: 300 000 quotes are 600 000 bytes of JSON.
    const quoted = failureOf(attempt({ errors: [{ text: `Error: ${'"'.repeat(300_000)}\n    at /repo/e2e/shop.spec.ts:4:2` }] }), '/home/ci-user');
    expect(quoted?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 4, column: 2 });
    expect(quoted).not.toHaveProperty('headline');
  });

  // The text keeps its first line, so a long headline travelled twice and made the worst result heavier
  // than 15 fit in a batch. The platform keeps 300 characters of it; past 8 KB as a batch carries it,
  // the headline is left out whole and the dashboard shows the text's first line instead.
  it('is left out whole past 8 KB as a batch carries it, while the text keeps the line (AC-15)', () => {
    const first = `Error: ${'x'.repeat(20_000)}`;
    const long = attempt({ errors: [{ text: [first, '    at /repo/e2e/shop.spec.ts:4:2', ...Array.from({ length: 5_000 }, () => 'y'.repeat(99))].join('\n') }] });
    expect(failureOf(long, '/home/ci-user')).not.toHaveProperty('headline');
    expect(failureOf(long, '/home/ci-user')?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 4, column: 2 });
    expect(errorContextOf(long, '/home/ci-user').startsWith(`${first}\n`)).toBe(true);

    const headlineOf = (text: string) => failureOf(attempt({ errors: [{ text: `${text}\n    at /repo/e2e/shop.spec.ts:4:2` }] }), '/home/ci-user')?.headline;
    expect(headlineOf(`Error: ${'x'.repeat(8 * 1024 - 7)}`)).toBe(`Error: ${'x'.repeat(8 * 1024 - 7)}`);
    expect(headlineOf(`Error: ${'x'.repeat(8 * 1024 - 6)}`)).toBeUndefined();
    // 5 000 quotes are 5 007 characters and 10 007 bytes in the batch.
    expect(headlineOf(`Error: ${'"'.repeat(5_000)}`)).toBeUndefined();
  });
});

describe('failureOf — the chain of declared steps (AC-02, AC-02c, AC-03)', () => {
  it('runs from the outermost declared step to the one that failed', () => {
    const failure = failureOf(
      attempt({
        steps: [
          { title: 'Open the basket', failed: false, steps: [] },
          { title: 'Pay', failed: true, steps: [{ title: 'Check the totals', failed: true, steps: [] }] },
        ],
      }),
    );
    expect(failure?.steps).toEqual(['Pay', 'Check the totals']);
  });

  it('follows the first failed step where two failed side by side', () => {
    const failure = failureOf(
      attempt({
        steps: [{ title: 'Pay', failed: true, steps: [{ title: 'Card', failed: true, steps: [] }, { title: 'Receipt', failed: true, steps: [] }] }],
      }),
    );
    expect(failure?.steps).toEqual(['Pay', 'Card']);
  });

  it('is absent for a test with no declared steps (AC-03)', () => {
    expect(failureOf(attempt())).not.toHaveProperty('steps');
  });

  it('is absent when the failure came from a fixture in another file, and the place is where it was thrown (AC-02c)', () => {
    const failure = failureOf(
      attempt({
        errors: [{ text: FIXTURE, location: { file: '/repo/e2e/helpers.ts', line: 20, column: 11 } }],
        steps: [{ title: 'Pay', failed: false, steps: [] }],
      }),
    );
    expect(failure).not.toHaveProperty('steps');
    expect(failure?.location).toEqual({ file: 'e2e/helpers.ts', line: 20, column: 11 });
  });
});

describe('stepTitlesOf — the steps a passed attempt ran', () => {
  const steps = [
    { title: 'Open the Account menu', failed: false, steps: [{ title: 'Wait for the menu', failed: false, steps: [] }] },
    { title: '  ', failed: false, steps: [] },
    { title: ' Choose «Sign out» ', failed: false, steps: [] },
  ];

  it('are the top-level titles in order, trimmed, the empty ones left out', () => {
    expect(stepTitlesOf({ status: 'passed', steps })).toEqual(['Open the Account menu', 'Choose «Sign out»']);
  });

  it('are absent for an attempt that did not pass, and for one with no declared steps', () => {
    expect(stepTitlesOf({ status: 'failed', steps })).toBeUndefined();
    expect(stepTitlesOf({ status: 'timedOut', steps })).toBeUndefined();
    expect(stepTitlesOf({ status: 'passed', steps: [] })).toBeUndefined();
  });
});

describe('failureOf — the place (AC-02, AC-05, AC-07)', () => {
  it('is the first frame in the test file itself', () => {
    expect(failureOf(attempt())?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 23, column: 41 });
  });

  it('is posix and from the repository root on a Windows machine (AC-05)', () => {
    const failure = failureOf(
      attempt({
        errors: [{ text: 'Error: boom\n    at D:\\repo\\e2e\\shop.spec.ts:12:13' }],
        testFile: 'D:\\repo\\e2e\\shop.spec.ts',
        repoRoot: 'd:\\repo',
      }),
    );
    expect(failure?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 12, column: 13 });
  });

  it('reads a frame written as a file URL', () => {
    const failure = failureOf(attempt({ errors: [{ text: 'Error: boom\n    at file:///repo/e2e/shop.spec.ts:7:3' }] }));
    expect(failure?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 7, column: 3 });
  });

  it('without the runner’s place is the first frame outside node_modules, where Playwright puts it', () => {
    const text = ['Error: boom', '    at x (/repo/node_modules/lib/index.js:1:1)', '    at helper (/repo/e2e/helpers.ts:5:7)'].join('\n');
    expect(failureOf(attempt({ errors: [{ text }] }))?.location).toEqual({ file: 'e2e/helpers.ts', line: 5, column: 7 });
  });

  it('is absent for a file outside the repository — the rest of the detail still goes (AC-07)', () => {
    const failure = failureOf(
      attempt({
        errors: [{ text: 'Error: boom', location: { file: '/home/ci-user/lib/x.ts', line: 3 } }],
        attachments: [{ name: 'screenshot', contentType: 'image/png', path: '/repo/test-results/a/test-failed-1.png' }],
      }),
    );
    expect(failure).not.toHaveProperty('location');
    expect(failure?.headline).toBe('Error: boom');
    expect(failure?.artifacts).toEqual([{ name: 'screenshot', contentType: 'image/png' }]);
  });

  it('is absent on line 0, and a column below 1 is dropped (AC-07)', () => {
    expect(failureOf(attempt({ errors: [{ text: 'Error: boom', location: { file: TEST_FILE, line: 0 } }] }))).not.toHaveProperty('location');
    expect(failureOf(attempt({ errors: [{ text: 'Error: boom', location: { file: TEST_FILE, line: 4, column: 0 } }] }))?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 4 });
  });

  it('is absent when the repository root is unknown — a report from another machine', () => {
    expect(failureOf(attempt({ repoRoot: undefined }))).not.toHaveProperty('location');
  });

  // The frame pattern retries from every " (" of a line that opens like a frame, which
  // is quadratic in its length — 180 ms at 20 000, on the runner's own thread. Escalated in one test,
  // so a worse regression fails at the small size instead of hanging at the large one.
  it('passes over a line too long to be a frame, in time that does not grow with its square', () => {
    for (const n of [5_000, 50_000]) {
      const text = `Error: boom\n    at ${' (x'.repeat(n)}\n    at /repo/e2e/shop.spec.ts:4:2`;
      const started = performance.now();
      const failure = failureOf(attempt({ errors: [{ text }] }), '/home/ci-user');
      expect(performance.now() - started).toBeLessThan(100);
      expect(failure?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 4, column: 2 });
    }
  });

  it('reads a frame whose file URL has a broken escape as it is, and still finds the place', () => {
    const text = 'Error: boom\n    at file:///repo/e2e/%E0%A4%A.spec.ts:3:1\n    at /repo/e2e/shop.spec.ts:4:2';
    expect(() => failureOf(attempt({ errors: [{ text }] }), '/home/ci-user')).not.toThrow();
    expect(failureOf(attempt({ errors: [{ text }] }), '/home/ci-user')?.location).toEqual({ file: 'e2e/shop.spec.ts', line: 4, column: 2 });
  });

  it('is absent for a path the platform would refuse, rather than costing the batch', () => {
    const failure = failureOf(attempt({ errors: [{ text: 'Error: boom', location: { file: '/repo/~tmp/x.spec.ts', line: 2 } }] }));
    expect(failure).not.toHaveProperty('location');
  });
});

describe('failureOf — what the runner kept, and the CI run (AC-04, AC-05)', () => {
  it('names the files the attempt kept, without the internal ones, the metadata or bodies with no file', () => {
    const failure = failureOf(
      attempt({
        attachments: [
          { name: 'screenshot', contentType: 'image/png', path: '/repo/test-results/a/test-failed-1.png' },
          { name: '_internal', contentType: 'text/plain', path: '/repo/test-results/a/x.txt' },
          { name: 'plune', contentType: 'application/plune.metadata+json', path: '/repo/test-results/a/m.json' },
          { name: 'plune-findings', contentType: 'application/plune.findings+json', path: '/repo/test-results/a/f.json' },
          { name: 'note', contentType: 'text/plain' },
          { name: 'api-response', contentType: 'application/json', body: Buffer.from('{}') },
          { name: '', path: '/repo/test-results/a/unnamed.bin' },
          { name: 'trace', path: '/repo/test-results/a/trace.zip' },
        ],
      }),
    );
    expect(failure?.artifacts).toEqual([{ name: 'screenshot', contentType: 'image/png' }, { name: 'trace' }]);
  });

  // `testInfo.attach(file, { path: file })` names the attachment by its absolute path.
  it('names an attachment named by its path by the file alone — no folder of this machine (AC-05)', () => {
    const failure = failureOf(
      attempt({
        attachments: [
          { name: 'C:\\Users\\alice\\shop\\shot.png', contentType: 'image/png', path: 'C:\\Users\\alice\\shop\\test-results\\a\\shot.png' },
          { name: '/home/ci-user/shop/report.html', contentType: 'text/html', path: '/repo/test-results/a/report.html' },
          { name: 'file:///Users/alice/trace.zip', path: '/repo/test-results/a/trace.zip' },
          { name: '~/shots/after.png', contentType: 'image/png', path: '/repo/test-results/a/after.png' },
          { name: 'checkout page', contentType: 'image/png', path: '/repo/test-results/a/p.png' },
        ],
      }),
    );
    expect(failure?.artifacts).toEqual([
      { name: 'shot.png', contentType: 'image/png' },
      { name: 'report.html', contentType: 'text/html' },
      { name: 'trace.zip' },
      { name: 'after.png', contentType: 'image/png' },
      { name: 'checkout page', contentType: 'image/png' },
    ]);
  });

  // The platform refuses an empty type, and with it the whole batch.
  it('sends no type for an attachment whose type is empty (AC-07)', () => {
    expect(failureOf(attempt({ attachments: [{ name: 'log', contentType: '', path: '/repo/test-results/a/log.txt' }] }))?.artifacts).toEqual([{ name: 'log' }]);
  });

  it('keeps an http(s) build link, and nothing else is a link (AC-04, AC-05)', () => {
    expect(failureOf(attempt({ buildHref: 'https://github.com/acme/shop/actions/runs/42' }))?.ciUrl).toBe('https://github.com/acme/shop/actions/runs/42');
    for (const href of ['file:///home/ci-user/report', 'javascript:alert(1)', 'https://', 'not a link']) {
      expect(failureOf(attempt({ buildHref: href }))).not.toHaveProperty('ciUrl');
    }
  });

  // `new URL` mends these into https, the platform's check does not — and a link it
  // refuses costs the run's start or the whole batch (contracts/cli.md §1 promises no link instead).
  it.each([
    'https:/github.com/acme/shop/actions/runs/42',
    'https:github.com/acme/shop/actions/runs/42',
    'https:\\\\github.com\\acme\\shop',
    '\u0001https://github.com/acme/shop/actions/runs/42',
  ])('is no link for %j, which the platform would refuse (AC-07b)', (href) => {
    expect(webLink(href)).toBeUndefined();
    expect(failureOf(attempt({ buildHref: href }))).not.toHaveProperty('ciUrl');
  });

  // The platform trims this one and takes it; the link is still sent only as written
  // (contracts/cli.md §1), so a value the report did not start with a scheme stays no link.
  it('is no link for one with a space in front, which the platform would trim', () => {
    expect(webLink(' https://github.com/acme/shop/actions/runs/42')).toBeUndefined();
  });

  it('keeps a link whose scheme is in capitals, as the platform does', () => {
    expect(webLink('HTTPS://github.com/acme/shop/actions/runs/42')).toBe('HTTPS://github.com/acme/shop/actions/runs/42');
  });

  it('is nothing at all when there is nothing to say', () => {
    expect(failureOf(attempt({ errors: [], repoRoot: undefined }))).toBeUndefined();
  });
});

describe('repoRootOf — the nearest .git above the runner’s root dir', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('finds a .git folder, and a .git file as a worktree has', () => {
    dir = mkdtempSync(join(tmpdir(), 'plune-root-'));
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    mkdirSync(join(dir, 'repo', 'e2e', 'tests'), { recursive: true });
    expect(repoRootOf(join(dir, 'repo', 'e2e', 'tests'))).toBe(join(dir, 'repo'));
    mkdirSync(join(dir, 'wt', 'e2e'), { recursive: true });
    writeFileSync(join(dir, 'wt', '.git'), 'gitdir: /elsewhere\n');
    expect(repoRootOf(join(dir, 'wt', 'e2e'))).toBe(join(dir, 'wt'));
  });

  it('is undefined when no .git is above', () => {
    dir = mkdtempSync(join(tmpdir(), 'plune-root-'));
    expect(repoRootOf(join(dir, 'nowhere'), dir)).toBeUndefined();
  });
});

describe('errorContextOf — the text of every error (AC-01, AC-01c, AC-05, AC-15)', () => {
  const HOME = '/home/ci-user';
  const LIMIT = 512 * 1024;
  const MARKER = /^…\[omitted (\d+) lines\]…$/;

  it('holds every error of the attempt in order, with no escape character left', () => {
    const text = errorContextOf(
      attempt({ errors: [{ text: SOFT('the first total', 23, 41) }, { text: SOFT('the second total', 24, 41) }, { text: `${ESC}[31mstray${ESC}` }] }),
      HOME,
    );
    const first = text.indexOf('Error: the first total');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Error: the second total')).toBeGreaterThan(first);
    expect(text).toContain('    at e2e/shop.spec.ts:22:5\n\nError: the second total');
    expect(text).toContain('expect(received).toBe(expected) // Object.is equality');
    expect(text).toContain('stray');
    expect(text).not.toContain(ESC);
  });

  it('is empty when no error has a text', () => {
    expect(errorContextOf(attempt({ errors: [{ text: '' }, { text: 'Error: boom' }, { text: '' }] }), HOME)).toBe('Error: boom');
    expect(errorContextOf(attempt({ errors: [{ text: '' }, { text: '' }] }), HOME)).toBe('');
  });

  it('writes the repository as relative paths and the home folder as ~ (AC-05)', () => {
    const text = errorContextOf(
      attempt({
        errors: [
          {
            text: [
              'Error: boom',
              '    at /home/ci-user/shop/e2e/shop.spec.ts:12:13',
              '    at /home/ci-user/.cache/ms-playwright/x.js:1:1',
              '    at file:///home/ci-user/shop/e2e/helpers.ts:3:5',
              '    at /home/ci-user/shop2/other.ts:9:9',
            ].join('\n'),
          },
        ],
        testFile: '/home/ci-user/shop/e2e/shop.spec.ts',
        repoRoot: '/home/ci-user/shop',
      }),
      HOME,
    );
    expect(text).toBe(
      ['Error: boom', '    at e2e/shop.spec.ts:12:13', '    at ~/.cache/ms-playwright/x.js:1:1', '    at e2e/helpers.ts:3:5', '    at ~/shop2/other.ts:9:9'].join('\n'),
    );
    expect(errorContextOf(attempt({ errors: [{ text: 'at /home/ci-user/.cache/x.js:1:1' }] }), '/home/ci-user/')).toBe('at ~/.cache/x.js:1:1');
  });

  it('with a root rewrites only this machine’s folders — a sibling, or a path that is the test’s own data, stays', () => {
    const text = errorContextOf(
      attempt({
        errors: [{ text: ['at /srv/ci/repo/c.ts:3:3', 'at /srv/ci/repo2/a.ts:1:1', 'at /srv/ci-cache/b.ts:2:2', 'Expected: "/home/bob/report.txt"'].join('\n') }],
        repoRoot: '/srv/ci/repo',
      }),
      '/srv/ci',
    );
    expect(text).toBe(['at c.ts:3:3', 'at ~/repo2/a.ts:1:1', 'at /srv/ci-cache/b.ts:2:2', 'Expected: "/home/bob/report.txt"'].join('\n'));
  });

  // A root of one segment is a word an address can hold too.
  it('rewrites a root or a home only where a path starts — never inside an address (AC-01)', () => {
    const lines = [
      'Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/app/login',
      '    at /app/e2e/shop.spec.ts:3:1',
      'navigating to "http://localhost/root", waiting until "load"',
      '    at file:///app/e2e/helpers.ts:5:7',
      'PATH=/usr/bin:/root/.local/bin',
    ];
    const text = errorContextOf(attempt({ errors: [{ text: lines.join('\n') }], testFile: '/app/e2e/shop.spec.ts', repoRoot: '/app' }), '/root');
    expect(text).toBe(
      [
        'Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/app/login',
        '    at e2e/shop.spec.ts:3:1',
        'navigating to "http://localhost/root", waiting until "load"',
        '    at e2e/helpers.ts:5:7',
        'PATH=/usr/bin:~/.local/bin',
      ].join('\n'),
    );
  });

  // After a scheme's `//` the host is not a path, even when it is named as the root
  // or the home is — a compose service `app` beside `WORKDIR /app`, say.
  it('leaves an address alone whose host is named as the root or the home (AC-01)', () => {
    const lines = [
      'Error: page.goto: net::ERR_NAME_NOT_RESOLVED at http://app/login',
      'navigating to "http://app/", waiting until "load"',
      'GET http://root/health',
      '    at /app/e2e/shop.spec.ts:3:1',
      '    at file:///app/e2e/helpers.ts:5:7',
    ];
    const text = errorContextOf(attempt({ errors: [{ text: lines.join('\n') }], testFile: '/app/e2e/shop.spec.ts', repoRoot: '/app' }), '/root');
    expect(text).toBe([...lines.slice(0, 3), '    at e2e/shop.spec.ts:3:1', '    at e2e/helpers.ts:5:7'].join('\n'));
  });

  // PHP's JSON escapes every slash — `\/Users\/alice\/…` — and a path printed that way
  // names the machine all the same; after an escaped scheme's `\/\/` the host still stays.
  it('rewrites a path whose slashes are escaped, as PHP writes JSON — an address stays whole (AC-01, AC-05)', () => {
    const of = (text: string, repoRoot: string | undefined, home: string): string => errorContextOf(attempt({ errors: [{ text }], repoRoot }), home);
    expect(
      of(
        String.raw`{"file":"\/Users\/alice\/shop\/vendor\/x.php","home":"\/Users\/alice\/.composer","at":"file:\/\/\/Users\/alice\/shop\/e2e\/a.ts"}`,
        '/Users/alice/shop',
        '/Users/alice',
      ),
    ).toBe(String.raw`{"file":"vendor\/x.php","home":"~\/.composer","at":"e2e\/a.ts"}`);
    expect(of(String.raw`"\\/app\\/e2e" at http:\/\/app\/login and http:\\/\\/app\\/login`, '/app', '/root')).toBe(
      String.raw`"e2e" at http:\/\/app\/login and http:\\/\\/app\\/login`,
    );
    expect(of(String.raw`"\/home\/bob\/report.txt" "file:\/\/\/Users\/carol\/x"`, undefined, HOME)).toBe(String.raw`"~\/report.txt" "~\/x"`);
  });

  // An escaped slash is a run of backslashes and one slash: a path starts only where no backslash is
  // before it, so a run with no slash after it is passed over once, not once per backslash. Escalated
  // as F6's is, so a worse regression fails at the small size instead of hanging at the large one.
  it('passes over runs of backslashes and escaped slashes in time that does not grow with their square', () => {
    for (const n of [20_000, 200_000]) {
      const text = `"${'\\'.repeat(n)}x" file:${'\\/'.repeat(n)}x`;
      for (const repoRoot of ['/Users/alice/shop', undefined]) {
        const started = performance.now();
        errorContextOf(attempt({ errors: [{ text }], repoRoot }), '/Users/alice');
        expect(performance.now() - started).toBeLessThan(100);
      }
    }
  });

  // Every path form a round of the review raised, as it reads now. The C1 fix broke
  // forms 0.14.1 had read before a posix root or home: escaped slashes (C6) and webpack's `///` (C9) read
  // again; another scheme's `////` and a scheme in capitals stay a ceiling (C11). Only a later review saw
  // each; this table is that review. Beside a row 0.14.1 read otherwise: what 0.14.1 made of it. A row
  // marked as a ceiling keeps what 0.14.1 already did to that form or to its plain twin; it is not a goal
  // (C12).
  const PATH_FORMS: [text: string, repoRoot: string | undefined, home: string, expected: string][] = [
  // escaped slashes, as PHP writes JSON
  ["{\"file\":\"\\/Users\\/alice\\/shop\\/vendor\\/x.php\",\"home\":\"\\/Users\\/alice\\/.composer\"}", "/Users/alice/shop", "/Users/alice", "{\"file\":\"vendor\\/x.php\",\"home\":\"~\\/.composer\"}"],
  ["\"\\/app\\/e2e\\/data.json\"", "/app", "/root", "\"e2e\\/data.json\""],
  [" \\/app\\/e2e", "/app", "/root", " e2e"],
  ["\"\\\\/app\\\\/e2e\"", "/app", "/root", "\"e2e\""],
  ["\"\\\\\\/app\\\\\\/e2e\"", "/app", "/root", "\"e2e\""],
  ["x\\/app\\/y", "/app", "/root", "x\\/app\\/y"],
  // 0.14.1: "\"file:e2e\\/a.ts\""
  ["\"file:\\/\\/\\/app\\/e2e\\/a.ts\"", "/app", "/root", "\"e2e\\/a.ts\""],
  // 0.14.1: "file:e2e\\/x.ts and file:~\\/.npm"
  ["file:\\/\\/\\/Users\\/alice\\/shop\\/e2e\\/x.ts and file:\\/\\/\\/Users\\/alice\\/.npm", "/Users/alice/shop", "/Users/alice", "e2e\\/x.ts and ~\\/.npm"],
  ["\"\\/home\\/runner\\/work\\/shop\\/shop\\/e2e\"", "/home/runner/work/shop/shop", "/home/runner", "\"e2e\""],
  // 0.14.1: "\"\\/home\\/bob\\/x\""
  ["\"\\/home\\/bob\\/x\"", undefined, "/home/ci", "\"~\\/x\""],
  // 0.14.1: "\"file:\\/\\/\\/Users\\/carol\\/x\""
  ["\"file:\\/\\/\\/Users\\/carol\\/x\"", undefined, "/home/ci", "\"~\\/x\""],
  // 0.14.1: "\"\\/homer\\/x\" \"\\/home\\/\" \"\\\\\\\\/home\\\\\\\\/bob\\\\\\\\/x\""
  ["\"\\/homer\\/x\" \"\\/home\\/\" \"\\\\\\\\/home\\\\\\\\/bob\\\\\\\\/x\"", undefined, "/home/ci", "\"\\/homer\\/x\" \"\\/home\\/\" \"~\\\\\\\\/x\""],
  // 0.14.1: "\"~/x\" \"file://\\/home\\/bob\""
  ["\"file:///home/bob/x\" \"file://\\/home\\/bob\"", undefined, "/home/ci", "\"~/x\" \"~\""],
  // an address whose host is named like the root or the home (C1)
  // 0.14.1: "page.goto: at http:login"
  ["page.goto: at http://app/login", "/app", "/root", "page.goto: at http://app/login"],
  // 0.14.1: "navigating to \"http:\""
  ["navigating to \"http://app/\"", "/app", "/root", "navigating to \"http://app/\""],
  // 0.14.1: "GET http:~/health"
  ["GET http://root/health", "/app", "/root", "GET http://root/health"],
  // 0.14.1: "\"url\":\"http:login\""
  ["\"url\":\"http:\\/\\/app\\/login\"", "/app", "/root", "\"url\":\"http:\\/\\/app\\/login\""],
  // 0.14.1: "\"url\":\"http:login\""
  ["\"url\":\"http:\\\\/\\\\/app\\\\/login\"", "/app", "/root", "\"url\":\"http:\\\\/\\\\/app\\\\/login\""],
  ["https:\\/\\/example.com\\/app\\/login", "/app", "/root", "https:\\/\\/example.com\\/app\\/login"],
  ["\"url\":\"http:\\/\\/localhost:3000\\/app\\/login\"", "/app", "/root", "\"url\":\"http:\\/\\/localhost:3000\\/app\\/login\""],
  ["http://localhost:3000/app/login", "/app", "/root", "http://localhost:3000/app/login"],
  // 0.14.1: "file:x"
  ["file://app/x", "/app", "/root", "file://app/x"],
  ["http://h/home/bob http:\\/\\/h\\/home\\/bob", undefined, "/home/ci", "http://h/home/bob http:\\/\\/h\\/home\\/bob"],
  // a source map of webpack (C9)
  // 0.14.1: "    at Foo (webpack:src/Foo.tsx:12:5)"
  ["    at Foo (webpack:///Users/alice/shop/src/Foo.tsx:12:5)", "/Users/alice/shop", "/Users/alice", "    at Foo (src/Foo.tsx:12:5)"],
  // 0.14.1: "    at Foo (webpack:src/Foo.tsx:12:5)"
  ["    at Foo (webpack:////Users/alice/shop/src/Foo.tsx:12:5)", "/Users/alice/shop", "/Users/alice", "    at Foo (src/Foo.tsx:12:5)"],
  // 0.14.1: "    at webpack:~/.nvm/x.js:1:1"
  ["    at webpack:///Users/alice/.nvm/x.js:1:1", "/Users/alice/shop", "/Users/alice", "    at ~/.nvm/x.js:1:1"],
  // 0.14.1: "source: webpack-internal:src/a.js"
  ["source: webpack-internal:///home/bob/shop/src/a.js", "/home/bob/shop", "/home/bob", "source: src/a.js"],
  // 0.14.1: "webpack:x.ts"
  ["webpack:///app/x.ts", "/app", "/root", "x.ts"],
  // 0.14.1: "at http:login and webpack:./src/x.ts and sqlite:db.sqlite"
  ["at http://app/login and webpack://app/./src/x.ts and sqlite:///app/db.sqlite", "/app", "/root", "at http://app/login and webpack://app/./src/x.ts and sqlite:///app/db.sqlite"],
  // 0.14.1: "at webpack:///home/bob/shop/src/a.js and webpack-internal:///Users/carol/x.js"
  ["at webpack:///home/bob/shop/src/a.js and webpack-internal:///Users/carol/x.js", undefined, "/home/ci", "at ~/shop/src/a.js and ~/x.js"],
  // the plain forms
  ["    at /app/e2e/shop.spec.ts:3:1", "/app", "/root", "    at e2e/shop.spec.ts:3:1"],
  ["    at file:///app/e2e/helpers.ts:5:7", "/app", "/root", "    at e2e/helpers.ts:5:7"],
  ["(/app//e2e/x.ts:1:1)", "/app", "/root", "(e2e/x.ts:1:1)"],
  ["PATH=/usr/bin:/root/.local/bin", "/app", "/root", "PATH=/usr/bin:~/.local/bin"],
  ["'/app/login'", "/app", "/root", "'login'"],
  ["Expected: \"/app/login\"", "/app", "/root", "Expected: \"login\""],
  // 0.14.1: "Expected pattern: login/"
  ["Expected pattern: /\\/app\\/login/", "/app", "/root", "Expected pattern: /\\/app\\/login/"],
  ["new RegExp('\\\\/app\\\\/login')", "/app", "/root", "new RegExp('login')"],
  // 0.14.1: "C:x"
  ["C:\\app\\x", "/app", "/root", "C:\\app\\x"],
  ["url(/app/img.png)", "/app", "/root", "url(img.png)"],
  ["-/app/e2e ~/app/e2e ../app/e2e", "/app", "/root", "-/app/e2e ~/app/e2e ../app/e2e"],
  ["\"\\/root\\/.cache\" \"\\/rootfs\\/x\" \"\\/root\"", "/app", "/root", "\"~\\/.cache\" \"\\/rootfs\\/x\" \"~\""],
  ["at /Users/alice/shop/e2e/a.ts:1:1 and /Users/alice/.cache/x", "/Users/alice/shop", "/Users/alice", "at e2e/a.ts:1:1 and ~/.cache/x"],
  ["file:///Users/alice/shop/e2e/x.ts", "/Users/alice/shop", "/Users/alice", "e2e/x.ts"],
  ["/Users/alice.bak/x", "/Users/alice/shop", "/Users/alice", "/Users/alice.bak/x"],
  ["\"\\/Users\\/alice2\\/x\"", "/Users/alice/shop", "/Users/alice", "\"\\/Users\\/alice2\\/x\""],
  ["at file:///home/runner/work/shop/shop/e2e/a.ts:1:1", "/home/runner/work/shop/shop", "/home/runner", "at e2e/a.ts:1:1"],
  ["at D:\\a\\shop\\e2e\\x.spec.ts:1:1 and C:\\Users\\alice\\AppData\\x", "D:\\a\\shop", "C:\\Users\\alice", "at e2e\\x.spec.ts:1:1 and ~\\AppData\\x"],
  ["\"D:\\\\a\\\\shop\\\\e2e\\\\data.json\" \"C:\\\\Users\\\\alice\\\\x\"", "D:\\a\\shop", "C:\\Users\\alice", "\"e2e\\\\data.json\" \"~\\\\x\""],
  ["at file:///D:/a/shop/e2e/x.ts:1:1", "D:\\a\\shop", "C:\\Users\\alice", "at e2e/x.ts:1:1"],
  // 0.14.1: "\"file:\\/\\/\\/D:\\/a\\/shop\\/x\""
  ["\"file:\\/\\/\\/D:\\/a\\/shop\\/x\"", "D:\\a\\shop", "C:\\Users\\alice", "\"x\""],
  ["\"D:\\/a\\/shop\\/x\"", "D:\\a\\shop", "C:\\Users\\alice", "\"x\""],
  ["at \\\\server\\share\\repo\\e2e\\x.ts:1:1", "\\\\server\\share\\repo", "C:\\Users\\alice", "at e2e\\x.ts:1:1"],
  ["at //server/share/repo/e2e/x.ts:1:1", "//server/share/repo", "/home/ci", "at e2e/x.ts:1:1"],
  ["\"/home/bob/report.txt\" at /home/ci/x", undefined, "/home/ci", "\"~/report.txt\" at ~/x"],
  ["\"C:\\\\Users\\\\alice\\\\AppData\" at C:\\Users\\eve\\x", undefined, "/home/ci", "\"~\\\\AppData\" at ~\\x"],
  // 0.14.1: "{\"redirect\":\"\\/home\\/dashboard\"} {\"redirect\":\"~\"}"
  ["{\"redirect\":\"\\/home\\/dashboard\"} {\"redirect\":\"/home/dashboard\"}", undefined, "/home/ci", "{\"redirect\":\"~\"} {\"redirect\":\"~\"}"],
  // 0.14.1: "new RegExp(\"\\\\/home\\\\/feed\") page.goto(\"~\")"
  ["new RegExp(\"\\\\/home\\\\/feed\") page.goto(\"/home/feed\")", undefined, "/home/ci", "new RegExp(\"~\") page.goto(\"~\")"],
  ["Expected pattern: /\\/home\\/feed/", undefined, "/home/ci", "Expected pattern: /\\/home\\/feed/"],
  // a ceiling: the rule for any home does not start after `:` (this machine's own home does), so a PATH
  // keeps a foreign home
  ["PATH=/usr/bin:/home/bob/bin", undefined, "/home/ci", "PATH=/usr/bin:/home/bob/bin"],
  // 0.14.1: "(\\/Users\\/dave\\/x) [\\/Users\\/x]"
  // a ceiling: a user name takes a closing bracket too — 0.14.1 read `[/Users/x]` as `[~` already
  ["(\\/Users\\/dave\\/x) [\\/Users\\/x]", undefined, "/home/ci", "(~\\/x) [~"],
  ];

  it.each(PATH_FORMS)('reads %j with the root %s and the home %s as %j', (text, repoRoot, home, expected) => {
    expect(errorContextOf(attempt({ errors: [{ text }], repoRoot }), home)).toBe(expected);
  });

  // A diff prints a string, so a Windows path in it has every backslash doubled.
  it('rewrites a Windows path printed with doubled backslashes, as in a diff of a string (AC-05)', () => {
    const diff = ['-   "file": "D:\\\\a\\\\shop\\\\e2e\\\\data.json",', '+   "file": "C:\\\\Users\\\\alice\\\\AppData\\\\Local\\\\Temp\\\\data.json",'].join('\n');
    expect(errorContextOf(attempt({ errors: [{ text: diff }], testFile: 'D:\\a\\shop\\e2e\\x.spec.ts', repoRoot: 'D:\\a\\shop' }), 'C:\\Users\\alice')).toBe(
      ['-   "file": "e2e\\\\data.json",', '+   "file": "~\\\\AppData\\\\Local\\\\Temp\\\\data.json",'].join('\n'),
    );
    expect(errorContextOf(attempt({ errors: [{ text: '"C:\\\\Users\\\\dave\\\\x.json"' }], repoRoot: undefined }), HOME)).toBe('"~\\\\x.json"');
  });

  it('takes a root or a home at / or a bare drive for no folder — it would match every path', () => {
    expect(errorContextOf(attempt({ repoRoot: '/', errors: [{ text: 'at /opt/x.js:2:2' }] }), '/')).toBe('at /opt/x.js:2:2');
    expect(errorContextOf(attempt({ repoRoot: 'C:\\', errors: [{ text: 'at C:\\opt\\x.js:2:2' }] }), 'C:\\')).toBe('at C:\\opt\\x.js:2:2');
  });

  it('on Windows as well, whatever case the drive letter was written in (AC-05)', () => {
    const text = errorContextOf(
      attempt({
        errors: [{ text: 'Error: boom\n    at D:\\repo\\e2e\\shop.spec.ts:12:13\n    at file:///D:/repo/e2e/helpers.ts:3:5\n    at C:\\Users\\alice\\AppData\\x.js:1:1' }],
        testFile: 'D:\\repo\\e2e\\shop.spec.ts',
        repoRoot: 'd:\\repo',
      }),
      'C:\\Users\\alice',
    );
    expect(text).toBe('Error: boom\n    at e2e\\shop.spec.ts:12:13\n    at e2e/helpers.ts:3:5\n    at ~\\AppData\\x.js:1:1');
  });

  it('with no repository root writes any home folder as ~ — the report may come from another machine (AC-05)', () => {
    const text = errorContextOf(
      attempt({
        repoRoot: undefined,
        errors: [
          {
            text: [
              'at /home/bob/shop/a.ts:1:1',
              'at /Users/carol/shop/b.ts:2:2',
              'at C:\\Users\\dave\\shop\\c.ts:3:3',
              'at file:///C:/Users/erin/shop/d.ts:4:4',
              'cannot open /home/frank',
              '/home/gina/.npm/_logs/debug.log',
              'at /work/src/Users/list.ts:5:5',
            ].join('\n'),
          },
        ],
      }),
      HOME,
    );
    expect(text).toBe(
      [
        'at ~/shop/a.ts:1:1',
        'at ~/shop/b.ts:2:2',
        'at ~\\shop\\c.ts:3:3',
        'at ~/shop/d.ts:4:4',
        'cannot open ~',
        '~/.npm/_logs/debug.log',
        'at /work/src/Users/list.ts:5:5',
      ].join('\n'),
    );
  });

  it('cuts a 20 MB text to whole lines from the head and the tail, and says how many it left out (AC-15)', () => {
    const lines = Array.from({ length: 280_000 }, (_, i) => `  - locator resolved to <p data-testid="total">$42.00</p>, unexpected value "$42.00" (${i})`);
    const text = errorContextOf(attempt({ errors: [{ text: lines.join('\n') }] }), HOME);

    expect(Buffer.byteLength(lines.join('\n'))).toBeGreaterThan(20 * 1024 * 1024);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIMIT);
    const out = text.split('\n');
    const at = out.findIndex((line) => MARKER.test(line));
    expect(at).toBeGreaterThan(0);
    expect(out.filter((line) => MARKER.test(line))).toHaveLength(1);
    const kept = out.length - 1;
    expect(at).toBeGreaterThan(1000);
    expect(kept - at).toBeGreaterThan(1000);
    expect(kept + Number(MARKER.exec(out[at]!)![1])).toBe(lines.length);
    expect(out.slice(0, at)).toEqual(lines.slice(0, at));
    expect(out.slice(at + 1)).toEqual(lines.slice(lines.length - (kept - at)));
    // Full to the limit in the unit it is kept in: what the text weighs in a batch.
    const inBatch = Buffer.byteLength(JSON.stringify(text)) - 2;
    expect(inBatch).toBeLessThanOrEqual(LIMIT);
    expect(inBatch).toBeGreaterThan(LIMIT - 1024);
  });

  it('measures the limit in UTF-8 bytes, not in characters', () => {
    const lines = Array.from({ length: 3_000 }, () => 'ї'.repeat(99));
    const text = errorContextOf(attempt({ errors: [{ text: lines.join('\n') }] }), HOME);
    expect(lines.join('\n').length).toBeLessThan(LIMIT);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIMIT);
    expect(text).toMatch(/…\[omitted \d+ lines\]…/);
  });

  // A batch is packed by the bytes JSON writes, where a quote, a backslash and a CR
  // weigh two: a text cut by its raw bytes weighed a quarter more in the batch, and the worst run
  // took 12 calls instead of 10. The line is a diff of a Windows path, as `toEqual` prints one.
  it('measures the limit in the bytes the text weighs in a batch — quotes and backslashes count twice (AC-15)', () => {
    const line = '+     "path": "C:\\\\Users\\\\runner\\\\work\\\\shop\\\\e2e\\\\fixtures\\\\order.json",\r';
    const text = errorContextOf(attempt({ errors: [{ text: Array.from({ length: 12_000 }, () => line).join('\n') }] }), HOME);
    const inBatch = Buffer.byteLength(JSON.stringify(text)) - 2;
    expect(inBatch).toBeLessThanOrEqual(LIMIT);
    expect(inBatch).toBeGreaterThan(LIMIT - 1024);
    expect(text).toMatch(/…\[omitted \d+ lines\]…/);
  });

  it('counts the marker itself into the limit', () => {
    const lines = Array.from({ length: 1_000 }, () => 'a'.repeat(1_023));
    expect(Buffer.byteLength(errorContextOf(attempt({ errors: [{ text: lines.join('\n') }] }), HOME))).toBeLessThanOrEqual(LIMIT);
  });

  it('replaces a single line over the limit with the marker whole — no part of it shows (AC-15)', () => {
    const value = `authorization: Bearer ${'s3cr3t'.repeat(100_000)}`;
    const text = errorContextOf(attempt({ errors: [{ text: `Error: bad header\n${value}\n    at /repo/e2e/shop.spec.ts:4:2` }] }), HOME);
    expect(text).toBe('Error: bad header\n…[omitted 1 lines]…\n    at e2e/shop.spec.ts:4:2');
  });

  it('leaves a text at the limit whole', () => {
    const body = 'x'.repeat(LIMIT - 'Error: '.length);
    expect(errorContextOf(attempt({ errors: [{ text: `Error: ${body}` }] }), HOME)).toBe(`Error: ${body}`);
  });
});

/**
 * What the core is handed to upload, for both roads: the files an attempt kept
 * — and, since the platform keeps text besides pictures, a JSON or a plain text kept as a `body`, which is
 * no file at all. A body of any other type is not handed over: the platform takes no image, trace or page
 * from memory, and a suite full of screenshots kept as bodies must not sit in memory until a batch is sent.
 */
describe('filesOf — what the core uploads from', () => {
  const files = (attachments: FailedAttempt['attachments']) => filesOf(attempt({ attachments }));

  it('keeps every attachment kept as a file, whatever its type — which of them go is the session’s to say', () => {
    const kept = [
      { name: 'screenshot', contentType: 'image/png', path: '/repo/test-results/a/test-failed-1.png' },
      { name: 'trace', contentType: 'application/zip', path: '/repo/test-results/a/trace.zip' },
      { name: 'error-context', contentType: 'text/markdown', path: '/repo/test-results/a/error-context.md' },
      { name: 'untyped', path: '/repo/test-results/a/x.bin' },
    ];

    expect(files(kept)).toEqual(kept);
  });

  it('keeps a JSON or a plain text kept as a body, whatever the case of its type or its parameters', () => {
    const kept = [
      { name: 'a', contentType: 'application/json', body: Buffer.from('{}') },
      { name: 'b', contentType: 'text/plain', body: Buffer.from('b') },
      { name: 'c', contentType: 'Application/JSON', body: Buffer.from('{}') },
      { name: 'd', contentType: 'TEXT/PLAIN; charset=utf-8', body: Buffer.from('d') },
    ];

    expect(files(kept)).toEqual(kept);
  });

  it('drops a body that is not a text — an image, a trace, markdown, the metadata, no type — and an attachment holding nothing', () => {
    expect(
      files([
        { name: 'shot', contentType: 'image/png', body: Buffer.from('png') },
        { name: 'trace', contentType: 'application/zip', body: Buffer.from('PK') },
        { name: 'page', contentType: 'text/markdown', body: Buffer.from('# x') },
        { name: 'plune', contentType: 'application/plune.metadata+json', body: Buffer.from('{}') },
        { name: 'untyped', body: Buffer.from('x') },
        { name: 'note', contentType: 'text/plain' },
      ]),
    ).toEqual([]);
  });

  it('keeps the order the runner listed them in, the two kinds together', () => {
    const kept = [
      { name: 'a', contentType: 'text/plain', body: Buffer.from('a') },
      { name: 'b', contentType: 'image/png', path: '/repo/b.png' },
      { name: 'c', contentType: 'application/json', body: Buffer.from('{}') },
    ];

    expect(files(kept).map((f) => f.name)).toEqual(['a', 'b', 'c']);
  });
});

// AC-03: what the cut took out is sent as `errorContextOmitted`, in characters, never 0.
describe('errorContextFields — errorContextOmitted', () => {
  const HOME = '/home/ci-user';
  const LIMIT = 512 * 1024;
  const MARKER = /…\[omitted \d+ lines\]…/;
  const fields = (text: string) => errorContextFields(attempt({ errors: [{ text }] }), HOME);
  /** What was dropped: the original, less what is left of it once the marker and its one line break are out. */
  const dropped = (original: string, sent: string): number => original.length - (sent.replace(MARKER, '').length - 1);

  it('sends no count when nothing was cut', () => {
    expect(fields('Error: boom')).toEqual({ errorContext: 'Error: boom' });
    expect(fields('')).toEqual({});
  });

  it('sends no count for a text exactly at the limit', () => {
    const text = `Error: ${'x'.repeat(LIMIT - 'Error: '.length)}`;
    expect(fields(text)).toEqual({ errorContext: text });
  });

  it('counts the characters of the lines it left out, and nothing for the marker', () => {
    const original = Array.from({ length: 1_000 }, (_, i) => `${String(i).padStart(4, '0')}${'a'.repeat(1_019)}`).join('\n');
    const { errorContext, errorContextOmitted } = fields(original);
    expect(errorContext).toMatch(MARKER);
    expect(errorContextOmitted).toBeGreaterThanOrEqual(1);
    expect(errorContextOmitted).toBe(dropped(original, errorContext!));
    // 1 024 characters a line, the line break included: the count is a whole number of lines.
    expect(errorContextOmitted! % 1_024).toBe(0);
  });

  it('counts a line over the limit, cut whole, in full', () => {
    const value = 'z'.repeat(LIMIT + 10);
    const { errorContext, errorContextOmitted } = fields(`head\n${value}\ntail`);
    expect(errorContext).toBe('head\n…[omitted 1 lines]…\ntail');
    expect(errorContextOmitted).toBe(value.length + 1);
  });

  it('counts characters, not bytes, in multi-byte text', () => {
    // Three bytes a character: 200 characters a line, 600 bytes, so the cut falls well before 200 000 characters.
    const original = Array.from({ length: 2_000 }, () => '日本語'.repeat(66) + '日本').join('\n');
    const { errorContext, errorContextOmitted } = fields(original);
    expect(errorContext).toMatch(MARKER);
    expect(errorContextOmitted).toBe(dropped(original, errorContext!));
    expect(errorContextOmitted! % 201).toBe(0);
    expect(Buffer.byteLength(errorContext!)).toBeLessThanOrEqual(LIMIT);
  });

  it('counts a surrogate pair as the two units the platform counts, and never cuts through one', () => {
    const line = '😀'.repeat(100);
    const original = Array.from({ length: 4_000 }, () => line).join('\n');
    const { errorContext, errorContextOmitted } = fields(original);
    expect(errorContextOmitted).toBe(dropped(original, errorContext!));
    expect(errorContextOmitted! % 201).toBe(0);
    expect(errorContext).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });

  it('keeps errorContextOf the same text', () => {
    const original = Array.from({ length: 1_000 }, () => 'a'.repeat(1_023)).join('\n');
    expect(errorContextOf(attempt({ errors: [{ text: original }] }), HOME)).toBe(fields(original).errorContext);
  });
});
