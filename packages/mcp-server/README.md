# @plune-ai/mcp-server

The Plune MCP tools for a host that serves them itself: the tool contract, the executor that runs the tools over the
Plune API, and a fetch-shaped streamable HTTP handler.

It is the same code as the `mcp-tools` and `mcp-http` entries of `@plune-ai/cli`, compiled into a package whose only
dependencies are the MCP server SDK and zod. It carries no MCP client, so a host that only serves tools does not
install one (or the process-spawning packages under a client's stdio transport).

```ts
import { PLUNE_TOOLS, createPluneToolExecutor } from '@plune-ai/mcp-server';
import { createPluneMcpHttpHandler } from '@plune-ai/mcp-server/http';

const handler = createPluneMcpHttpHandler({ version: '1.0.0' });
// In your POST route, after your own auth, origin and host checks:
const response = await handler(request, { token, apiUrl, scope, disabledTools });
```

The handler verifies nothing about the caller: the host authenticates the request and names the caller each time.

To run the tools on your machine over stdio, or to test an MCP server, use `@plune-ai/cli` (`plune mcp serve`,
`plune mcp check`, `plune mcp lint`).

## License

MIT
