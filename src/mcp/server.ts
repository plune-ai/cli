import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  McpServer,
  PROTOCOL_VERSION_META_KEY,
  UnsupportedProtocolVersionError,
  type CallToolResult,
  type JSONRPCMessage,
  type ProtocolEra,
  type RegisteredTool,
  type ServerContext,
  type Tool,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
// A static import on purpose: the CLI bundle is CommonJS, where a dynamic import() of the package loads its ESM build, and
// an McpServer from one build cannot be served by serveStdio from the other (the discover handler fails with -32603).
// This module is itself loaded lazily, only by `plune mcp serve`.
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import {
  CONFIRM_TTL_MS,
  PLUNE_TOOLS,
  createPluneToolExecutor,
  offeredTo,
  type PluneToolDefinition,
  type PluneToolExecutorOptions,
  type ToolOutcome,
} from '../mcp-tools/index.js';

/**
 * `plune mcp serve`: the tool contract of `src/mcp-tools` as an MCP server. The tools, their
 * schemas and their behaviour live there; this file only maps an executor outcome onto MCP results and decides what
 * the client's tool list holds.
 *
 * Both protocol eras are served: a client that opens with `initialize` gets the 2025 revisions, one that sends
 * per-request `_meta` gets 2026-07-28. The transport picks the era from the first message and hands it to the factory;
 * `createPluneMcpServer` is the one place that branches on it:
 * - 2025 era: the list follows what the executor says is visible (discover_tools, a token learned to be `read`), and
 *   each change is announced with `notifications/tools/list_changed`.
 * - 2026-07-28: the set in `tools/list` «MUST NOT vary per-connection or as a side effect of other requests on the
 *   connection», but «MAY vary by the authorization presented on the request»
 *   (https://modelcontextprotocol.io/specification/2026-07-28/server/tools). So every tool the token may use is listed
 *   from the first tools/list for the whole connection, and discover_tools has nothing left to switch on.
 */

export interface PluneMcpServerOptions extends PluneToolExecutorOptions {
  version: string;
}

const annotationsOf = (tool: PluneToolDefinition) => ({
  title: tool.title,
  readOnlyHint: !tool.write,
  // plune_mission_update overwrites fields and can remove the address, plune_cases_update replaces a case's title, tags
  // and steps whole; the other writers only add.
  destructiveHint: tool.name === 'plune_api_request' || tool.name === 'plune_mission_update' || tool.name === 'plune_cases_update',
  openWorldHint: false,
});

/**
 * A `tools/list` entry as McpServer builds it from the same registration. McpServer lists every enabled tool, and a
 * disabled one cannot be called, so the fixed list of the 2026-07-28 era is answered here instead.
 */
/**
 * A tool's input as a client sends it: the tool's own arguments, and the gate's `confirm`. The gate asks about a call no
 * rule allows (a write, under the default rules) and answers it with a value to repeat the same call with; the tool runner
 * takes that value out before it reads the arguments. The SDK checks the arguments against this schema before the
 * tool runner runs, so a tool whose own input has no `confirm` (most writers) would refuse the repeat as an unknown key,
 * and no write the gate asks about could ever go through. A tool with a `confirm` of its own keeps it.
 */
// Writers only, which is what the gate asks about under the default rules; a reader under a rule of the
// person's own that asks about it still has no confirm in its schema - give it one here when such a rule is needed.
const callInput = (tool: PluneToolDefinition): z.ZodObject =>
  !tool.write || 'confirm' in tool.input.shape
    ? tool.input
    : tool.input.safeExtend({ confirm: z.string().min(1).optional().describe('The confirm value the preview of this same call gave') });

const listed = (tool: PluneToolDefinition): Tool => ({
  name: tool.name,
  title: tool.title,
  description: tool.description,
  inputSchema: z.toJSONSchema(callInput(tool), { target: 'draft-2020-12', io: 'input' }) as Tool['inputSchema'],
  outputSchema: z.toJSONSchema(tool.output, { target: 'draft-2020-12', io: 'output' }) as Tool['outputSchema'],
  annotations: annotationsOf(tool),
});

/**
 * The text block repeats structuredContent because the specification asks for it ("For backwards compatibility, a tool
 * that returns structured content SHOULD also return the serialized JSON in a TextContent block",
 * https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content). Unindented: a model reads
 * the text, and the indentation cost about a quarter of every answer's tokens.
 */
function toResult(outcome: ToolOutcome): CallToolResult {
  if (outcome.ok) {
    return { content: [{ type: 'text', text: JSON.stringify(outcome.data) }], structuredContent: outcome.data };
  }
  return {
    isError: true,
    content: [{ type: 'text', text: outcome.error.message }],
    structuredContent: { error: outcome.error },
  };
}

const readOnlyRefusal = (name: string): ToolOutcome => ({
  ok: false,
  error: {
    code: 'read_only_token',
    message: `This connection has read-only access: ${name} writes. Ask the person to reconnect with read and write access.`,
  },
});

export interface PluneMcpTransportTraits {
  /**
   * `false` for a transport that builds a server per request, where nothing can change the list between two requests:
   * the capability is then not announced, and the list is fixed in the 2025 era too. Defaults to `true`, the stdio server.
   */
  listChanged?: boolean;
}

/**
 * Asks the person through the client (elicitation, https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation).
 * `undefined` when the client announced no form elicitation. Anything but an `accept` is a no: a closed window and a
 * question nobody answered too.
 */
async function askPerson(server: McpServer, message: string, signal: AbortSignal | undefined): Promise<boolean | undefined> {
  const can = server.server.getClientCapabilities()?.elicitation;
  // `elicitation: {}` is a form too: the modes came later than the capability.
  if (can === undefined || (can.form === undefined && can.url !== undefined)) return undefined;
  try {
    const answer = await server.server.elicitInput(
      { message, requestedSchema: { type: 'object', properties: {} } },
      { timeout: CONFIRM_TTL_MS, ...(signal === undefined ? {} : { signal }) },
    );
    return answer.action === 'accept';
  } catch {
    return false;
  }
}

export function createPluneMcpServer(opts: PluneMcpServerOptions, era: ProtocolEra, traits: PluneMcpTransportTraits = {}): McpServer {
  const { version, ...executorOptions } = opts;
  const listChanged = traits.listChanged ?? true;
  const fixed = era === 'modern' || !listChanged;
  const executor = createPluneToolExecutor({
    ...executorOptions,
    userAgent: executorOptions.userAgent ?? `plune-cli/${version} mcp`,
    fixedToolList: fixed,
    oneRequest: !listChanged,
    // 2026-07-28 has no request from a server to its client, so the model carries the confirm value there.
    askPerson: era === 'modern' ? undefined : (question, signal) => askPerson(server, question, signal),
  });
  const server = new McpServer({ name: 'plune', version }, { capabilities: { tools: { listChanged } } });
  const registered = new Map<string, RegisteredTool>();

  const sync = () => {
    const visible = new Set<string>(executor.visibleTools());
    for (const [name, tool] of registered) {
      if (visible.has(name) && !tool.enabled) tool.enable();
      else if (!visible.has(name) && tool.enabled) tool.disable();
    }
  };

  const disabled = opts.disabledTools ?? [];
  let refusesByName = false;
  for (const tool of PLUNE_TOOLS) {
    // A known `read` token never sees a writer, nor discovery of writers (a forbidden tool is not listed rather than failing).
    // A tool that is switched off is not seen either, nor discovery once nothing is left for it to find.
    if (!offeredTo(tool, opts.scope, disabled)) {
      // A writer, or a tool switched off, called by its name anyway gets the reason as a tool error; unregistered, the SDK
      // would answer -32602 «Tool <name> not found», which reads as a tool that does not exist. No input schema, so input
      // that does not fit gets the same answer. It stays out of `registered` (sync never switches it) and out of every
      // list below. The refusal of a tool that is off is worded in `src/mcp-tools`, one sentence for every host.
      if (disabled.includes(tool.name)) {
        server.registerTool(tool.name, { description: tool.description }, async () => toResult(await executor.execute(tool.name, {})));
        refusesByName = true;
      } else if (tool.write) {
        server.registerTool(tool.name, { description: tool.description }, () => toResult(readOnlyRefusal(tool.name)));
        refusesByName = true;
      }
      continue;
    }
    const handle = server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: callInput(tool),
        outputSchema: tool.output,
        annotations: annotationsOf(tool),
      },
      async (args: unknown, ctx: ServerContext) => {
        // The signal of this request. A cancellation stops this call alone.
        const outcome = await executor.execute(tool.name, args, ctx.mcpReq.signal);
        if (!fixed) sync();
        return toResult(outcome);
      },
    );
    registered.set(tool.name, handle);
  }
  if (fixed) {
    // Every registered tool stays enabled, so tools/call reaches it with the SDK's own checks; only the list is ours.
    // Every tool the token is offered (scope, tools switched off), from the start; nothing later adds to it.
    const shown = executor.visibleTools();
    const tools = PLUNE_TOOLS.filter((t) => shown.includes(t.name)).map(listed);
    server.server.setRequestHandler('tools/list', () => ({ tools }));
  } else {
    sync();
    // McpServer lists every enabled tool, the refusing ones too; the list is then the enabled tools of `registered`.
    if (refusesByName)
      server.server.setRequestHandler('tools/list', () => ({
        tools: PLUNE_TOOLS.filter((t) => registered.get(t.name)?.enabled === true).map(listed),
      }));
  }
  return server;
}

/** The answer to a line that is not JSON: its id cannot be read, so it is null (JSON-RPC 2.0, section 5). */
export const PARSE_ERROR_LINE = '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n';

/**
 * stdin as the transport reads it, less the lines that are not JSON: each of those is answered with PARSE_ERROR_LINE
 * through `answer`. The SDK's reader drops such a line without a word, and every MCP message "MUST follow the JSON-RPC
 * 2.0 specification" (https://modelcontextprotocol.io/specification/2025-11-25/basic/index), which answers invalid JSON
 * with -32700. Blank lines pass as they are.
 */
export function answeringParseErrors(answer: (line: string) => void): Transform {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  const pass = (stream: Transform, line: string) => {
    const text = line.replace(/\r$/, '');
    if (text.trim() === '') return void stream.push(`${line}\n`);
    try {
      JSON.parse(text);
    } catch {
      return answer(PARSE_ERROR_LINE);
    }
    stream.push(`${line}\n`);
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      // A line is held whole until its newline, as the SDK's reader holds it; that reader's size cap applies after this.
      const lines = (rest + decoder.write(chunk)).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) pass(this, line);
      done();
    },
    flush(done) {
      rest += decoder.end();
      if (rest !== '') this.push(rest);
      done();
    },
  });
}

/**
 * Serve over stdio, both eras, until the client closes stdin. Nothing but protocol goes to stdout. The transport calls the
 * factory once per connection, and once more for a `server/discover` probe it drops if the client then sends `initialize`.
 */
export async function serveMcpStdio(opts: PluneMcpServerOptions): Promise<void> {
  const input = process.stdin.pipe(answeringParseErrors((line) => process.stdout.write(line)));
  const transport = new StdioServerTransport(input, process.stdout);
  await new Promise<void>((resolve) => {
    // Out-of-band errors (a line that is not JSON-RPC, a failed write) have no request to answer, so stderr is the only
    // place to say so. One short line from the message only, never the payload: it may carry tool arguments. A schema
    // failure's message is a long dump of the offending message's shape, so it gets a fixed sentence instead.
    serveStdio((ctx) => createPluneMcpServer(opts, ctx.era), {
      transport,
      onerror: (error) => {
        const said = error.name === 'ZodError' ? 'ignored a line that is not a JSON-RPC message' : error.message.replace(/\s+/g, ' ').slice(0, 200);
        process.stderr.write(`plune mcp: ${said}\n`);
      },
    });
    // 2026-07-28: «the server accepts or rejects each request independently»
    // (https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning). serveStdio checks the version the opening
    // message claims and then pins the connection, so a later claim of another version reached the instance unchecked.
    const served = transport.onmessage;
    transport.onmessage = (message: JSONRPCMessage) => {
      const refused = unsupportedClaim(message);
      if (refused === undefined) served?.(message);
      else void transport.send(refused).catch(() => undefined);
    };
    // serveStdio owns the transport and sets its onclose; chain onto it to learn when stdin is closed.
    const owned = transport.onclose;
    transport.onclose = () => {
      owned?.();
      resolve();
    };
  });
}

/**
 * The revisions of the 2026-07-28 era this server speaks: what its `server/discover` answers in `supportedVersions`.
 * ponytail: written out because SDK 2.4.0 does not export its modern list; serve-stdio.e2e compares the two.
 */
const MODERN_REVISIONS = ['2026-07-28'];

/** The -32022 answer to a request whose envelope claims a revision this server does not speak; undefined for any other message. */
export function unsupportedClaim(message: JSONRPCMessage): JSONRPCMessage | undefined {
  if (!('method' in message) || !('id' in message)) return undefined;
  const meta = (message.params as { _meta?: Record<string, unknown> } | undefined)?._meta;
  const requested = meta?.[PROTOCOL_VERSION_META_KEY];
  if (typeof requested !== 'string' || MODERN_REVISIONS.includes(requested)) return undefined;
  const error = new UnsupportedProtocolVersionError({ supported: [...MODERN_REVISIONS], requested });
  return { jsonrpc: '2.0', id: message.id, error: { code: error.code, message: error.message, data: error.data } };
}
