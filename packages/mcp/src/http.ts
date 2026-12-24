import { timingSafeEqual } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { SessionManager } from "./session.js";
import { createSessionServer, startSession } from "./stdio.js";

/**
 * The same server over Streamable HTTP, for a gateway on a private network:
 * `POST /mcp` with `Authorization: Bearer $CLALIT_MCP_TOKEN`. Stateless, one
 * answer per request, since gateways call without an MCP session id; the Clalit
 * session and pending confirmations live in the process, not in the transport.
 */
export function mcpHandler(token: string, session: SessionManager): RequestListener {
  if (token.length < 32) throw new Error("CLALIT_MCP_TOKEN must be set to a random value of at least 32 characters.");
  const expected = Buffer.from(`Bearer ${token}`);
  return async (req, res) => {
    const given = Buffer.from(req.headers.authorization ?? "");
    if (req.url !== "/mcp") return void res.writeHead(404).end();
    // Streamable HTTP: 405 is how a server says it offers no SSE stream on GET.
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return void res.writeHead(401).end();
    const server = createSessionServer(session);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => void transport.close().then(() => server.close()));
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  };
}

export async function startHttpServer(): Promise<void> {
  const port = Number(process.env.CLALIT_MCP_PORT || 3000);
  const session = await startSession();
  const handler = mcpHandler(process.env.CLALIT_MCP_TOKEN ?? "", session);
  // The sign-in front also serves /healthz, so here it is up from the start, not on the first sign-in request.
  await session.signInUrl();
  createServer(handler).listen(port, process.env.CLALIT_MCP_HOST || "127.0.0.1", () => console.error(`[clalit-mcp] MCP over HTTP on port ${port}`));
  await new Promise(() => undefined);
}
