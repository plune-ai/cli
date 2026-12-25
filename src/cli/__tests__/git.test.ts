import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gitSync } from '../git.js';

const VAR = 'NoDefaultCurrentDirectoryInExePath';

describe('gitSync', () => {
  let dir: string;
  let before: string | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-git-'));
    before = process.env[VAR];
    delete process.env[VAR];
  });
  afterEach(() => {
    if (before === undefined) delete process.env[VAR];
    else process.env[VAR] = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs the git of PATH, not a git.exe lying in the folder, and leaves the environment as it was', () => {
    // On Windows any program will do for the one in the folder: `where.exe` does not answer `--version` as git does.
    if (process.platform === 'win32') fs.copyFileSync(path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'where.exe'), path.join(dir, 'git.exe'));
    expect(gitSync(['--version'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).toMatch(/^git version /);
    expect(process.env[VAR]).toBeUndefined();
  });
});
