import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';

const NO_CWD = 'NoDefaultCurrentDirectoryInExePath';

/**
 * `git` from PATH and only from there. Windows looks for a program in the current folder first, and here that folder is a project: a
 * `git.exe` lying in it would be the one that runs. The variable is what turns that off, for this one call: a command the user names
 * may well be in their folder.
 */
export function gitSync(args: string[], options: ExecFileSyncOptionsWithStringEncoding): string {
  const before = process.env[NO_CWD];
  process.env[NO_CWD] = '1';
  try {
    return execFileSync('git', args, options);
  } finally {
    if (before === undefined) delete process.env[NO_CWD];
    else process.env[NO_CWD] = before;
  }
}
