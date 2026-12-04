import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readE2eReport } from '../e2e-report.js';
import {
  JsonReportError,
  UnknownFormatError,
  detectFormat,
  readFolder,
  readReport,
} from '../index.js';
import type { MissingAttachment } from '../attachments.js';

/**
 * The report-1 JSON the `e2e` runner writes (`<output>/report.json`, its artifacts under `<output>/results`).
 * The fixture is a live run of e2e 0.25.0 with @e2e-dev/web 0.17.0: see fixtures/e2e-report-1/README.md.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const report = path.join(here, 'fixtures', 'e2e-report-1', 'report.json');
const source = fs.readFileSync(report, 'utf8');

/** The live report with one change made in memory, written to a temporary folder: for states the live run has not. */
interface Doc {
  schemaVersion: string;
  run: {
    results: { selected?: boolean; attempts: { status: string; artifacts: unknown[] }[] }[];
    carried?: unknown;
    usage: { modelTokens: number; estimatedCostUsd?: number };
    errors: unknown[];
    vcs?: unknown;
  };
}

function edited(change: (doc: Doc) => void): { file: string; text: string } {
  const doc = JSON.parse(source) as Doc;
  change(doc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-e2e-'));
  const file = path.join(dir, 'report.json');
  const text = JSON.stringify(doc);
  fs.writeFileSync(file, text);
  return { file, text };
}

describe('e2e report-1 import', () => {
  it('is recognised by its schemaVersion, before the Playwright and perf sniffs', () => {
    expect(detectFormat(source, report)).toBe('e2e');
    expect(readReport(source, report).format).toBe('e2e');
  });

  it('makes one result per attempt, a timed-out attempt broken and a test with no attempt skipped', () => {
    const { results } = readE2eReport(source, report);
    expect(results.map((r) => [r.title, r.rawStatus, r.execution?.retry])).toEqual([
      ['shows the list', 'passed', 0],
      ['counts what remains', 'failed', 0],
      ['counts what remains', 'failed', 1],
      ['passes on the second try', 'failed', 0],
      ['passes on the second try', 'passed', 1],
      ['waits too long', 'broken', 0],
      ['waits too long', 'broken', 1],
      ['exports a PDF', 'skipped', undefined],
    ]);
  });

  it('keys a test by its target, file and title, and keeps each attempt apart', () => {
    const { results } = readE2eReport(source, report);
    const [first, second] = results.filter((r) => r.title === 'counts what remains');
    expect(first!.keys).toEqual([
      { kind: 'path-title', value: 'e2e#web#tests/todos.e2e.ts#counts what remains' },
    ]);
    expect(first!.source).toBe('e2e');
    expect(first!.specRef).toBe('tests/todos.e2e.ts:11');
    expect(first!.resultKey).not.toBe(second!.resultKey);
    expect(first!.execution).toEqual({
      startedAt: '2026-11-30T12:37:08.853Z',
      finishedAt: '2026-11-30T12:37:10.037Z',
      durationMs: 1184,
      retry: 0,
    });
  });

  it('gives a failed attempt its error, the step chain and the files the runner kept', () => {
    const { results } = readE2eReport(source, report);
    const failed = results.find((r) => r.title === 'counts what remains')!;
    expect(failed.errorContext).toContain('ASSERTION_FAILED: expect.toHaveText failed');
    expect(failed.errorContext).toContain('observed: text "1 remaining"');
    expect(failed.failure?.headline).toBe('ASSERTION_FAILED: expect.toHaveText failed');
    expect(failed.failure?.steps).toEqual(['expect.toHaveText locator("[role=status]")']);
    expect(failed.files?.map((f) => [f.name, f.contentType])).toEqual([
      ['screen-at-failure.txt', 'text/plain'],
      ['001-failure.png', 'image/png'],
    ]);
    for (const f of failed.files ?? []) expect(fs.existsSync(f.path!)).toBe(true);
    const timedOut = results.find((r) => r.title === 'waits too long')!;
    expect(timedOut.errorContext).toContain(
      'TEST_TIMEOUT: test timed out after 2000 ms in phase body',
    );
  });

  it('says why a test was skipped, and a passing attempt carries no failure', () => {
    const { results } = readE2eReport(source, report);
    expect(results.at(-1)!.errorContext).toBe('skipped (explicit): skipped');
    expect(results[0]!.failure).toBeUndefined();
    expect(results[0]!.errorContext).toBeUndefined();
  });

  it('reads an interrupted attempt as blocked', () => {
    const { file, text } = edited((doc) => {
      doc.run.results[0].attempts[0].status = 'interrupted';
    });
    expect(readE2eReport(text, file).results[0]!.rawStatus).toBe('blocked');
  });

  it('lists an artifact that is not on disk as missing, and a hosted video as a link', () => {
    const { file, text } = edited((doc) => {
      doc.run.results[1].attempts[0].artifacts.push({
        id: 'x:artifact:9',
        kind: 'video',
        mediaType: 'video/mp4',
        url: 'https://recordings.example.com/replay.mp4',
        redaction: 'incomplete',
        producer: { kind: 'attempt' },
      });
    });
    const missing: MissingAttachment[] = [];
    const { results } = readE2eReport(text, file, missing);
    expect(missing.map((m) => [m.title, m.path])).toEqual([
      [
        'counts what remains',
        'todos-counts-what-remains-fa39bd94d3b85ae5/attempt-1/screen-at-failure.txt',
      ],
      [
        'counts what remains',
        'todos-counts-what-remains-fa39bd94d3b85ae5/attempt-1/screenshots/001-failure.png',
      ],
      [
        'counts what remains',
        'todos-counts-what-remains-fa39bd94d3b85ae5/attempt-2/screen-at-failure.txt',
      ],
      [
        'counts what remains',
        'todos-counts-what-remains-fa39bd94d3b85ae5/attempt-2/screenshots/001-failure.png',
      ],
      [
        'passes on the second try',
        'todos-passes-on-the-second-try-bba4b4a8c508ce40/attempt-1/screen-at-failure.txt',
      ],
      [
        'passes on the second try',
        'todos-passes-on-the-second-try-bba4b4a8c508ce40/attempt-1/screenshots/001-failure.png',
      ],
      ['waits too long', 'todos-waits-too-long-80b5b90e01bfc761/attempt-1/screen-at-failure.txt'],
      [
        'waits too long',
        'todos-waits-too-long-80b5b90e01bfc761/attempt-1/screenshots/001-failure.png',
      ],
      ['waits too long', 'todos-waits-too-long-80b5b90e01bfc761/attempt-2/screen-at-failure.txt'],
      [
        'waits too long',
        'todos-waits-too-long-80b5b90e01bfc761/attempt-2/screenshots/001-failure.png',
      ],
    ]);
    expect(results[1]!.attachments).toEqual([
      { name: 'video', url: 'https://recordings.example.com/replay.mp4', contentType: 'video/mp4' },
    ]);
  });

  it('leaves out carried and unselected tests, which did not run, and says what it did not send', () => {
    const { file, text } = edited((doc) => {
      doc.run.carried = { results: [doc.run.results[1]], serialGroups: [], errors: [] };
      doc.run.results[0].selected = false;
      doc.run.usage.modelTokens = 1200;
      doc.run.usage.estimatedCostUsd = 0.4219;
      doc.run.errors = [
        {
          category: 'test',
          code: 'HOOK_FAILED',
          message: 'afterAll failed: teardown broke',
          retryable: false,
        },
      ];
    });
    const notes: string[] = [];
    const { results, usage } = readE2eReport(text, file, [], notes);
    expect(results.some((r) => r.title === 'shows the list')).toBe(false);
    expect(results).toHaveLength(7);
    expect(usage).toEqual({ costUsd: 0.4219, tokens: 1200 });
    expect(notes).toEqual([
      'plune: e2e run error HOOK_FAILED: afterAll failed: teardown broke',
      'plune: 1 test carried from an earlier e2e run is not imported: it did not run in this one.',
    ]);
  });

  it('carries no usage for a run that made no model call, and says which value it cannot send', () => {
    expect(readE2eReport(source, report).usage).toBeUndefined();
    const { file, text } = edited((doc) => {
      doc.run.usage.modelTokens = 2.5;
      doc.run.usage.estimatedCostUsd = -1;
    });
    const notes: string[] = [];
    expect(readE2eReport(text, file, [], notes).usage).toBeUndefined();
    expect(notes).toEqual([
      'plune: the e2e run states usage.estimatedCostUsd -1 and usage.modelTokens 2.5; a cost is a number of at least 0 and tokens a whole number, so neither is sent.',
    ]);
    const half = edited((doc) => {
      doc.run.usage.modelTokens = 300;
      doc.run.usage.estimatedCostUsd = -1;
    });
    expect(readE2eReport(half.text, half.file).usage).toEqual({ tokens: 300 });
  });

  it('takes the commit and branch the run names', () => {
    const { file, text } = edited((doc) => {
      doc.run.vcs = { commit: 'a'.repeat(40), branch: 'main' };
    });
    expect(readE2eReport(text, file).ci).toEqual({ commitHash: 'a'.repeat(40), branch: 'main' });
  });

  it('refuses a schema version it was not written for, by name', () => {
    const { file, text } = edited((doc) => {
      doc.schemaVersion = 'report-2';
    });
    expect(() => readE2eReport(text, file)).toThrow(JsonReportError);
    expect(() => readE2eReport(text, file)).toThrow(/report-2.*report-1/);
  });

  it('is never read from a folder', () => {
    expect(() => readFolder(path.dirname(report), 'e2e')).toThrow(UnknownFormatError);
  });
});
