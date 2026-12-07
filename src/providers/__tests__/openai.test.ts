import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AuthError } from '../errors.js';
import type { CompletionRequest } from '../../types/provider.js';
import type { ProviderConfig } from '../../types/config.js';

const { mockCreate, OpenAIMock } = vi.hoisted(() => {
  const mockCreate = vi.fn();
  return {
    mockCreate,
    OpenAIMock: vi.fn(function () {
      return { chat: { completions: { create: mockCreate } } };
    }),
  };
});

vi.mock('openai', () => ({ default: OpenAIMock }));

import { makeOpenAiProvider } from '../openai.js';

const config: ProviderConfig = { type: 'openai', model: 'gpt-4o-mini' };
const req: CompletionRequest = {
  provider: 'openai',
  model: 'gpt-4o-mini',
  temperature: 0,
  max_tokens: 100,
  prompt_resolved: 'Hi',
};

beforeEach(() => {
  mockCreate.mockReset();
  OpenAIMock.mockClear();
});

describe('OpenAIProvider (ADR-PRV01)', () => {
  it('completes and normalizes usage prompt/completion → input/output (AC-3, AC-11)', async () => {
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: 'Hello there' } }],
      usage: { prompt_tokens: 9, completion_tokens: 4 },
    });
    const provider = makeOpenAiProvider(config, { OPENAI_API_KEY: 'sk-test' });
    const res = await provider.complete(req);
    expect(res.output).toBe('Hello there');
    expect(res.usage).toEqual({ input_tokens: 9, output_tokens: 4 });
  });

  it('sends a temperature only when asked for one', async () => {
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: 'x' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const provider = makeOpenAiProvider(config, { OPENAI_API_KEY: 'sk-test' });

    const { temperature: _dropped, ...withoutTemperature } = req;
    await provider.complete(withoutTemperature);
    expect(mockCreate.mock.calls[0]?.[0]).not.toHaveProperty('temperature');

    await provider.complete(req);
    expect(mockCreate.mock.calls[1]?.[0]).toMatchObject({ temperature: 0 });
  });

  it('sends reasoning_effort as configured in both request paths, and no key when it is unset', async () => {
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: 'x' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const step = { provider: 'openai', model: 'gpt-6-luna', max_tokens: 100, messages: [], tools: [] };
    const set = makeOpenAiProvider({ ...config, reasoning_effort: 'none' }, { OPENAI_API_KEY: 'sk-test' });
    await set.complete(req);
    await set.respond!(step);
    expect(mockCreate.mock.calls[0]?.[0]).toMatchObject({ reasoning_effort: 'none' });
    expect(mockCreate.mock.calls[1]?.[0]).toMatchObject({ reasoning_effort: 'none' });

    const unset = makeOpenAiProvider(config, { OPENAI_API_KEY: 'sk-test' });
    await unset.complete(req);
    await unset.respond!(step);
    expect(mockCreate.mock.calls[2]?.[0]).not.toHaveProperty('reasoning_effort');
    expect(mockCreate.mock.calls[3]?.[0]).not.toHaveProperty('reasoning_effort');
  });

  it('sends the limit as max_completion_tokens and no max_tokens, in both request paths', async () => {
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: 'x' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const provider = makeOpenAiProvider(config, { OPENAI_API_KEY: 'sk-test' });
    await provider.complete(req);
    await provider.respond!({ provider: 'openai', model: 'gpt-4o-mini', max_tokens: 100, messages: [], tools: [] });
    for (const call of mockCreate.mock.calls) {
      expect(call[0]).toMatchObject({ max_completion_tokens: 100 });
      expect(call[0]).not.toHaveProperty('max_tokens');
    }
  });

  it('does NOT request usage cost and leaves cost_usd undefined (direct OpenAI, ADR-PRC02)', async () => {
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: 'x' } }],
      usage: { prompt_tokens: 9, completion_tokens: 4 },
    });
    const provider = makeOpenAiProvider(config, { OPENAI_API_KEY: 'sk-test' });
    const res = await provider.complete(req);
    expect(res.cost_usd).toBeUndefined();
    expect(mockCreate).toHaveBeenCalledWith(
      expect.not.objectContaining({ usage: expect.anything() }),
    );
  });

  it('constructs the SDK client with maxRetries: 0', () => {
    makeOpenAiProvider(config, { OPENAI_API_KEY: 'sk-test' });
    expect(OpenAIMock).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }));
  });

  it('throws AuthError naming OPENAI_API_KEY when missing (AC-8)', () => {
    let caught: AuthError | undefined;
    try {
      makeOpenAiProvider(config, {});
    } catch (e) {
      caught = e as AuthError;
    }
    expect(caught).toBeInstanceOf(AuthError);
    expect(caught?.envVar).toBe('OPENAI_API_KEY');
  });
});
