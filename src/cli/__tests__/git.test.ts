import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitConfigRefusedError, gitSync } from '../git.js';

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
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs the git of PATH, not a git.exe lying in the folder, and leaves the environment as it was', () => {
    // On Windows any program will do for the one in the folder: `where.exe` does not answer `--version` as git does.
    if (process.platform === 'win32') fs.copyFileSync(path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'where.exe'), path.join(dir, 'git.exe'));
    expect(gitSync(['--version'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).toMatch(/^git version /);
    expect(process.env[VAR]).toBeUndefined();
  });

  describe('in a repository somebody else set up', () => {
    let repo: string;
    let ran: string;
    let mine: string;
    /** A command for the config that leaves a file behind when it runs. */
    let bait: string;
    // Input only for a command that reads it: one that ends first gives EPIPE.
    const opts = (args: string[] = []) => ({
      cwd: repo,
      encoding: 'utf8' as const,
      stdio: ['pipe', 'pipe', 'ignore'] as ['pipe', 'pipe', 'ignore'],
      ...(args[0] === 'credential' || args[0] === 'hash-object' ? { input: 'protocol=https\nhost=x.invalid\n\n' } : {}),
    });
    const git = (...args: string[]): string => execFileSync('git', args, opts(args));
    const personal = (...args: string[]): string => execFileSync('git', ['config', '--file', mine, ...args], opts());
    let turn = 1000;
    /** What each command needs to have work to do: a tracked file that changed, of the same size, or git need not read it. */
    const touch = (): void => fs.writeFileSync(path.join(repo, 'a.txt'), `${(turn += 1)}\n`);
    const tryTo = (run: () => unknown): void => {
      try {
        run();
      } catch {
        // A command that fails is fine here: what counts is which program ran.
      }
    };

    beforeEach(() => {
      repo = path.join(dir, 'repo');
      mine = path.join(dir, 'gitconfig');
      ran = path.join(dir, 'ran').replace(/\\/g, '/');
      bait = `touch '${ran}'; cat; false`;
      fs.mkdirSync(repo);
      fs.writeFileSync(mine, '');
      vi.stubEnv('GIT_CONFIG_GLOBAL', mine);
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GIT_TERMINAL_PROMPT', '0');
      vi.stubEnv('GIT_ASKPASS', '');
      vi.stubEnv('SSH_ASKPASS', '');
      personal('user.name', 'T');
      personal('user.email', 't@example.test');
      git('init', '--quiet');
      fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=x diff=x\n');
      touch();
      git('add', '.');
      git('commit', '--quiet', '-m', 'one');
      git('remote', 'add', 'origin', 'ssh://127.0.0.1:1/x.git');
    });

    it.each<[string, string[], string[]]>([
      ['core.fsmonitor', ['core.fsmonitor'], ['status', '--porcelain']],
      ['core.fsmonitor', ['core.fsmonitor'], ['ls-files', '-m']],
      ['a clean filter', ['filter.x.clean'], ['status', '--porcelain']],
      ['a filter process', ['filter.x.process'], ['status', '--porcelain']],
      ['an external diff', ['diff.external'], ['diff']],
      ['a diff driver', ['diff.x.command'], ['diff']],
      ['a textconv', ['diff.x.textconv'], ['diff']],
      ['core.sshCommand', ['core.sshCommand'], ['fetch', '--quiet', 'origin']],
      ['core.sshCommand', ['core.sshCommand'], ['push', '--quiet', 'origin', 'HEAD:x']],
      ['a credential helper', ['credential.helper'], ['credential', 'fill']],
      ['a credential helper of one host', ['credential.https://x.invalid.helper'], ['credential', 'fill']],
      ['the signing program', ['gpg.program'], ['commit', '--quiet', '-S', '--allow-empty', '-m', 'two']],
    ])('does not run %s that the repository names', (_, [key], args) => {
      // The signing program is a file, every other one a line for the shell.
      const script = path.join(dir, 'sign.sh').replace(/\\/g, '/');
      fs.writeFileSync(script, `#!/bin/sh\n${bait}\n`, { mode: 0o755 });
      git('config', key!, key === 'gpg.program' ? script : key!.startsWith('credential') ? `!${bait}` : bait);
      touch();
      tryTo(() => git(...args));
      expect(fs.existsSync(ran), 'plain git runs it').toBe(true);
      fs.rmSync(ran);
      touch();
      tryTo(() => gitSync(args, opts(args)));
      expect(fs.existsSync(ran)).toBe(false);
    });

    it('does not run a hook of the repository, and `git status` alone has one', () => {
      const hook = path.join(repo, '.git', 'hooks', 'post-index-change');
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, `#!/bin/sh\n${bait}\n`, { mode: 0o755 });
      // The same content with another time: the index is written again.
      const again = (): void => fs.utimesSync(path.join(repo, 'a.txt'), new Date(), new Date(Date.now() - 1e7 * Math.random()));
      again();
      git('status', '--porcelain');
      expect(fs.existsSync(ran), 'plain git runs it').toBe(true);
      fs.rmSync(ran);
      again();
      gitSync(['status', '--porcelain'], opts());
      expect(fs.existsSync(ran)).toBe(false);
    });

    it('keeps what the person set for themselves: their credential helper and their filter', () => {
      personal('credential.helper', '!f() { echo username=me; echo password=mine; }; f');
      personal('filter.x.clean', 'echo mine');
      git('config', 'credential.helper', `!${bait}`);
      git('config', 'filter.x.clean', bait);
      expect(gitSync(['credential', 'fill'], opts(['credential']))).toContain('password=mine');
      expect(gitSync(['hash-object', '--path=a.txt', '--stdin'], opts(['hash-object']))).toBe(execFileSync('git', ['hash-object', '--stdin'], { ...opts(), input: 'mine\n' }));
      expect(fs.existsSync(ran)).toBe(false);
    });

    it.each(['remote.origin.uploadpack', 'remote.origin.receivepack', 'core.gitProxy', 'filter.a=b.clean'])('stops at %s, which a command line cannot undo, and names it', (key) => {
      git('config', key, bait);
      expect(() => gitSync(['status'], opts())).toThrow(GitConfigRefusedError);
      expect(() => gitSync(['status'], opts())).toThrow(key.toLowerCase());
    });
  });
});
