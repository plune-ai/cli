import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readWorkersUnmatched, workersUnmatched } from '../index.js';

/**
 * plune-ai/cli#477: the launcher closes the run, the workers know which tests found no case. Each worker says it
 * opened a session (`<id>.open`) and, at its end, what it knows (`<id>.json`); the launcher's close sends the union.
 */
describe('WebdriverIO · the names of the tests with no case, from the workers', () => {
  it('two workers with a test each: both names, each once', () => {
    expect(workersUnmatched([{ unmatched: ['cart adds an item', 'login fails'] }, { unmatched: ['login fails', 'checkout pays'] }])).toEqual({
      unmatched: ['cart adds an item', 'login fails', 'checkout pays'],
    });
  });

  it('every worker found a case for every test: an empty list, which says so', () => {
    expect(workersUnmatched([{ unmatched: [] }, { unmatched: [] }])).toEqual({ unmatched: [] });
  });

  it('a worker that knows nothing (its lookups did not answer) leaves the empty list out', () => {
    expect(workersUnmatched([{ unmatched: [] }, {}])).toEqual({});
  });

  it('a worker that opened a session and never said what it knows leaves the empty list out', () => {
    expect(workersUnmatched([{ unmatched: [] }, undefined])).toEqual({});
  });

  it('names a worker gave still go when another worker is not known', () => {
    expect(workersUnmatched([{ unmatched: ['checkout pays'] }, undefined])).toEqual({ unmatched: ['checkout pays'] });
  });

  it('no worker opened a session: nothing is said', () => {
    expect(workersUnmatched([])).toEqual({});
  });
});

describe('WebdriverIO · the folder the workers write into', () => {
  let dir: string;
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads one entry per worker that opened a session, and a missing or broken answer as not known', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-wdio-unmatched-test-'));
    for (const id of ['a', 'b', 'c', 'd']) fs.writeFileSync(path.join(dir, `${id}.open`), '');
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ unmatched: ['checkout pays'] }));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({}));
    fs.writeFileSync(path.join(dir, 'c.json'), '{not json');
    // `d` crashed: it opened a session and wrote nothing.
    // A worker that opened nothing wrote nothing, and is not counted.
    expect(readWorkersUnmatched(dir)).toEqual([{ unmatched: ['checkout pays'] }, {}, undefined, undefined]);
  });

  it('a folder that is gone reads as no worker', () => {
    dir = path.join(os.tmpdir(), 'plune-wdio-unmatched-none');
    expect(readWorkersUnmatched(dir)).toEqual([]);
  });
});
