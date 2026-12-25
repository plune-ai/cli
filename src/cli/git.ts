import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import * as path from 'node:path';

const NO_CWD = 'NoDefaultCurrentDirectoryInExePath';

/**
 * Settings by which git starts a program (or writes a file git was not asked for) in the commands this CLI runs. `core.fsmonitor`, the
 * hooks and the diff programs are not here: those are off for every call.
 */
const STARTS =
  '^(core\\.(hookspath|sshcommand|askpass|gitproxy|alternaterefscommand)|credential\\.(.*\\.)?helper|filter\\..*\\.(clean|smudge|process|required)' +
  '|gpg\\.(.*\\.)?(program|defaultkeycommand)|remote\\..*\\.(uploadpack|receivepack)|protocol\\.ext\\.allow|hook\\..*\\.command|http\\.(.*\\.)?savecookies)$';

/** Of these the first value wins, so one on the command line comes too late; a name with `=` cannot be written there at all. */
const NOT_UNDONE = /^(core\.gitproxy|remote\..*\.(uploadpack|receivepack))$|=/;

/** The repository's own config names a program, and nothing here can keep git from starting it: git is not run. */
export class GitConfigRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitConfigRefusedError';
  }
}

/**
 * The `-c` options that take back what the repository's config says git should start, and leave what the person set for themselves
 * (their global and system config, their environment). The config of a repository comes with its folder, as a `.env` does.
 */
function ownProgramsOnly(options: ExecFileSyncOptionsWithStringEncoding): string[] {
  let listed: string;
  try {
    listed = execFileSync('git', ['config', '-z', '--show-scope', '--get-regexp', STARTS], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
  } catch (err) {
    const status = (err as { status?: number | null }).status;
    if (status === 129) throw new GitConfigRefusedError('git 2.26 or newer is needed: an older one does not say which settings come from the project.');
    if (status !== 1) throw err; // 1: there are none
    listed = '';
  }
  const undo: string[] = [];
  const own: string[] = [];
  const fields = listed.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [key, ...rest] = fields[i + 1]!.split('\n') as [string, ...string[]];
    // A key with no `=` in the file is a yes, and is written the same way here.
    const setting = rest.length === 0 ? key : `${key}=${rest.join('\n')}`;
    if (fields[i] !== 'local' && fields[i] !== 'worktree') {
      // A hooks folder written relative to the project is the project's.
      if (key === 'core.hookspath' && !path.isAbsolute(rest.join('\n')) && !rest.join('\n').startsWith('~')) continue;
      if (!key.includes('=')) own.push('-c', setting);
    } else if (NOT_UNDONE.test(key)) {
      throw new GitConfigRefusedError(`git is not run here: the config of this repository sets ${JSON.stringify(key)}, which names a program to start. Look at it in .git/config, and take it out if it is not yours.`);
    } else if (key.startsWith('hook.')) undo.push('-c', `${key.replace(/command$/, 'enabled')}=false`);
    else if (key !== 'core.hookspath' && key !== 'protocol.ext.allow') undo.push('-c', `${key}=${key === 'core.sshcommand' ? 'ssh' : ''}`);
  }
  // An empty value takes a setting back, and empties a list; then the person's own, in their order.
  return [...undo, '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', ...own];
}

/** No program for the state of the files, no clean-up in the background, nothing done in submodules, whose config is their own. */
const ALWAYS = ['core.fsmonitor=false', 'gc.auto=0', 'maintenance.auto=false', 'submodule.recurse=false', 'fetch.recurseSubmodules=false', 'push.recurseSubmodules=no'].flatMap((s) => ['-c', s]);

/**
 * `git` from PATH and only from there, and no program that the repository names. Windows looks for a program in the current folder first,
 * and here that folder is a project: a `git.exe` lying in it would be the one that runs. The variable is what turns that off, for this one
 * call: a command the user names may well be in their folder.
 */
export function gitSync(args: string[], options: ExecFileSyncOptionsWithStringEncoding): string {
  const before = process.env[NO_CWD];
  process.env[NO_CWD] = '1';
  try {
    const at = args.findIndex((arg, i) => !arg.startsWith('-') && args[i - 1] !== '-c');
    const safe = args[at] === 'diff' ? [...args.slice(0, at + 1), '--no-ext-diff', '--no-textconv', ...args.slice(at + 1)] : args;
    return execFileSync('git', [...ALWAYS, ...ownProgramsOnly(options), ...safe], options);
  } finally {
    if (before === undefined) delete process.env[NO_CWD];
    else process.env[NO_CWD] = before;
  }
}
