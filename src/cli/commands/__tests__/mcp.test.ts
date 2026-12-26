import { describe, it, expect, vi, afterEach } from 'vitest';
import { createProgram } from '../../../cli.js';
import { PLUNE_TOOL_NAMES } from '../../../mcp-tools/index.js';
import { NoSuchToolError, handleMcpServe } from '../mcp.js';
import { NotLoggedInError } from '../sync.js';
import type { PluneMcpServerOptions } from '../../../mcp/server.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

function capture(): { serve: (o: PluneMcpServerOptions) => Promise<void>; calls: PluneMcpServerOptions[] } {
  const calls: PluneMcpServerOptions[] = [];
  return {
    calls,
    serve: async (o) => {
      calls.push(o);
    },
  };
}

describe('plune mcp serve', () => {
  it('refuses to start without a token, before serving anything', async () => {
    const { serve, calls } = capture();
    await expect(
      handleMcpServe({}, { loadToken: () => null, serve, version: '1.2.3' }),
    ).rejects.toBeInstanceOf(NotLoggedInError);
    expect(calls).toHaveLength(0);
  });

  it('serves with the token, the API URL without a trailing slash and the CLI version', async () => {
    const { serve, calls } = capture();
    await handleMcpServe({}, { loadToken: () => 'tok', apiUrl: 'https://beta-api.plune.ai/', serve, version: '1.2.3' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      token: 'tok',
      apiUrl: 'https://beta-api.plune.ai',
      version: '1.2.3',
      tokenRejectedHint: 'The address that refused it is https://beta-api.plune.ai.',
      // The rules of what may be done without a person, and the journal of the decisions.
      policy: { rules: [] },
    });
    expect(typeof calls[0]?.audit).toBe('function');
  });

  it('#3510: the rules of the policy are read from the flag, else from the environment', async () => {
    const a = capture();
    await handleMcpServe({ policy: '{"rules":[{"pattern":"plune_mission_get","decision":"allow"}]}' }, { loadToken: () => 'tok', apiUrl: 'https://x', serve: a.serve, version: '1' });
    expect(a.calls[0]?.policy?.rules).toEqual([{ pattern: 'plune_mission_get', decision: 'allow' }]);

    vi.stubEnv('PLUNE_MCP_POLICY', '{"rules":[{"pattern":"plune_mission_get","decision":"deny"}]}');
    const b = capture();
    await handleMcpServe({}, { loadToken: () => 'tok', apiUrl: 'https://x', serve: b.serve, version: '1' });
    expect(b.calls[0]?.policy?.rules).toEqual([{ pattern: 'plune_mission_get', decision: 'deny' }]);
  });

  it('plune mcp serve · a policy that cannot be read stops the server and says why', async () => {
    const { serve, calls } = capture();
    const start = (policy: string) => handleMcpServe({ policy }, { loadToken: () => 'tok', apiUrl: 'https://x', serve, version: '1' });
    await expect(start('no/such/file.json')).rejects.toThrow(/permission rules of no\/such\/file\.json could not be read, so the server did not start: ENOENT/);
    await expect(start('{"rules":[{"pattern":"plune_mission_get","decision":"Deny"}]}')).rejects.toThrow('rule 1 has a "decision" that is not deny, ask or allow: "Deny"');
    expect(calls).toHaveLength(0);
  });

  it('on production, hands the server the two ways on for a token of a beta account', async () => {
    const { serve, calls } = capture();
    await handleMcpServe({}, { loadToken: () => 'tok', apiUrl: 'https://api.plune.ai', serve, version: '1.2.3' });
    expect((calls[0] as { tokenRejectedHint?: string }).tokenRejectedHint).toContain(
      'or set PLUNE_API_URL=https://beta-api.plune.ai to keep using the beta account.',
    );
  });

  it('takes the project from --project first, then PLUNE_PROJECT', async () => {
    vi.stubEnv('PLUNE_PROJECT', '  from-env  ');
    const a = capture();
    await handleMcpServe({ project: 'from-flag' }, { loadToken: () => 'tok', apiUrl: 'https://x', serve: a.serve, version: '1' });
    expect(a.calls[0]?.projectId).toBe('from-flag');

    const b = capture();
    await handleMcpServe({}, { loadToken: () => 'tok', apiUrl: 'https://x', serve: b.serve, version: '1' });
    expect(b.calls[0]?.projectId).toBe('from-env');
  });

  it('marks the scope read only with --read-only', async () => {
    const a = capture();
    await handleMcpServe({ readOnly: true }, { loadToken: () => 'tok', apiUrl: 'https://x', serve: a.serve, version: '1' });
    expect(a.calls[0]?.scope).toBe('read');

    const b = capture();
    await handleMcpServe({}, { loadToken: () => 'tok', apiUrl: 'https://x', serve: b.serve, version: '1' });
    expect(b.calls[0]).not.toHaveProperty('scope');
  });

  it('CLI · mcp serve · --disable-tool: every name given is passed on as disabledTools, and none is passed without the flag', async () => {
    const a = capture();
    await handleMcpServe(
      { disableTool: ['plune_api_request', ' plune_mission_create '] },
      { loadToken: () => 'tok', apiUrl: 'https://x', serve: a.serve, version: '1' },
    );
    expect(a.calls[0]?.disabledTools).toEqual(['plune_api_request', 'plune_mission_create']);

    const b = capture();
    await handleMcpServe({ disableTool: [] }, { loadToken: () => 'tok', apiUrl: 'https://x', serve: b.serve, version: '1' });
    expect(b.calls[0]).not.toHaveProperty('disabledTools');
  });

  it('CLI · mcp serve · --disable-tool with a name that is no tool: refused before the token is read or anything is served', async () => {
    const { serve, calls } = capture();
    const loadToken = vi.fn(() => 'tok');
    const run = handleMcpServe({ disableTool: ['plune_api_request', 'plune_nope'] }, { loadToken, apiUrl: 'https://x', serve, version: '1' });
    await expect(run).rejects.toBeInstanceOf(NoSuchToolError);
    await expect(run).rejects.toThrow(`no such tool: plune_nope. The tools are: ${PLUNE_TOOL_NAMES.join(', ')}`);
    expect(loadToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('CLI · mcp serve · --enable-tool: every name given is passed on as enabledTools, and none is passed without the flag', async () => {
    const a = capture();
    await handleMcpServe({ enableTool: [' plune_cases_update '] }, { loadToken: () => 'tok', apiUrl: 'https://x', serve: a.serve, version: '1' });
    expect(a.calls[0]?.enabledTools).toEqual(['plune_cases_update']);

    const b = capture();
    await handleMcpServe({ enableTool: [] }, { loadToken: () => 'tok', apiUrl: 'https://x', serve: b.serve, version: '1' });
    expect(b.calls[0]).not.toHaveProperty('enabledTools');
  });

  it('CLI · mcp serve · --enable-tool with a name that is no tool: refused before the token is read or anything is served', async () => {
    const { serve, calls } = capture();
    const loadToken = vi.fn(() => 'tok');
    const run = handleMcpServe({ enableTool: ['plune_nope'] }, { loadToken, apiUrl: 'https://x', serve, version: '1' });
    await expect(run).rejects.toThrow(`no such tool: plune_nope. The tools are: ${PLUNE_TOOL_NAMES.join(', ')}`);
    expect(loadToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('CLI · mcp serve · --disable-tool with a name that is no tool: one line on stderr and exit 2', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await createProgram().parseAsync(['node', 'plune', 'mcp', 'serve', '--disable-tool', 'plune_api_request', '--disable-tool', 'plune_nope']);
      expect(process.exitCode).toBe(2);
      expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain(
        `plune: no such tool: plune_nope. The tools are: ${PLUNE_TOOL_NAMES.join(', ')}\n`,
      );
    } finally {
      process.exitCode = undefined;
      stderr.mockRestore();
    }
  });
});
