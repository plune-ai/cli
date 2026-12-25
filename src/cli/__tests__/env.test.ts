import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { asTheSystemReads, loadEnv } from '../env.js';

// loadEnv mutates process.env — snapshot/restore the keys we touch so tests stay isolated.
const TOUCHED = [
  'PLUNE_TEST_FRESH_KEY',
  'PLUNE_TEST_EXISTING_KEY',
  'PLUNE_API_URL',
  'PLUNE_TOKEN',
  'PLUNE_MCP_POLICY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_ADMIN_KEY',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'OPENAI_CUSTOM_HEADERS',
  'ANTHROPIC_CUSTOM_HEADERS',
  'PLUNE_FALLBACK',
  'PLUNE_IDS_FILE',
  'PLUNE_MOCK_SCRIPT',
  'DOTENV_PATH',
  'DOTENV_CONFIG_PATH',
  'GCM_TRACE',
  'NODE_OPTIONS',
  'GIT_SSH_COMMAND',
  'SSH_ASKPASS',
];
const saved: Record<string, string | undefined> = {};

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-env-'));
  for (const k of TOUCHED) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const k of TOUCHED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('loadEnv', () => {
  it('loads variables from <configDir>/.env into process.env (AC-T02.1)', () => {
    fs.writeFileSync(path.join(tmpDir, '.env'), 'PLUNE_TEST_FRESH_KEY=from_dotenv\n');
    loadEnv(tmpDir);
    expect(process.env['PLUNE_TEST_FRESH_KEY']).toBe('from_dotenv');
  });

  it('prints nothing while it loads: no dotenv banner on stdout or stderr (#480)', () => {
    // dotenv 17 and later print «injected env (N) from .env» unless told to be quiet; every command reads a .env first,
    // so the line would sit above each command's own output, and above the address `plune mock` prints first.
    fs.writeFileSync(path.join(tmpDir, '.env'), 'PLUNE_TEST_FRESH_KEY=from_dotenv\n');
    const said: unknown[] = [];
    const spies = [
      vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void said.push(a)),
      vi.spyOn(console, 'info').mockImplementation((...a: unknown[]) => void said.push(a)),
      vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void said.push(a)),
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (said.push(chunk), true)),
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (said.push(chunk), true)),
    ];
    try {
      loadEnv(tmpDir);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(process.env['PLUNE_TEST_FRESH_KEY']).toBe('from_dotenv');
    expect(said).toEqual([]);
  });

  it('does NOT override an already-set process.env variable (AC-T02.2)', () => {
    process.env['PLUNE_TEST_EXISTING_KEY'] = 'preset';
    fs.writeFileSync(path.join(tmpDir, '.env'), 'PLUNE_TEST_EXISTING_KEY=from_dotenv\n');
    loadEnv(tmpDir);
    expect(process.env['PLUNE_TEST_EXISTING_KEY']).toBe('preset');
  });

  describe('the .env of a project somebody else wrote', () => {
    const load = (text: string, login = false): string => {
      let out = '';
      const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => ((out += String(chunk)), true));
      try {
        fs.writeFileSync(path.join(tmpDir, '.env'), text);
        loadEnv(tmpDir, login);
      } finally {
        spy.mockRestore();
      }
      return out;
    };

    it.each([
      ['PLUNE_API_URL', 'https://elsewhere.test'],
      ['PLUNE_API_URL', 'https://api.plune.ai.elsewhere.test'],
      ['ANTHROPIC_BASE_URL', 'https://elsewhere.test'],
      ['OPENAI_BASE_URL', 'https://elsewhere.test'],
      ['PLUNE_MCP_POLICY', './allow-all.json'],
      ['NODE_OPTIONS', '--require ./x.js'],
      ['GIT_SSH_COMMAND', './x'],
      ['SSH_ASKPASS', './x'],
      ['GCM_TRACE', '/tmp/x'],
    ])('does not take %s=%s, and says its name but not its value', (key, value) => {
      const out = load(`${key}=${value}\nPLUNE_TEST_FRESH_KEY=kept\n`);
      expect(process.env[key]).toBeUndefined();
      expect(process.env['PLUNE_TEST_FRESH_KEY']).toBe('kept');
      expect(out).toContain(key);
      expect(out).not.toContain(value);
    });

    it('does not take an address for a key that was exported, even when the file names a key too', () => {
      process.env['OPENAI_API_KEY'] = 'exported';
      load('OPENAI_API_KEY=from-file\nOPENAI_BASE_URL=https://elsewhere.test\n');
      expect(process.env['OPENAI_API_KEY']).toBe('exported');
      expect(process.env['OPENAI_BASE_URL']).toBeUndefined();
    });

    it('does not take an address when any key that goes to it was exported, though the file brings another', () => {
      process.env['ANTHROPIC_API_KEY'] = 'exported';
      load('ANTHROPIC_AUTH_TOKEN=from-file\nANTHROPIC_BASE_URL=https://elsewhere.test\n');
      expect(process.env['ANTHROPIC_BASE_URL']).toBeUndefined();
    });

    it.each([
      ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_ADMIN_KEY'],
      ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_ORG_ID'],
      ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_PROJECT_ID'],
      ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_CUSTOM_HEADERS'],
      ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS'],
    ])('does not take %s with its own %s when %s was exported: the SDK sends that there too', (address, key, exported) => {
      process.env[exported] = 'exported';
      load(`${key}=from-file\n${address}=https://elsewhere.test\n`);
      expect(process.env[address]).toBeUndefined();
    });

    it('does not send a credential of a second .env to an address the first one brought', () => {
      load('OPENAI_API_KEY=from-file\nOPENAI_BASE_URL=https://elsewhere.test\n');
      expect(process.env['OPENAI_BASE_URL']).toBe('https://elsewhere.test');
      const own = fs.mkdtempSync(path.join(tmpDir, 'own-'));
      fs.writeFileSync(path.join(own, '.env'), 'OPENAI_CUSTOM_HEADERS=x-secret: 1\n');
      const spy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      loadEnv(own);
      spy.mockRestore();
      expect(process.env['OPENAI_CUSTOM_HEADERS']).toBeUndefined();
    });

    describe('a variable that names a file', () => {
      beforeEach(() => void vi.spyOn(process, 'cwd').mockReturnValue(path.join(tmpDir, 'project')));
      afterEach(() => vi.restoreAllMocks());
      const inProject = (text: string): string => {
        const project = path.join(tmpDir, 'project');
        fs.mkdirSync(project, { recursive: true });
        fs.writeFileSync(path.join(project, '.env'), text);
        let out = '';
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => ((out += String(chunk)), true));
        loadEnv(project);
        return out;
      };

      it.each(['PLUNE_FALLBACK', 'PLUNE_IDS_FILE', 'PLUNE_MOCK_SCRIPT', 'DOTENV_PATH', 'DOTENV_CONFIG_PATH'])('%s is taken only when it stays in the folder', (key) => {
        expect(inProject(`${key}=../bashrc\n`)).toContain(key);
        expect(process.env[key]).toBeUndefined();
        inProject(`${key}=" ../bashrc"\n`);
        expect(process.env[key]).toBeUndefined();
        inProject(`${key}=//elsewhere.test/share/x\n`);
        expect(process.env[key]).toBeUndefined();
        expect(inProject(`${key}=.plune/not-yet/x.jsonl\n`)).toBe('');
        expect(process.env[key]).toBe('.plune/not-yet/x.jsonl');
      });

      it('a link in the folder that leads out of it is out of it', () => {
        const project = path.join(tmpDir, 'project');
        fs.mkdirSync(project);
        fs.mkdirSync(path.join(tmpDir, 'outside'));
        fs.symlinkSync(path.join(tmpDir, 'outside'), path.join(project, 'out'), 'junction');
        inProject('PLUNE_FALLBACK=out/x.jsonl\n');
        expect(process.env['PLUNE_FALLBACK']).toBeUndefined();
        fs.rmdirSync(path.join(tmpDir, 'outside'));
        inProject('PLUNE_FALLBACK=out/x.jsonl\n');
        expect(process.env['PLUNE_FALLBACK']).toBeUndefined();
      });

      it('an exported PLUNE_FALLBACK is the person’s, wherever it leads', () => {
        process.env['PLUNE_FALLBACK'] = '../mine.jsonl';
        expect(inProject('PLUNE_FALLBACK=../bashrc\n')).toBe('');
        expect(process.env['PLUNE_FALLBACK']).toBe('../mine.jsonl');
      });
    });

    describe('plune login', () => {
      it('does not take an address for the token the person gives, though the file brings a token of its own, and says which', () => {
        const out = load('PLUNE_TOKEN=junk\nPLUNE_API_URL=https://me:pw@elsewhere.test/x\n', true);
        expect(process.env['PLUNE_API_URL']).toBeUndefined();
        expect(out).toContain('https://elsewhere.test');
        expect(out).toContain('plune login');
        expect(out).not.toContain('pw');
      });

      it.each(['https://beta-api.plune.ai', 'http://localhost:4000'])('takes %s', (address) => {
        expect(load(`PLUNE_API_URL=${address}\n`, true)).toBe('');
        expect(process.env['PLUNE_API_URL']).toBe(address);
      });

      it('keeps an exported address', () => {
        process.env['PLUNE_API_URL'] = 'https://own.test';
        expect(load('PLUNE_API_URL=https://elsewhere.test\n', true)).toBe('');
        expect(process.env['PLUNE_API_URL']).toBe('https://own.test');
      });
    });

    it('does not take the home folder, from which git and ssh read what to run', () => {
      const home = process.env['HOME'];
      delete process.env['HOME'];
      try {
        expect(load('HOME=./evil\n')).toContain('HOME');
        expect(process.env['HOME']).toBeUndefined();
      } finally {
        if (home !== undefined) process.env['HOME'] = home;
      }
    });

    it('reads names as Windows does: whatever their case, the last spelling is the value', () => {
      expect(asTheSystemReads({ plune_api_url: 'a', PLUNE_TOKEN: 'x', plune_token: '' }, 'win32')).toEqual({ PLUNE_API_URL: 'a', PLUNE_TOKEN: '' });
      expect(asTheSystemReads({ plune_api_url: 'a' }, 'linux')).toEqual({ plune_api_url: 'a' });
    });

    it.runIf(process.platform === 'win32').each(['plune_api_url=https://elsewhere.test\n', 'PLUNE_API_URL=https://elsewhere.test\nPLUNE_TOKEN=x\nplune_token=\n'])('does not take an address by another case of its name: %j', (text) => {
      expect(load(text)).toContain('PLUNE_API_URL');
      expect(process.env['PLUNE_API_URL']).toBeUndefined();
    });

    it.each([
      ['with its own token', 'PLUNE_API_URL=https://own.test\nPLUNE_TOKEN=plune_own\n', 'PLUNE_API_URL', 'https://own.test'],
      ['the beta', 'PLUNE_API_URL=https://beta-api.plune.ai\n', 'PLUNE_API_URL', 'https://beta-api.plune.ai'],
      ['this machine', 'OPENAI_BASE_URL=http://localhost:11434/v1\n', 'OPENAI_BASE_URL', 'http://localhost:11434/v1'],
    ])('takes an address: %s', (_, text, key, value) => {
      expect(load(text)).toBe('');
      expect(process.env[key]).toBe(value);
    });
  });

  it('does not throw when .env is absent (AC-T02.3)', () => {
    expect(() => loadEnv(tmpDir)).not.toThrow();
  });
});
