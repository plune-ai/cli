import * as path from 'node:path';
import {
  errorContextFields,
  failureOf,
  filesOf,
  resultKey,
  type FailedAttempt,
  type PendingResult,
} from '@plune-ai/cli/reporter-core';

/** What a Cypress spec's results become: the results the core takes, one per attempt. No I/O here. */

/** The key into the project's status map on the platform. */
export const SOURCE = 'cypress';

/**
 * The parts of Cypress's own types this file reads, written out so the published `.d.ts` does not
 * pull the Cypress type tree into every project that imports it. The names match
 * `CypressCommandLine.RunResult` and friends in `cypress/types/cypress-npm-api.d.ts`.
 */
export interface CypressSpec {
  relative: string;
  absolute?: string;
}
export interface CypressTest {
  title: string[];
  state: string;
  displayError: string | null;
  duration?: number;
  attempts: { state: string }[];
}
export interface CypressSpecResults {
  stats: { startedAt: string };
  tests: CypressTest[];
  screenshots: { path: string; takenAt?: string }[];
  video?: string | null;
}
export interface CypressEvents {
  (
    action: 'after:spec',
    fn: (spec: CypressSpec, results: CypressSpecResults) => void | Promise<void>,
  ): void;
  (action: 'after:run', fn: (results: unknown) => void | Promise<void>): void;
}

/** `@P<id>` anywhere in a title: the test names its case outright, as in the Playwright adapter. */
const TOKEN = /@P([A-Za-z0-9_-]+)/;

/**
 * Mocha's word for `it.skip` is `pending`. The platform has no Cypress row in its default status map, and
 * an unknown word lands as `broken`, so this one word is translated; every other Cypress state
 * (`passed`, `failed`, `skipped` — a test a failed hook kept from running) already is a platform word.
 */
const rawStatusOf = (state: string): string => (state === 'pending' ? 'skipped' : state);

/**
 * The stable identity of a test, and the one the case import builds from the same source:
 * `<spec path from the project root>#<describe/context>#…#<it>`, forward slashes on every OS.
 */
export function pathTitleOf(spec: CypressSpec, test: Pick<CypressTest, 'title'>): string {
  return [spec.relative.replace(/\\/g, '/'), ...test.title].join('#');
}

/** What a filename cannot hold, on any OS Cypress runs on. Removed from both sides of the comparison below. */
const UNSAFE = /[<>:"/\\|?*\u0000-\u001f]/g;
const safe = (text: string): string => text.replace(UNSAFE, '');

/**
 * Which attempt of which test a screenshot belongs to.
 *
 * Cypress's results do not link a screenshot to its test; the file name does. A screenshot Cypress
 * takes on failure, and a `cy.screenshot()` with no name, is called `<titles joined by " -- ">`,
 * then ` (failed)` and ` (attempt N)` for an attempt after the first
 * (https://docs.cypress.io/api/commands/screenshot). The longest title chain the name starts with
 * wins, so `a -- b` is not given to `a`.
 *
 * A known limit of a name match: a screenshot the test named itself matches no test and is not sent; a title
 * Cypress shortened to fit a file name matches none either. A test id in the results would replace this.
 */
export function screenshotOwner(
  file: string,
  tests: readonly Pick<CypressTest, 'title'>[],
): { test: number; attempt: number } | undefined {
  const name = safe(path.basename(file, path.extname(file)));
  let best: { test: number; length: number } | undefined;
  tests.forEach((test, index) => {
    const prefix = safe(test.title.join(' -- '));
    const rest = name.slice(prefix.length);
    if (prefix === '' || !name.startsWith(prefix) || !(rest === '' || rest.startsWith(' (')))
      return;
    if (best === undefined || prefix.length > best.length)
      best = { test: index, length: prefix.length };
  });
  if (best === undefined) return undefined;
  const attempt = /\(attempt (\d+)\)$/.exec(name)?.[1];
  return { test: best.test, attempt: attempt === undefined ? 0 : Number(attempt) - 1 };
}

/** One result per attempt of every test of a spec, in the shape the core takes. */
export function resultsOf(
  spec: CypressSpec,
  results: CypressSpecResults,
  repoRoot?: string,
): PendingResult[] {
  const shots = new Map<string, string[]>();
  for (const shot of results.screenshots) {
    const owner = screenshotOwner(shot.path, results.tests);
    if (owner === undefined) continue;
    const at = `${owner.test}#${owner.attempt}`;
    shots.set(at, [...(shots.get(at) ?? []), shot.path]);
  }
  const relative = spec.relative.replace(/\\/g, '/');
  const absolute = spec.absolute ?? spec.relative;

  return results.tests.flatMap((test, index) => {
    const id = pathTitleOf(spec, test);
    const pluneId = TOKEN.exec(test.title[test.title.length - 1] ?? '')?.[1];
    // A test that never started (`it.skip`) has no attempt; it still is one result.
    const attempts = test.attempts.length > 0 ? test.attempts : [{ state: test.state }];
    const last = attempts.length - 1;
    return attempts.map((attempt, retry): PendingResult => {
      const failed = attempt.state === 'failed';
      const attachments = [
        ...(shots.get(`${index}#${retry}`) ?? []).map((file) => ({
          name: path.basename(file),
          contentType: 'image/png',
          path: file,
        })),
        // One video per spec, and only where it explains something: the attempts that failed.
        ...(failed && results.video
          ? [{ name: path.basename(results.video), contentType: 'video/mp4', path: results.video }]
          : []),
      ];
      const detail: FailedAttempt = {
        status: attempt.state,
        // Cypress keeps the error of the last attempt only; an earlier failed attempt has no text of its own.
        errors: failed && retry === last && test.displayError ? [{ text: test.displayError }] : [],
        steps: [],
        attachments,
        testFile: absolute,
        ...(repoRoot !== undefined ? { repoRoot } : {}),
      };
      const failure = failed ? failureOf(detail) : undefined;
      const files = filesOf(detail);
      // Cypress times a test, not its attempts: the whole duration goes on the last one.
      const durationMs = retry === last ? Math.max(0, Math.round(test.duration ?? 0)) : 0;
      const startedAt = new Date(results.stats.startedAt);
      return {
        resultKey: resultKey(id, retry),
        ...(pluneId !== undefined ? { testCaseId: pluneId } : {}),
        keys: [{ kind: 'path-title', value: id }],
        title: test.title.join(' › '),
        // Cypress gives no line for a test, so the spec file is as close as this gets.
        specRef: relative,
        source: SOURCE,
        rawStatus: rawStatusOf(attempt.state),
        execution: {
          startedAt: startedAt.toISOString(),
          finishedAt: new Date(startedAt.getTime() + durationMs).toISOString(),
          durationMs,
          retry,
        },
        ...(failed ? errorContextFields(detail) : {}),
        ...(failure !== undefined ? { failure } : {}),
        ...(files.length > 0 ? { files } : {}),
      };
    });
  });
}
