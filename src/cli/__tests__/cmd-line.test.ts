import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { cmdLine } from '../cmd-line.js';

it('an argument with a line break is refused, a plain word is not quoted', () => {
  expect(() => cmdLine(['npx', 'a\nb'])).toThrow(/line break/);
  expect(cmdLine(['npx', 'a & b', '%S%'])).toBe('npx "a & b" ""^%"S"^%""');
});

// CI has no Windows machine; run it on one after a change of `cmdLine`.
it.skipIf(process.platform !== 'win32')('cmd.exe hands every argument over as written: to a shim found through PATH, to a program, to a shim by its path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-cmd-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'show.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  // The shape npm gives its shims.
  fs.writeFileSync(path.join(bin, 'show.cmd'), '@ECHO off\r\nSETLOCAL\r\nSET "NODE_EXE=node"\r\n"%NODE_EXE%" "%~dp0\\show.js" %*\r\n');
  const env = { ...process.env, PATH: `${bin};${process.env.PATH}`, FAKE: 'x"&echo INJECTED&rem "', S: 'secret' };
  const hostile = ['a & echo HACK & rem', 'a|b > c', 'say "x & echo HACK" y', 'C:\\dir\\', 'back\\"s', '(a) ^ é', '%S%', '%FAKE%', '100%', '%', '%%S%%', 'a\\%S%', '"%FAKE%" & echo HACK', '%S:~0,2%', '50% & echo HACK %', '!S!', '', 'x"%S%"&echo HACK'];
  for (const [name, argv] of [['shim', ['show', ...hostile]], ['exe', ['node', path.join(bin, 'show.js'), ...hostile]], ['full', [path.join(bin, 'show.cmd'), ...hostile]]] as const) {
    const r = spawnSync(cmdLine(argv), [], { shell: true, cwd: dir, env, encoding: 'utf8' });
    expect({ name, err: r.stderr, out: JSON.parse(r.stdout) }).toEqual({ name, err: '', out: hostile });
  }
  expect(spawnSync(cmdLine(['npm', '--version']), [], { shell: true, cwd: dir, encoding: 'utf8' }).status).toBe(0);
  for (const argv of [['cmd', '/c', 'echo hi && echo there'], ['cmd', '/d', '/s', '/c', 'echo hi && echo there']])
    expect(spawnSync(cmdLine(argv), [], { shell: true, encoding: 'utf8' }).stdout.split(/\s+/)).toEqual(['hi', 'there', '']);
  expect(spawnSync(cmdLine(['call', 'npm', '--version']), [], { shell: true, cwd: dir, encoding: 'utf8' }).status).toBe(0);
  fs.rmSync(dir, { recursive: true });
}, 120_000);
