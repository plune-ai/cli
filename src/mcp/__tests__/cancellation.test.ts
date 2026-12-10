// The cancellation of a call (#3510): `notifications/cancelled` stops the call it names, and only that one.
// Two calls are in flight, one is cancelled, the other runs to its end.

import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { afterEach, describe, expect, it } from 'vitest';
import { createPluneMcpServer } from '../server.js';

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code: number; message: string } };

const open: StdioServerHandle[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});

/** A platform that answers at once, and one call that never answers until it is cancelled. */
function platform() {
  const aborted: string[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === '/v1/missions/slow') {
      await new Promise<void>((_resolve, reject) => {
        const signal = init?.signal;
        const fail = () => {
          aborted.push(path);
          reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
        };
        if (signal?.aborted === true) fail();
        else signal?.addEventListener('abort', fail, { once: true });
      });
    }
    return new Response(JSON.stringify({ path }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { aborted, fetchImpl };
}

async function connect(fetchImpl: typeof fetch) {
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  open.push(
    serveStdio(
      (ctx) =>
        createPluneMcpServer(
          { token: 'plt_test', apiUrl: 'https://api.test', fetchImpl, version: '0.0.0-test' },
          ctx.era,
        ),
      { transport: serverSide },
    ),
  );

  const got: Msg[] = [];
  const waiters: (() => void)[] = [];
  client.onmessage = (m) => {
    got.push(m as Msg);
    for (const w of waiters.splice(0)) w();
  };
  await client.start();
  const until = (pick: () => Msg | undefined) =>
    new Promise<Msg>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer')), 5000);
      const check = () => {
        const m = pick();
        if (m) {
          clearTimeout(timer);
          resolve(m);
        } else waiters.push(check);
      };
      check();
    });

  let next = 1;
  const send = async (method: string, params: Record<string, unknown> = {}) => {
    const id = next++;
    await client.send({ jsonrpc: '2.0', id, method, params });
    return id;
  };

  await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  return {
    got,
    call: async (id: number) => until(() => got.find((g) => g.id === id && g.method === undefined)),
    callTool: async (name: string, args: Record<string, unknown>) => {
      const id = await send('tools/call', { name, arguments: args });
      const m = await until(() => got.find((g) => g.id === id && g.method === undefined));
      return m;
    },
    cancel: async (id: number) => {
      await client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'the person changed their mind' } });
    },
    send,
  };
}

describe('the cancellation of a call (#3510)', () => {
  it('stops the call it names, and leaves the other call of the session alone', async () => {
    const p = platform();
    const c = await connect(p.fetchImpl);

    // Two calls in flight at once: one that never answers, one that answers at once.
    const slow = await c.send('tools/call', { name: 'plune_mission_get', arguments: { missionId: 'slow' } });
    const fast = await c.send('tools/call', { name: 'plune_mission_get', arguments: { missionId: 'fast' } });

    await c.cancel(slow);

    const answered = await c.call(fast);
    expect(answered.error).toBeUndefined();
    expect(JSON.stringify(answered.result)).toContain('/v1/missions/fast');

    // The cancelled call stops at the platform, not after it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(p.aborted).toEqual(['/v1/missions/slow']);
  });

  it('does not answer the cancelled call at all', async () => {
    const p = platform();
    const c = await connect(p.fetchImpl);
    const slow = await c.send('tools/call', { name: 'plune_mission_get', arguments: { missionId: 'slow' } });
    await c.cancel(slow);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A cancelled request is not answered: the person who cancelled it is not waiting for an answer either.
    const answered = c.got.find((g) => g.id === slow && g.method === undefined);
    expect(answered).toBeUndefined();
  });
});
