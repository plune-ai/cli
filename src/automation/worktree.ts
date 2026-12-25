// The worktree of an automation task: the code an agent writes goes to its own checkout and branch, never into the
// user's working copy.
//
// - The branch `automation/<task-id>` starts from `origin/<default>` after a fetch; the default branch is what
//   `origin/HEAD` names, so a local branch that fell behind is never the base.
// - Every write goes through `writeInWorktree`, which refuses a path that leaves the worktree (`..`, an absolute
//   path, a symlink that points outside).
// - The diff is taken from the fork point and covers new, changed and deleted files; the result is a draft commit
//   in the worktree, which nobody pushes without saying so (`pushTaskBranch`).
// - Cleanup removes the worktree only when nothing would be lost; otherwise it keeps it and says why.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { GitConfigRefusedError, gitSync } from '../cli/git.js';

/** The worktree was not made, a write was refused, or a push was not confirmed; the message says why. (exit 2) */
export class WorktreeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeRefusedError';
  }
}

export interface TaskWorktree {
  taskId: string;
  /** The top of the user's checkout. */
  repo: string;
  /** The worktree's folder, outside `repo`. */
  path: string;
  branch: string;
  /** `origin/<default>`, as `origin/HEAD` named it. */
  baseRef: string;
  /** The commit the branch started from: the fork point of every diff. */
  baseSha: string;
}

export interface DiffEntry {
  status: 'added' | 'modified' | 'deleted';
  path: string;
}

export interface WorktreeDiff {
  files: DiffEntry[];
  /** Unified diff from the fork point; `''` when nothing changed. */
  diff: string;
  /** The draft commit made for these changes; absent when there were none. */
  commit?: string;
}

export interface CleanupResult {
  removed: boolean;
  /** Why the worktree was kept, and what to do about it. */
  reason?: string;
}

/** Raw stdout of git, kept as it is (a diff ends with its newline). */
function gitRaw(cwd: string, args: string[]): string {
  try {
    return gitSync(['-c', 'core.quotePath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    if (err instanceof GitConfigRefusedError) throw new WorktreeRefusedError(err.message);
    const stderr = (err as { stderr?: string }).stderr?.toString().trim();
    throw new WorktreeRefusedError(`git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

const git = (cwd: string, args: string[]): string => gitRaw(cwd, args).trim();

const gitOk = (cwd: string, args: string[]): boolean => {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
};

const isInside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** `origin/<default>` as `origin/HEAD` names it; asks the remote once when the clone never recorded it. */
function originDefault(repo: string): string {
  const read = (): string | undefined => {
    try {
      return git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    } catch {
      return undefined;
    }
  };
  const ref = read() ?? (gitOk(repo, ['remote', 'set-head', 'origin', '--auto']) ? read() : undefined);
  if (ref === undefined) throw new WorktreeRefusedError("origin's default branch is unknown: origin/HEAD is not set and the remote did not name it.");
  return ref;
}

/** Where a task's worktree goes when no folder is named: `<checkout>-automation/<task>`, beside the checkout. */
export const taskWorktreeDefault = (repo: string, taskId: string): string => path.join(path.dirname(repo), `${path.basename(repo)}-automation`, taskId);

/**
 * Make the task's worktree and branch. Refused, with the reason, when the task id is not a plain name, when the
 * branch already exists here or on origin, or when the target folder already holds files.
 */
export function createTaskWorktree(opts: { repo: string; taskId: string; dir?: string }): TaskWorktree {
  const { taskId } = opts;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(taskId) || taskId.includes('..') || taskId.endsWith('.lock'))
    throw new WorktreeRefusedError(`Task id '${taskId}' cannot name a branch: letters, digits, '.', '_' and '-' only.`);
  const repo = fs.realpathSync(git(opts.repo, ['rev-parse', '--show-toplevel']));
  const branch = `automation/${taskId}`;
  const target = path.resolve(opts.dir ?? taskWorktreeDefault(repo, taskId));
  if (isInside(repo, target)) throw new WorktreeRefusedError(`The worktree must be outside the checkout: ${target} is inside ${repo}.`);

  git(repo, ['fetch', '--quiet', 'origin']);
  const baseRef = originDefault(repo);
  if (gitOk(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]))
    throw new WorktreeRefusedError(`Branch ${branch} already exists here; finish or remove it first.`);
  if (gitOk(repo, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]))
    throw new WorktreeRefusedError(`Branch ${branch} already exists on origin; finish or remove it first.`);
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0)
    throw new WorktreeRefusedError(`${target} already holds files; it is not overwritten.`);

  const baseSha = git(repo, ['rev-parse', `${baseRef}^{commit}`]);
  git(repo, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, target, baseSha]);
  return { taskId, repo, path: fs.realpathSync(target), branch, baseRef, baseSha };
}

/**
 * The absolute path for `rel` inside the worktree, or a refusal: an absolute or drive path, a path that climbs out,
 * the worktree's `.git`, or a path whose nearest existing part resolves (through a symlink or junction) outside.
 */
export function resolveInWorktree(worktree: string, given: string): string {
  // A backslash separates on Windows and is a plain character elsewhere: read as a separator everywhere, so a
  // path that climbs out with backslashes is refused on every OS alike.
  const rel = given.replace(/\\/g, '/');
  if (rel === '' || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel))
    throw new WorktreeRefusedError(`Refused: '${rel}' is not a path relative to the worktree.`);
  const root = fs.realpathSync(worktree);
  const target = path.resolve(root, rel);
  if (!isInside(root, target) || target === root) throw new WorktreeRefusedError(`Refused: '${rel}' leaves the worktree.`);
  if (path.relative(root, target).split(path.sep)[0]?.toLowerCase() === '.git')
    throw new WorktreeRefusedError(`Refused: '${rel}' is inside .git.`);
  // The nearest part that exists decides where the write lands; a symlink anywhere on the way is followed here.
  let existing = target;
  while (!fs.existsSync(existing)) {
    if (fs.lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new WorktreeRefusedError(`Refused: '${rel}' goes through a broken symlink.`);
    existing = path.dirname(existing);
  }
  if (!isInside(root, fs.realpathSync(existing))) throw new WorktreeRefusedError(`Refused: '${rel}' resolves outside the worktree.`);
  return target;
}

/** Write a file inside the worktree; every write the agent makes goes through here. */
export function writeInWorktree(worktree: string, rel: string, content: string): void {
  const target = resolveInWorktree(worktree, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

const STATUS: Record<string, DiffEntry['status']> = { A: 'added', M: 'modified', D: 'deleted', T: 'modified' };

/** Stage everything (untracked too), make a draft commit when anything changed, and return the diff from the fork point. */
export function commitDraft(wt: TaskWorktree): WorktreeDiff {
  git(wt.path, ['add', '--all']);
  let commit: string | undefined;
  if (!gitOk(wt.path, ['diff', '--cached', '--quiet'])) {
    git(wt.path, ['commit', '--quiet', '--no-verify', '-m', `draft: automation task ${wt.taskId}`]);
    commit = git(wt.path, ['rev-parse', 'HEAD']);
  }
  const fork = git(wt.path, ['merge-base', 'HEAD', wt.baseSha]);
  const files = git(wt.path, ['diff', '--no-renames', '--name-status', fork, 'HEAD'])
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const [code, ...rest] = l.split('\t');
      return { status: STATUS[code!.charAt(0)] ?? 'modified', path: rest.join('\t') };
    });
  const diff = files.length === 0 ? '' : gitRaw(wt.path, ['diff', '--no-renames', fork, 'HEAD']);
  return { files, diff, ...(commit === undefined ? {} : { commit }) };
}

/** The lines a person reads: each file with what happened to it, or that nothing changed. */
export function formatDiffSummary(d: WorktreeDiff): string {
  if (d.files.length === 0) return 'no changes\n';
  return d.files.map((f) => `${f.status.padEnd(8)} ${f.path}`).join('\n') + '\n';
}

/** Push the task's branch to origin. Without `confirmed: true` nothing leaves the machine. */
export function pushTaskBranch(wt: TaskWorktree, opts: { confirmed?: boolean } = {}): void {
  if (opts.confirmed !== true)
    throw new WorktreeRefusedError(`Not pushed: pushing ${wt.branch} needs an explicit confirmation from a person.`);
  git(wt.path, ['push', '--quiet', 'origin', `${wt.branch}:refs/heads/${wt.branch}`]);
}

/**
 * After the task is done or cancelled. Nothing would be lost → the worktree goes (and the branch, when it holds no
 * commit), with no entry left in `git worktree list` and no folder. Uncommitted changes, or commits that origin does
 * not have → kept, with the reason.
 */
export function cleanupTaskWorktree(wt: TaskWorktree): CleanupResult {
  if (!fs.existsSync(wt.path)) {
    git(wt.repo, ['worktree', 'prune']);
    return { removed: true };
  }
  const dirty = git(wt.path, ['status', '--porcelain', '--untracked-files=all']);
  if (dirty !== '')
    return { removed: false, reason: `Kept ${wt.path}: it has uncommitted changes. Commit or discard them, then remove it with: git worktree remove "${wt.path}"` };
  const head = git(wt.path, ['rev-parse', 'HEAD']);
  const unpushed = git(wt.path, ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin']);
  if (head !== wt.baseSha && unpushed !== '0')
    return {
      removed: false,
      reason: `Kept ${wt.path}: ${wt.branch} has ${unpushed} commit(s) that origin does not have. Push them (confirmed), or remove it with: git worktree remove "${wt.path}" && git branch -D ${wt.branch}`,
    };
  git(wt.repo, ['worktree', 'remove', wt.path]);
  // ponytail: git on Windows can leave the folder behind after a remove; it is no longer a worktree, so it goes.
  if (fs.existsSync(wt.path)) fs.rmSync(wt.path, { recursive: true, force: true });
  git(wt.repo, ['worktree', 'prune']);
  if (head === wt.baseSha) git(wt.repo, ['branch', '--quiet', '-D', wt.branch]);
  // The parent folder made for task worktrees goes too when this was the last one in it.
  const parent = path.dirname(wt.path);
  if (path.basename(parent) === `${path.basename(wt.repo)}-automation` && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  return { removed: true };
}
