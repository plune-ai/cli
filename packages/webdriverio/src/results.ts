import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  errorContextFields,
  failureOf,
  filesOf,
  resultKey,
  type FailedAttempt,
  type PendingResult,
} from '@plune-ai/cli/reporter-core';

/** What a WebdriverIO test becomes: the result the core takes. No network here. */

/** The key into the project's status map on the platform. */
export const SOURCE = 'webdriverio';

/**
 * The parts of `@wdio/reporter`'s `TestStats` and `SuiteStats` this file reads, written out so the
 * mapping can be tested without a runner. The names match `@wdio/reporter/build/stats/*.d.ts`.
 */
export interface WdioCommandOutput {
  type: string;
  command?: string;
  endpoint?: string;
  result?: unknown;
}
export interface WdioTest {
  title: string;
  state: string;
  start: Date;
  end?: Date;
  duration?: number;
  retries?: number;
  error?: { message?: string; stack?: string };
  errors?: { message?: string; stack?: string }[];
  output?: WdioCommandOutput[];
}
export interface WdioSuite {
  title: string;
  file: string;
}

/** `@P<id>` anywhere in a title: the test names its case outright, as in the Playwright adapter. */
const TOKEN = /@P([A-Za-z0-9_-]+)/;

/**
 * Mocha's word for `it.skip` is `pending`. The platform has no WebdriverIO row in its default status map, and
 * an unknown word lands as `broken`, so this one word is translated; `passed`, `failed` and `skipped` already
 * are platform words.
 */
const rawStatusOf = (state: string): string => (state === 'pending' ? 'skipped' : state);

/** A spec as WebdriverIO names it: a `file://` URL in a worker, a plain path in places. */
export function specPath(file: string): string {
  return file.startsWith('file:') ? fileURLToPath(file) : file;
}

/**
 * The stable identity of a test, and the one the case import builds from the same source:
 * `<spec path from the project root>#<describe>#…#<it>`, forward slashes on every OS. The project root is
 * WebdriverIO's `rootDir`, the folder of the config file unless the config says otherwise.
 */
export function pathTitleOf(rootDir: string, file: string, describes: readonly string[], title: string): string {
  const relative = path.relative(rootDir, specPath(file)).replace(/\\/g, '/');
  return [relative, ...describes, title].join('#');
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/**
 * The screenshots a test took, as PNG bytes. WebdriverIO's reporter events carry every command a test ran
 * and what it returned; `takeScreenshot`, `saveScreenshot` and an element's screenshot return the picture
 * as base64 — under WebDriver Classic in `value`, under WebDriver BiDi in `data`. A picture seen twice
 * (`saveScreenshot` returns what its inner `takeScreenshot` did) is one picture.
 */
export function screenshotsOf(output: readonly WdioCommandOutput[] = []): Buffer[] {
  const seen = new Set<string>();
  const shots: Buffer[] = [];
  for (const entry of output) {
    if (entry.type !== 'result' || !/screenshot/i.test(`${entry.command ?? ''} ${entry.endpoint ?? ''}`)) continue;
    const result = entry.result as { value?: unknown; data?: unknown } | string | null | undefined;
    const candidates =
      typeof result === 'string'
        ? [result]
        : [result?.value, (result?.value as { data?: unknown } | null | undefined)?.data, result?.data];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate.length < 16) continue;
      const bytes = Buffer.from(candidate, 'base64');
      if (!bytes.subarray(0, 4).equals(PNG)) continue;
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (seen.has(digest)) continue;
      seen.add(digest);
      shots.push(bytes);
    }
  }
  return shots;
}

export interface Placed {
  /** The spec file as WebdriverIO named it. */
  file: string;
  /** The `describe` titles from the outermost in. */
  describes: readonly string[];
  /** WebdriverIO's `rootDir`. */
  rootDir: string;
  repoRoot?: string;
  /** Which attempt this is; WebdriverIO counts retries before it. */
  retry: number;
  /** Where this test's screenshots are written, so the core can upload them by path. */
  shotsDir: string;
}

/** One attempt of a test, in the shape the core takes. */
export function resultOf(test: WdioTest, at: Placed): PendingResult {
  const id = pathTitleOf(at.rootDir, at.file, at.describes, test.title);
  const pluneId = TOKEN.exec(test.title)?.[1];
  const failed = test.state === 'failed';
  const shots = screenshotsOf(test.output);
  const attachments = shots.map((bytes, n) => {
    const name = `screenshot-${n + 1}.png`;
    const file = path.join(at.shotsDir, `${createHash('sha256').update(`${id}\u0000${at.retry}`).digest('hex').slice(0, 16)}-${name}`);
    fs.mkdirSync(at.shotsDir, { recursive: true });
    fs.writeFileSync(file, bytes);
    return { name, contentType: 'image/png', path: file };
  });
  const errors = (test.errors?.length ? test.errors : test.error ? [test.error] : [])
    .map((e) => e.stack ?? e.message ?? '')
    .filter((text) => text !== '')
    .map((text) => ({ text }));
  const absolute = specPath(at.file);
  const detail: FailedAttempt = {
    status: test.state,
    errors: failed ? errors : [],
    steps: [],
    attachments,
    testFile: absolute,
    ...(at.repoRoot !== undefined ? { repoRoot: at.repoRoot } : {}),
  };
  const failure = failed ? failureOf(detail) : undefined;
  const files = filesOf(detail);
  const startedAt = new Date(test.start);
  const durationMs = Math.max(0, Math.round(test.duration ?? (test.end ? test.end.getTime() - startedAt.getTime() : 0)));
  return {
    resultKey: resultKey(id, at.retry),
    ...(pluneId !== undefined ? { testCaseId: pluneId } : {}),
    keys: [{ kind: 'path-title', value: id }],
    title: [...at.describes, test.title].join(' › '),
    // WebdriverIO gives no line for a test, so the spec file is as close as this gets.
    specRef: path.relative(at.rootDir, absolute).replace(/\\/g, '/'),
    source: SOURCE,
    rawStatus: rawStatusOf(test.state),
    execution: {
      startedAt: startedAt.toISOString(),
      finishedAt: new Date(startedAt.getTime() + durationMs).toISOString(),
      durationMs,
      retry: at.retry,
    },
    ...(failed ? errorContextFields(detail) : {}),
    ...(failure !== undefined ? { failure } : {}),
    ...(files.length > 0 ? { files } : {}),
  };
}
