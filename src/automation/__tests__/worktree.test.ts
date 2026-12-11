import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WorktreeRefusedError,
  cleanupTaskWorktree,
  commitDraft,
  createTaskWorktree,
  formatDiffSummary,
  pushTaskBranch,
  resolveInWorktree,
  writeInWorktree,
  type TaskWorktree,
} from '../worktree.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const identity = (repo: string): void => {
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'core.autocrlf', 'false');
};

let tmp: string;
let origin: string;
let seed: string;
let repo: string;
let firstSha: string;
let secondSha: string;

/**
 * A bare origin with two commits on `main`; the user's clone was made after the first, so its local `main` is behind.
 */
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plune-wt-')));
  origin = path.join(tmp, 'origin.git');
  seed = path.join(tmp, 'seed');
  repo = path.join(tmp, 'user', 'app');
  git(tmp, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '--quiet', '-c', 'core.autocrlf=false', origin, seed);
  identity(seed);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(seed, 'gone.txt'), 'bye\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'first');
  git(seed, 'push', '--quiet', 'origin', 'main');
  firstSha = git(seed, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.dirname(repo));
  git(tmp, 'clone', '--quiet', '-c', 'core.autocrlf=false', origin, repo);
  identity(repo);
  fs.writeFileSync(path.join(seed, 'b.txt'), 'two\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'second');
  git(seed, 'push', '--quiet', 'origin', 'main');
  secondSha = git(seed, 'rev-parse', 'HEAD');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const make = (taskId = 't-1'): TaskWorktree => createTaskWorktree({ repo, taskId });
const worktreeList = (): string => git(repo, 'worktree', 'list', '--porcelain');

describe('createTaskWorktree', () => {
  it('branches automation/<task-id> from origin/<default> after a fetch, not from the local branch that fell behind', () => {
    expect(git(repo, 'rev-parse', 'main')).toBe(firstSha);
    const w = make();
    expect(w.branch).toBe('automation/t-1');
    expect(w.baseRef).toBe('origin/main');
    expect(w.baseSha).toBe(secondSha);
    expect(git(w.path, 'rev-parse', 'HEAD')).toBe(secondSha);
    expect(git(w.path, 'branch', '--show-current')).toBe('automation/t-1');
    expect(fs.existsSync(path.join(w.path, 'b.txt'))).toBe(true);
    expect(path.relative(repo, w.path).startsWith('..')).toBe(true);
    expect(worktreeList()).toContain('branch refs/heads/automation/t-1');
    expect(git(repo, 'rev-parse', 'main')).toBe(firstSha);
  });

  it('reads the default branch from origin/HEAD even when the local checkout is on another branch', () => {
    git(repo, 'checkout', '--quiet', '-b', 'feature');
    expect(make().baseSha).toBe(secondSha);
  });

  it('refuses, with the reason, a branch that already exists here', () => {
    git(repo, 'branch', 'automation/t-1');
    expect(() => make()).toThrow(/automation\/t-1 already exists here/);
  });

  it('refuses a branch that already exists on origin', () => {
    git(seed, 'push', '--quiet', 'origin', 'main:automation/t-1');
    expect(() => make()).toThrow(/already exists on origin/);
  });

  it('refuses a target folder that already holds files, and leaves them alone', () => {
    const dir = path.join(tmp, 'user', 'app-automation', 't-1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mine.txt'), 'keep');
    expect(() => make()).toThrow(/already holds files/);
    expect(fs.readFileSync(path.join(dir, 'mine.txt'), 'utf8')).toBe('keep');
  });

  it('two tasks never share a worktree: each gets its own folder and branch, and a second task is refused the first one\'s folder', () => {
    const one = make('t-1');
    const two = make('t-2');
    expect(two.path).not.toBe(one.path);
    expect(git(two.path, 'branch', '--show-current')).toBe('automation/t-2');
    expect(() => createTaskWorktree({ repo, taskId: 't-3', dir: one.path })).toThrow(/already holds files/);
    expect(git(one.path, 'branch', '--show-current')).toBe('automation/t-1');
    expect(worktreeList()).not.toContain('automation/t-3');
  });

  it('refuses a worktree inside the checkout and a task id that is not a plain name', () => {
    expect(() => createTaskWorktree({ repo, taskId: 't-1', dir: path.join(repo, 'wt') })).toThrow(/outside the checkout/);
    expect(() => createTaskWorktree({ repo, taskId: '../x' })).toThrow(WorktreeRefusedError);
  });
});

describe('writeInWorktree — containment', () => {
  it('writes inside the worktree, nested folders included', () => {
    const w = make();
    writeInWorktree(w.path, 'tests/pages/cart.page.ts', 'x');
    expect(fs.readFileSync(path.join(w.path, 'tests', 'pages', 'cart.page.ts'), 'utf8')).toBe('x');
  });

  it.each([
    ['../escape.txt'],
    ['tests/../../escape.txt'],
    ['..\\escape.txt'],
    ['/etc/escape.txt'],
    ['C:\\escape.txt'],
    ['C:escape.txt'],
    ['\\\\server\\share\\escape.txt'],
    ['.git/config'],
    ['.GIT'],
    [''],
  ])('refuses %j', (rel) => {
    const w = make();
    expect(() => writeInWorktree(w.path, rel, 'x')).toThrow(/^Refused/);
    expect(fs.existsSync(path.join(path.dirname(w.path), 'escape.txt'))).toBe(false);
  });

  it('refuses an absolute path, even one that points into the worktree', () => {
    const w = make();
    expect(() => writeInWorktree(w.path, path.join(w.path, 'a.txt'), 'x')).toThrow(/not a path relative/);
    expect(fs.readFileSync(path.join(w.path, 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('refuses a write through a symlink (a junction on Windows) that points outside', () => {
    const w = make();
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(w.path, 'link'), 'junction');
    expect(() => writeInWorktree(w.path, 'link/evil.txt', 'x')).toThrow(/resolves outside/);
    expect(() => writeInWorktree(w.path, 'link/deeper/evil.txt', 'x')).toThrow(/resolves outside/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('allows a symlink that stays inside the worktree', () => {
    const w = make();
    fs.mkdirSync(path.join(w.path, 'real'));
    fs.symlinkSync(path.join(w.path, 'real'), path.join(w.path, 'alias'), 'junction');
    expect(resolveInWorktree(w.path, 'alias/x.txt')).toBe(path.join(w.path, 'alias', 'x.txt'));
  });
});

describe('commitDraft — the diff from the fork point', () => {
  it('lists changed, new (untracked) and deleted files, and keeps them in a draft commit on the task branch', () => {
    const w = make();
    writeInWorktree(w.path, 'a.txt', 'one\nchanged\n');
    writeInWorktree(w.path, 'tests/new.spec.ts', "test('x', async () => {});\n");
    fs.rmSync(path.join(w.path, 'gone.txt'));
    const d = commitDraft(w);
    expect(d.files).toEqual([
      { status: 'modified', path: 'a.txt' },
      { status: 'deleted', path: 'gone.txt' },
      { status: 'added', path: 'tests/new.spec.ts' },
    ]);
    expect(d.diff).toContain('+changed');
    expect(d.diff).toContain('deleted file mode');
    expect(d.diff).toContain('new file mode');
    expect(d.commit).toBe(git(w.path, 'rev-parse', 'automation/t-1'));
    expect(git(w.path, 'log', '-1', '--format=%s')).toBe('draft: automation task t-1');
    expect(git(w.path, 'status', '--porcelain')).toBe('');
    expect(formatDiffSummary(d)).toBe('modified a.txt\ndeleted  gone.txt\nadded    tests/new.spec.ts\n');
    // The user's checkout is untouched.
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(firstSha);
  });

  it('says «no changes» for an empty diff and makes no commit', () => {
    const w = make();
    const d = commitDraft(w);
    expect(d).toEqual({ files: [], diff: '' });
    expect(formatDiffSummary(d)).toBe('no changes\n');
    expect(git(w.path, 'rev-parse', 'HEAD')).toBe(secondSha);
  });
});

describe('pushTaskBranch — confirmation', () => {
  const onOrigin = (): string => git(tmp, 'ls-remote', '--heads', origin, 'automation/t-1');

  it('pushes nothing without an explicit confirmation', () => {
    const w = make();
    writeInWorktree(w.path, 'x.txt', 'x');
    commitDraft(w);
    expect(() => pushTaskBranch(w)).toThrow(/needs an explicit confirmation/);
    expect(() => pushTaskBranch(w, { confirmed: false })).toThrow(/needs an explicit confirmation/);
    expect(onOrigin()).toBe('');
  });

  it('pushes the branch once confirmed', () => {
    const w = make();
    writeInWorktree(w.path, 'x.txt', 'x');
    const d = commitDraft(w);
    pushTaskBranch(w, { confirmed: true });
    expect(onOrigin()).toContain(d.commit!);
  });
});

describe('cleanupTaskWorktree', () => {
  const gone = (w: TaskWorktree): void => {
    expect(worktreeList()).not.toContain(w.path.split(path.sep).join('/'));
    expect(worktreeList()).not.toContain('automation/t-1');
    expect(fs.existsSync(w.path)).toBe(false);
    expect(fs.existsSync(path.dirname(w.path))).toBe(false);
  };

  it('removes a worktree with no changes: no entry in git worktree list, no folder, no branch', () => {
    const w = make();
    commitDraft(w);
    expect(cleanupTaskWorktree(w)).toEqual({ removed: true });
    gone(w);
    expect(git(repo, 'branch', '--list', 'automation/t-1')).toBe('');
  });

  it('keeps a worktree with uncommitted changes and says why', () => {
    const w = make();
    writeInWorktree(w.path, 'x.txt', 'x');
    const r = cleanupTaskWorktree(w);
    expect(r.removed).toBe(false);
    expect(r.reason).toMatch(/uncommitted changes/);
    expect(fs.readFileSync(path.join(w.path, 'x.txt'), 'utf8')).toBe('x');
    expect(worktreeList()).toContain('automation/t-1');
  });

  it('keeps a worktree whose draft commit origin does not have, and says why', () => {
    const w = make();
    writeInWorktree(w.path, 'x.txt', 'x');
    commitDraft(w);
    const r = cleanupTaskWorktree(w);
    expect(r.removed).toBe(false);
    expect(r.reason).toMatch(/1 commit\(s\) that origin does not have/);
    expect(fs.existsSync(w.path)).toBe(true);
  });

  it('removes the worktree once its commits are on origin, and keeps the branch', () => {
    const w = make();
    writeInWorktree(w.path, 'x.txt', 'x');
    commitDraft(w);
    pushTaskBranch(w, { confirmed: true });
    expect(cleanupTaskWorktree(w)).toEqual({ removed: true });
    expect(worktreeList()).not.toContain('automation/t-1');
    expect(fs.existsSync(w.path)).toBe(false);
    expect(git(repo, 'branch', '--list', 'automation/t-1')).toContain('automation/t-1');
  });
});
