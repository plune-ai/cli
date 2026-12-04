import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The skip state the reporter sends, read off Playwright's own objects for the examples the case
 * import is checked against (`fixture/skip-state`, a copy of plune's `fixtures/skip-state` with its `expected.json`).
 *
 * The reporter sends only what Playwright states: a `skip`/`fixme` annotation added where the test or a group is
 * declared. Where the case import reads more from the text, the reporter sends nothing (the case keeps the import's
 * value), and each such test is named below with the reason. The other files of the set no reporter reads, and each
 * one is named in `NOT_READ` with its reason.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixture');

type Row = { describeChain: string[]; title: string; codeSkip: unknown };
const expected = JSON.parse(fs.readFileSync(path.join(fixture, 'skip-state', 'expected.json'), 'utf8')) as Record<string, Row[]>;

/** What Playwright does not state, by `<file> › <groups> › <title>`. */
const NOT_STATED: Record<string, string> = {
  'playwright-groups.spec.ts › runs on its own': 'a test that ran: a condition that did not hold leaves no annotation, so «none» is never known',
  'playwright-groups.spec.ts › Profile › edits the name': 'the same',
  'playwright-groups.spec.ts › Mobile menu › opens the menu': 'test.skip(condition) in a group: the annotation is added in the group body, not where it is declared',
  'playwright-groups.spec.ts › Firefox only › prints the page': 'test.skip() in a beforeEach: added at run time inside the hook',
  'playwright-file.spec.ts › uploads a file': 'test.skip(condition) at the top of the file: neither the test nor a group',
};

/** The files the Playwright reporter reads. */
const READ = ['playwright-groups.spec.ts', 'playwright-file.spec.ts'];

/** The files of the set no reporter reads, each with the reason it sends no skip state for them. */
const NOT_READ: Record<string, string> = {
  'mocha.test.js':
    "Mocha's documented API says a test is pending (https://mochajs.org/declaring/inclusive-tests/), not whether `describe.skip` or `this.skip()` made it so, so the Mocha reporter sends no skip state",
  'cypress.cy.js': 'the Cypress reporter sends no code snapshot, and the skip state goes only with the snapshot',
  'webdriverio.e2e.js': 'the WebdriverIO reporter sends no code snapshot, and the skip state goes only with the snapshot',
};

function listed(): (Row & { file: string })[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-skip-state-'));
  const out = path.join(dir, 'tests.json');
  try {
    const run = spawnSync('npx', ['playwright', 'test', '--list', '--config', 'skip-state.config.ts'], {
      cwd: fixture,
      env: { ...process.env, SKIP_STATE_OUT: out },
      shell: process.platform === 'win32',
      encoding: 'utf8',
    });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('the skip state of the shared examples, as the Playwright reporter reads it', () => {
  it('every file of the set is read, or named with the reason it is not', () => {
    expect(Object.keys(expected).sort()).toEqual([...READ, ...Object.keys(NOT_READ)].sort());
    for (const reason of Object.values(NOT_READ)) expect(reason).not.toBe('');
  });

  const tests = listed();

  for (const file of READ) {
    for (const row of expected[file]!) {
      const name = [file, ...row.describeChain, row.title].join(' › ');
      it(name, () => {
        const got = tests.find((t) => t.file === file && t.title === row.title && t.describeChain.join('/') === row.describeChain.join('/'));
        expect(got, 'listed by Playwright').toBeDefined();
        expect(got!.codeSkip).toEqual(name in NOT_STATED ? null : row.codeSkip);
      });
    }
  }
});
