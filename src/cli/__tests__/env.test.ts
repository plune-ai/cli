import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadEnv } from '../env.js';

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
  'NODE_OPTIONS',
  'GIT_SSH_COMMAND',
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
    const load = (text: string): string => {
      let out = '';
      const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => ((out += String(chunk)), true));
      try {
        fs.writeFileSync(path.join(tmpDir, '.env'), text);
        loadEnv(tmpDir);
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
