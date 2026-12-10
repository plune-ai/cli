import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorktreeRefusedError } from '../../../automation/worktree.js';
import { applyToTaskWorktree, reportAutomateFailure } from '../automate.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let tmp: string;
let repo: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plune-automate-task-')));
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  repo = path.join(tmp, 'app');
  git(tmp, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '--quiet', '-c', 'core.autocrlf=false', origin, seed);
  git(seed, 'config', 'user.name', 'Test');
  git(seed, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(seed, 'README.md'), 'app\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'first');
  git(seed, 'push', '--quiet', 'origin', 'main');
  git(tmp, 'clone', '--quiet', '-c', 'core.autocrlf=false', origin, repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('plune automate --task: the files go into the task worktree', () => {
  it("writes Cairn's files under tests/ in the worktree as a draft commit; the checkout is untouched", () => {
    const { worktree, result } = applyToTaskWorktree(repo, 'T-42', [
      { path: 'cart.spec.ts', content: "test('cart', async () => {});\n" },
      { path: 'pages/cart.page.ts', content: 'export class CartPage {}\n' },
    ]);
    expect(worktree.branch).toBe('automation/T-42');
    expect(result.files).toEqual([
      { status: 'added', path: 'tests/cart.spec.ts' },
      { status: 'added', path: 'tests/pages/cart.page.ts' },
    ]);
    expect(result.diff).toContain('+++ b/tests/cart.spec.ts');
    expect(git(worktree.path, 'log', '-1', '--format=%s')).toBe('draft: automation task T-42');
    expect(fs.existsSync(path.join(repo, 'tests'))).toBe(false);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('a refused write ends the task and removes the fresh worktree; the refusal exits 2', () => {
    let err: unknown;
    try {
      applyToTaskWorktree(repo, 'T-43', [{ path: '../../escape.ts', content: 'x' }]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WorktreeRefusedError);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain('automation/T-43');
    expect(fs.existsSync(path.join(tmp, 'app-automation'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'app-automation', 'escape.ts'))).toBe(false);
    const lines: string[] = [];
    expect(reportAutomateFailure(err, (s) => lines.push(s))).toBe(2);
    expect(lines.join('')).toMatch(/leaves the worktree/);
  });
});
