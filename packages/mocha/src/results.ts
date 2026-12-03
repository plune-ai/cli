import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  errorContextFields,
  failureOf,
  resultKey,
  type FailedAttempt,
  type PendingResult,
} from '@plune-ai/cli/reporter-core';

/** What a Mocha test becomes: the result the core takes. No network here. */

/** The key into the project's status map on the platform. */
export const SOURCE = 'mocha';

/**
 * The parts of Mocha's `Test` this file reads, written out so the mapping can be tested without a runner.
 * `titlePath()` is the `describe`/`context` titles from the outermost in, then the test's own (the root suite,
 * which has no title, is not in it); `file` is the spec file, absolute; `currentRetry()` counts the attempts
 * before this one. Names as in Mocha's `lib/runnable.js` and `lib/test.js`.
 */
export interface MochaTest {
  title: string;
  file?: string;
  duration?: number;
  titlePath(): string[];
  currentRetry(): number;
}

/** What happened to one attempt: Mocha's event, in the platform's words. */
export type Outcome = 'passed' | 'failed' | 'skipped';

/** `@P<id>` anywhere in a title: the test names its case outright, as in the other adapters. */
const TOKEN = /@P([A-Za-z0-9_-]+)/;

/**
 * The stable identity of a test, and the one the case import builds from the same source:
 * `<spec path from the root>#<describe>#<more describes>#<it>`, forward slashes on every OS. The root is the folder the
 * case import ran with `--dir`.
 */
export function pathTitleOf(rootDir: string, file: string, describes: readonly string[], title: string): string {
  const relative = path.relative(rootDir, file).replace(/\\/g, '/');
  return [relative, ...describes, title].join('#');
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where `it`/`specify` with this title is declared in `source`, from 1 — or undefined. Mocha does not say on
 * which line a test is, so the line is found by the title as written in the file.
 */
// Deliberately simple: one literal spelled exactly as the title, and only one: a title built from a variable, written with an
// escape, or declared twice in the file gives no snapshot, never a guess. A line from a stack trace at declaration
// time if that loses too many.
export function declarationOf(source: string, title: string): { line: number; column: number } | undefined {
  const call = new RegExp(String.raw`\b(?:it|specify)(?:\.(?:only|skip))?\s*\(\s*(['"\x60])${escape(title)}\1`, 'g');
  const found = [...source.matchAll(call)];
  if (found.length !== 1) return undefined;
  const before = source.slice(0, found[0]!.index);
  const line = before.split('\n').length;
  return { line, column: before.length - before.lastIndexOf('\n') };
}

export interface Placed {
  /** The root the key's path is relative to. */
  rootDir: string;
  repoRoot?: string;
  /** Spec sources read so far, by file; `null` for one that could not be read. */
  sources: Map<string, string | null>;
}

function sourceOf(file: string, sources: Map<string, string | null>): string | null {
  let source = sources.get(file);
  if (source === undefined) {
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch {
      source = null;
    }
    sources.set(file, source);
  }
  return source;
}

/** One attempt of a test, in the shape the core takes. */
export function resultOf(test: MochaTest, outcome: Outcome, error: unknown, at: Placed): PendingResult {
  const titles = test.titlePath();
  const describes = titles.slice(0, -1);
  const file = test.file ?? '';
  const id = pathTitleOf(at.rootDir, file, describes, test.title);
  const retry = test.currentRetry();
  const pluneId = TOKEN.exec(test.title)?.[1];
  const failed = outcome === 'failed';
  const err = error as { stack?: unknown; message?: unknown } | null | undefined;
  const text = String(err?.stack ?? err?.message ?? (error === undefined ? '' : error));
  const detail: FailedAttempt = {
    status: outcome,
    errors: failed && text !== '' ? [{ text }] : [],
    steps: [],
    attachments: [],
    testFile: file,
    ...(at.repoRoot !== undefined ? { repoRoot: at.repoRoot } : {}),
  };
  const failure = failed ? failureOf(detail) : undefined;
  const source = file === '' ? null : sourceOf(file, at.sources);
  const declared = source === null ? undefined : declarationOf(source, test.title);
  // Mocha keeps how long a test took, not when it started: it ended now.
  const durationMs = Math.max(0, Math.round(test.duration ?? 0));
  const finishedAt = Date.now();
  return {
    resultKey: resultKey(id, retry),
    ...(pluneId !== undefined ? { testCaseId: pluneId } : {}),
    keys: [{ kind: 'path-title', value: id }],
    title: titles.join(' › '),
    specRef: path.relative(at.rootDir, file).replace(/\\/g, '/') + (declared !== undefined ? `:${declared.line}` : ''),
    // The core reads the call's text from here and masks it (`maskCredentials`) before it leaves the machine.
    ...(declared !== undefined ? { codeAt: { file, ...declared } } : {}),
    source: SOURCE,
    rawStatus: outcome,
    execution: {
      startedAt: new Date(finishedAt - durationMs).toISOString(),
      finishedAt: new Date(finishedAt).toISOString(),
      durationMs,
      retry,
    },
    ...(failed ? errorContextFields(detail) : {}),
    ...(failure !== undefined ? { failure } : {}),
  };
}
