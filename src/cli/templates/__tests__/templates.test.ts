import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from 'yaml';
import {
  writeTemplateFile,
  EXAMPLE_JSONL_TPL,
  ENV_EXAMPLE_TPL,
  PLUNE_YAML_TPL,
} from '../index.js';
import { PRICE_TABLE } from '../../../providers/prices.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-tpl-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('writeTemplateFile', () => {
  it('writes a new file (creating parent dirs) and returns "written" (AC-T03.1)', () => {
    const result = writeTemplateFile(tmp, 'datasets/example.jsonl', EXAMPLE_JSONL_TPL, false);
    expect(result).toBe('written');
    expect(fs.existsSync(path.join(tmp, 'datasets', 'example.jsonl'))).toBe(true);
  });

  it('skips an existing file when force=false and preserves it (AC-T03.2)', () => {
    const rel = '.env.example';
    fs.writeFileSync(path.join(tmp, rel), 'OLD CONTENT');
    const result = writeTemplateFile(tmp, rel, ENV_EXAMPLE_TPL, false);
    expect(result).toBe('skipped');
    expect(fs.readFileSync(path.join(tmp, rel), 'utf8')).toBe('OLD CONTENT');
  });

  it('overwrites an existing file when force=true (AC-T03.3)', () => {
    const rel = '.env.example';
    fs.writeFileSync(path.join(tmp, rel), 'OLD CONTENT');
    const result = writeTemplateFile(tmp, rel, ENV_EXAMPLE_TPL, true);
    expect(result).toBe('written');
    expect(fs.readFileSync(path.join(tmp, rel), 'utf8')).toBe(ENV_EXAMPLE_TPL);
  });

  it('writes nothing through a folder that is a link out of the project', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'plune-tpl-out-'));
    // A junction needs no rights on Windows; elsewhere the type is not looked at.
    fs.symlinkSync(outside, path.join(tmp, 'datasets'), 'junction');
    expect(() => writeTemplateFile(tmp, 'datasets/example.jsonl', EXAMPLE_JSONL_TPL, true)).toThrow(/leads out of this folder/);
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.rmSync(outside, { recursive: true });
  });
});

describe('template content', () => {
  it('.env.example holds only placeholders, never a real key (AC-T03.4, NFR-5)', () => {
    expect(ENV_EXAMPLE_TPL).toContain('YOUR_ANTHROPIC_API_KEY_HERE');
    // No real-looking secret values (e.g. an OpenAI/Anthropic key).
    expect(ENV_EXAMPLE_TPL).not.toMatch(/sk-[a-zA-Z0-9]{16,}/);
  });

  it('example.jsonl has 2+ rows, each valid JSON with a `vars` object', () => {
    const lines = EXAMPLE_JSONL_TPL.split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      const row = JSON.parse(line) as { vars?: unknown };
      expect(typeof row.vars).toBe('object');
    }
  });

  it('default plune.yaml is commented, valid, and points at the example dataset (T009b)', () => {
    expect(PLUNE_YAML_TPL).toMatch(/^#/m); // explanatory comments
    expect(PLUNE_YAML_TPL).toContain('version: 1');
    expect(PLUNE_YAML_TPL).toContain('provider:');
    expect(PLUNE_YAML_TPL).toContain('datasets/example.jsonl');
  });

  it('starts a project on a current model, and one whose cost is priced (#48)', () => {
    // It used to be `claude-3-5-sonnet-latest`: an alias for a model Anthropic has retired, so a
    // project that followed `plune init` to the letter started on a model the API no longer serves.
    const { provider } = parse(PLUNE_YAML_TPL) as { provider: { type: string; model: string } };

    expect(provider).toEqual({ type: 'anthropic', model: 'claude-sonnet-5-5' });
    // The line the first run prints must be a price, not a zero and a warning.
    expect(PRICE_TABLE[provider.model]).toBeDefined();
  });
});
